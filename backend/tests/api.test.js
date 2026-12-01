// Pruebas de integración de la API contra una base PostgreSQL real.
// Se ejecutan solo si existe TEST_DATABASE_URL (una base de pruebas, NUNCA la de producción):
//   TEST_DATABASE_URL=postgres://... npm test
// Cada ejecución borra y recrea las tablas de esa base.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";

const URL_PRUEBAS = process.env.TEST_DATABASE_URL;
const omitir = !URL_PRUEBAS && "sin TEST_DATABASE_URL: se omiten las pruebas de integración";

let servidor;
let base;
let db;
const ADMIN = { identifier: "Cintac_Admin", password: "PruebaAdmin2026" };

async function llamar(ruta, { metodo = "GET", token, cuerpo } = {}) {
  const respuesta = await fetch(`${base}${ruta}`, {
    method: metodo,
    headers: { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }) },
    body: cuerpo ? JSON.stringify(cuerpo) : undefined,
  });
  return { status: respuesta.status, datos: await respuesta.json().catch(() => ({})) };
}

// Las pruebas nuevas comparten una sesión: el límite de 20 inicios de sesión en
// 15 minutos (protección contra fuerza bruta) también corre durante las pruebas.
let tokenAdminCompartido = null;
async function sesionAdmin() {
  tokenAdminCompartido = tokenAdminCompartido || (await iniciarSesion(ADMIN));
  return tokenAdminCompartido;
}

async function iniciarSesion(credenciales) {
  const { status, datos } = await llamar("/usuarios/login", { metodo: "POST", cuerpo: credenciales });
  assert.equal(status, 200);
  return datos.token;
}

before(async () => {
  if (omitir) return;
  Object.assign(process.env, {
    DATABASE_URL: URL_PRUEBAS,
    NODE_ENV: "production", // evita que server.js abra su propio puerto
    JWT_SECRET: "clave-de-pruebas-de-integracion-con-mas-de-32-bytes",
    ADMIN_INITIAL_PASSWORD: ADMIN.password,
  });
  db = await import("../config/db.js");
  await db.query(`DROP TABLE IF EXISTS auditoria, aprobaciones_rol, cotizaciones, tarifas, rutas, puertos,
                  embarcadores, parametros, tipo_cambio, usuarios CASCADE`);
  await db.asegurarBaseDeDatos();
  // Valor de respaldo del dólar por si mindicador.cl no responde durante la prueba.
  await db.query("INSERT INTO tipo_cambio (fecha, valor) VALUES (CURRENT_DATE, 950) ON CONFLICT DO NOTHING");
  const { default: app } = await import("../server.js");
  await new Promise((resolve) => {
    servidor = app.listen(0, "127.0.0.1", resolve);
  });
  base = `http://127.0.0.1:${servidor.address().port}/api`;
});

after(async () => {
  if (omitir) return;
  await new Promise((resolve) => servidor.close(resolve));
  await db.cerrarConexiones();
});

test("IT-01 el servidor responde y usa PostgreSQL", { skip: omitir }, async () => {
  const { status, datos } = await llamar("/health");
  assert.equal(status, 200);
  assert.equal(datos.baseDeDatos, "postgres");
});

test("IT-02 inicio de sesión: credenciales válidas entran, inválidas no revelan el dato", { skip: omitir }, async () => {
  assert.ok(await iniciarSesion(ADMIN));
  const malo = await llamar("/usuarios/login", { metodo: "POST", cuerpo: { ...ADMIN, password: "incorrecta1" } });
  assert.equal(malo.status, 401);
  assert.equal(malo.datos.error, "Usuario o contraseña incorrectos.");
});

test("IT-03 sin sesión no se accede a la API", { skip: omitir }, async () => {
  for (const ruta of ["/cotizaciones", "/tarifas", "/usuarios", "/tipo-cambio"]) {
    assert.equal((await llamar(ruta)).status, 401, ruta);
  }
});

test("IT-04 catálogo: 3 embarcadores, 9 orígenes, 2 destinos y reglas de Comex", { skip: omitir }, async () => {
  const token = await iniciarSesion(ADMIN);
  const { datos } = await llamar("/cotizaciones/catalogo", { token });
  assert.equal(datos.embarcadores.length, 3);
  assert.equal(datos.puertosOrigen.length, 9);
  assert.equal(datos.puertosDestino.length, 2);
  assert.deepEqual(
    [datos.parametros.iva, datos.parametros.arancel, datos.parametros.toneladas_por_contenedor, datos.parametros.toneladas_por_contenedor_20],
    [0.19, 0, 25, 23]
  );
});

test("IT-05 comparación de embarcadores: 50 t usan 2 contenedores y se marca el más económico", { skip: omitir }, async () => {
  const token = await iniciarSesion(ADMIN);
  const q = "puertoOrigen=Shanghai&puertoDestino=Valparaiso&cantidad=50000&tipoContenedor=40";
  const { status, datos } = await llamar(`/cotizaciones/tarifa?${q}`, { token });
  assert.equal(status, 200);
  assert.equal(datos.cantidadContenedores, 2);
  assert.equal(datos.opciones.length, 3);
  assert.ok(datos.opciones.some((o) => o.esMasEconomico));
  assert.equal(datos.opciones[0].tarifaFleteMinUSD, 4700);
});

test("IT-06 crear y calcular cotización: CIF, IVA 19 % y total en CLP coherentes", { skip: omitir }, async () => {
  const token = await iniciarSesion(ADMIN);
  const creada = await llamar("/cotizaciones", {
    metodo: "POST",
    token,
    cuerpo: {
      proveedor: "Segucargo", puertoOrigen: "Shanghai", puertoDestino: "Valparaiso",
      cantidad: 50000, tipoContenedor: "40", precioFOB: 35000, moneda: "USD", margenDias: 3,
    },
  });
  assert.equal(creada.status, 201);
  assert.equal(creada.datos.estado, "en_proceso");
  const { status, datos } = await llamar(`/cotizaciones/${creada.datos._id}/calcular`, { metodo: "POST", token });
  assert.equal(status, 200);
  const c = datos.cotizacion;
  assert.equal(c.estado, "calculada");
  assert.equal(c.cifMinUSD, 35000 + 4700);
  assert.equal(c.ivaMinUSD, Math.round(39700 * 0.19 * 100) / 100);
  assert.equal(c.costoTotalMinCLP, Math.round(c.totalMinUSD * c.tipoCambioUsado));
  assert.equal(c.transitoConMargenMaxDias, c.tiempoTransitoMaxDias + 3);
});

test("IT-07 validación: peso cero y ruta sin tarifa se rechazan con mensaje", { skip: omitir }, async () => {
  const token = await iniciarSesion(ADMIN);
  const cero = await llamar("/cotizaciones", {
    metodo: "POST", token,
    cuerpo: { proveedor: "Segucargo", puertoOrigen: "Shanghai", puertoDestino: "Valparaiso", cantidad: 0 },
  });
  assert.equal(cero.status, 400);
  const sinRuta = await llamar("/cotizaciones", {
    metodo: "POST", token,
    cuerpo: { proveedor: "Segucargo", puertoOrigen: "Lima", puertoDestino: "Valparaiso", cantidad: 1000 },
  });
  assert.equal(sinRuta.status, 400);
});

test("IT-08 un analista solo ve sus cotizaciones y no entra a administración", { skip: omitir }, async () => {
  const registro = await llamar("/usuarios/registro", {
    metodo: "POST",
    cuerpo: { nombre: "Analista Prueba", username: "analista", email: "analista@prueba.cl",
      password: "Analista2026", confirmarPassword: "Analista2026" },
  });
  assert.equal(registro.status, 201);
  const token = registro.datos.token;
  assert.equal((await llamar("/cotizaciones", { token })).datos.length, 0);
  assert.equal((await llamar("/usuarios", { token })).status, 403);
  assert.equal((await llamar("/usuarios/auditoria", { token })).status, 403);
});

test("IT-09 mantenedor: rechaza mínimo mayor que máximo y registra el cambio válido", { skip: omitir }, async () => {
  const token = await iniciarSesion(ADMIN);
  const { datos } = await llamar("/tarifas?puertoOrigen=Busan&puertoDestino=San%20Antonio", { token });
  const tarifa = datos.tarifas[0];
  const base = { transitoMinDias: 30, transitoMaxDias: 38, fuente: "Prueba", activa: true };
  const malo = await llamar(`/tarifas/${tarifa.id}`, { metodo: "PUT", token, cuerpo: { ...base, tarifaMinUSD: 5000, tarifaMaxUSD: 100 } });
  assert.equal(malo.status, 400);
  const bueno = await llamar(`/tarifas/${tarifa.id}`, { metodo: "PUT", token, cuerpo: { ...base, tarifaMinUSD: 1800, tarifaMaxUSD: 2900 } });
  assert.equal(bueno.status, 200);
  assert.equal(bueno.datos.modificadoPor, "CINTAC Admin");
  const auditoria = await llamar("/usuarios/auditoria", { token });
  assert.ok(auditoria.datos.some((a) => a.accion === "tarifa.actualizada"));
});

test("IT-10 un intento de inyección SQL en un filtro no altera la consulta", { skip: omitir }, async () => {
  const token = await iniciarSesion(ADMIN);
  const { status, datos } = await llamar(`/cotizaciones?proveedor=${encodeURIComponent("' OR 1=1 --")}`, { token });
  assert.equal(status, 200);
  assert.equal(datos.length, 0);
  const { rows } = await db.query("SELECT count(*)::int AS n FROM usuarios");
  assert.equal(rows[0].n, 2); // admin + analista de IT-08
});

test("IT-11 registro limitado al dominio configurado (REGISTRO_DOMINIOS_PERMITIDOS)", { skip: omitir }, async () => {
  process.env.REGISTRO_DOMINIOS_PERMITIDOS = "cintac.cl";
  try {
    const cuerpo = (email, username) => ({ nombre: "Prueba Dominio", username, email, password: "Dominio2026", confirmarPassword: "Dominio2026" });
    const externo = await llamar("/usuarios/registro", { metodo: "POST", cuerpo: cuerpo("alguien@gmail.com", "externo") });
    assert.equal(externo.status, 403);
    const interno = await llamar("/usuarios/registro", { metodo: "POST", cuerpo: cuerpo("comex@cintac.cl", "comex") });
    assert.equal(interno.status, 201);
  } finally {
    delete process.env.REGISTRO_DOMINIOS_PERMITIDOS;
  }
});

test("IT-12 una tarifa desactivada deja de usarse en la comparación", { skip: omitir }, async () => {
  const token = await iniciarSesion(ADMIN);
  const { datos } = await llamar("/tarifas?puertoOrigen=Tianjin&puertoDestino=San%20Antonio", { token });
  const tarifa = datos.tarifas.find((t) => t.embarcador === "Delpa Group" && t.tipoContenedor === "40");
  const cambio = { tarifaMinUSD: tarifa.tarifaMinUSD, tarifaMaxUSD: tarifa.tarifaMaxUSD,
    transitoMinDias: tarifa.transitoMinDias, transitoMaxDias: tarifa.transitoMaxDias, fuente: tarifa.fuente, activa: false };
  assert.equal((await llamar(`/tarifas/${tarifa.id}`, { metodo: "PUT", token, cuerpo: cambio })).status, 200);
  const comparacion = await llamar("/cotizaciones/tarifa?puertoOrigen=Tianjin&puertoDestino=San%20Antonio&cantidad=20000&tipoContenedor=40", { token });
  assert.equal(comparacion.datos.opciones.length, 2);
  assert.ok(!comparacion.datos.opciones.some((o) => o.embarcador === "Delpa Group"));
});

test("IT-13 parámetros fuera de rango se rechazan (IVA 19 en vez de 0,19)", { skip: omitir }, async () => {
  const token = await iniciarSesion(ADMIN);
  const malo = await llamar("/tarifas/parametros/iva", { metodo: "PUT", token, cuerpo: { valor: 19 } });
  assert.equal(malo.status, 400);
  const { datos } = await llamar("/cotizaciones/catalogo", { token });
  assert.equal(datos.parametros.iva, 0.19);
});

test("IT-14 un token alterado o revocado por cierre de sesión no sirve", { skip: omitir }, async () => {
  const token = await iniciarSesion(ADMIN);
  const alterado = token.slice(0, -3) + (token.endsWith("aaa") ? "bbb" : "aaa");
  assert.equal((await llamar("/cotizaciones", { token: alterado })).status, 401);
  assert.equal((await llamar("/usuarios/logout", { metodo: "POST", token })).status, 200);
  assert.equal((await llamar("/cotizaciones", { token })).status, 401);
});

// IT-16 a IT-18 van antes de IT-15 porque esa prueba deja bloqueado el inicio de sesión.
test("IT-16 catálogo: los puertos vienen agrupados por país", { skip: omitir }, async () => {
  const token = await iniciarSesion(ADMIN);
  const { datos } = await llamar("/cotizaciones/catalogo", { token });
  assert.deepEqual(datos.origenesPorPais.map((g) => g.pais), ["China", "Corea del Sur", "Japón", "Singapur", "Vietnam"]);
  assert.deepEqual(datos.origenesPorPais[0].puertos, ["Ningbo", "Qingdao", "Shanghai", "Shenzhen / Yantian", "Tianjin"]);
  assert.deepEqual(datos.destinosPorPais, [{ pais: "Chile", puertos: ["San Antonio", "Valparaiso"] }]);
});

test("IT-17 cada embarcador ofrece 20' (máx. 23 t) y 40' (máx. 25 t) y se guarda la opción elegida", { skip: omitir }, async () => {
  const token = await iniciarSesion(ADMIN);
  const { status, datos } = await llamar("/cotizaciones/tarifa?puertoOrigen=Shanghai&puertoDestino=Valparaiso&cantidad=50000", { token });
  assert.equal(status, 200);
  assert.deepEqual(datos.contenedores, [
    { tipoContenedor: "20", cantidad: 3, toneladasPorContenedor: 23 },
    { tipoContenedor: "40", cantidad: 2, toneladasPorContenedor: 25 },
  ]);
  assert.equal(datos.opciones.length, 6);
  const delpa20 = datos.opciones.find((o) => o.embarcador === "Delpa Group" && o.tipoContenedor === "20");
  assert.equal(delpa20.cantidadContenedores, 3);
  assert.equal(delpa20.tarifaFleteMinUSD, 3 * 1650);
  // 2 × 40' (US$ 4.700–7.700) sale más barato que 3 × 20' (US$ 4.950–8.550).
  assert.ok(datos.opciones.filter((o) => o.esMasEconomico).every((o) => o.tipoContenedor === "40"));

  const cuerpo = { proveedor: "Delpa Group", puertoOrigen: "Shanghai", puertoDestino: "Valparaiso", cantidad: 50000, precioFOB: 35000 };
  const elegida = await llamar("/cotizaciones", { metodo: "POST", token, cuerpo: { ...cuerpo, tipoContenedor: "20" } });
  assert.equal(elegida.status, 201);
  assert.equal(elegida.datos.tipoContenedor, "20");
  assert.equal(elegida.datos.cantidadContenedores, 3);
  assert.equal(elegida.datos.tarifaFleteMinUSD, 4950);
  // Sin contenedor indicado se guarda la opción más barata del embarcador.
  const sinTipo = await llamar("/cotizaciones", { metodo: "POST", token, cuerpo });
  assert.equal(sinTipo.datos.tipoContenedor, "40");
  assert.equal(sinTipo.datos.cantidadContenedores, 2);
});

test("IT-18 sin valor de la carga la cotización se calcula solo con flete y costos locales", { skip: omitir }, async () => {
  const token = await iniciarSesion(ADMIN);
  const creada = await llamar("/cotizaciones", {
    metodo: "POST",
    token,
    cuerpo: { proveedor: "Delpa Group", tipoContenedor: "40", puertoOrigen: "Shanghai", puertoDestino: "Valparaiso", cantidad: 50000, otrosGastos: 300 },
  });
  assert.equal(creada.status, 201);
  const { status, datos } = await llamar(`/cotizaciones/${creada.datos._id}/calcular`, { metodo: "POST", token });
  assert.equal(status, 200);
  const c = datos.cotizacion;
  assert.equal(c.valorCargaInformado, false);
  assert.equal(c.cifMinUSD, null);
  assert.equal(c.ivaMinUSD, null);
  assert.equal(c.totalMinUSD, 4700 + 300);
  assert.equal(c.costoTotalMinCLP, Math.round(c.totalMinUSD * c.tipoCambioUsado));
});

test("IT-19 catálogo de exportación: sale de Chile hacia 5 países y se marca la operación", { skip: omitir }, async () => {
  const token = await iniciarSesion(ADMIN);
  const { datos } = await llamar("/cotizaciones/catalogo", { token });
  assert.deepEqual(datos.operaciones.exportacion.origenesPorPais, [{ pais: "Chile", puertos: ["San Antonio", "Valparaiso"] }]);
  assert.deepEqual(
    datos.operaciones.exportacion.destinosPorPais.map((g) => g.pais),
    ["Brasil", "Colombia", "Ecuador", "México", "Perú"]
  );
  // La importación no cambia: llega a Chile desde Asia.
  assert.deepEqual(datos.operaciones.importacion.destinosPorPais, [{ pais: "Chile", puertos: ["San Antonio", "Valparaiso"] }]);
  const tarifas = await llamar("/tarifas", { token });
  const callao = tarifas.datos.tarifas.find((t) => t.puertoDestino === "Callao");
  assert.equal(callao.operacion, "exportacion");
  assert.equal(tarifas.datos.tarifas.find((t) => t.puertoOrigen === "Shanghai").operacion, "importacion");
});

test("IT-21 semilla de exportación: se agrega una vez a una base en uso sin tocar tarifas existentes", { skip: omitir }, async () => {
  const chile = "(SELECT r.id FROM rutas r JOIN puertos o ON o.id = r.puerto_origen_id WHERE o.pais = 'Chile')";
  // Base "como estaba en la Evaluación 3": sin rutas de exportación y con una tarifa modificada por Comex.
  await db.query(`DELETE FROM rutas WHERE id IN ${chile}`);
  await db.query("UPDATE tarifas SET tarifa_min_usd = 1111, tarifa_max_usd = 2222 WHERE id = (SELECT min(id) FROM tarifas)");
  await db.cerrarConexiones();
  await db.asegurarBaseDeDatos();
  const contar = async () => (await db.query(`SELECT count(*)::int AS n FROM tarifas WHERE ruta_id IN ${chile}`)).rows[0].n;
  assert.equal(await contar(), 10 * 3 * 2); // 10 rutas × 3 embarcadores × 2 contenedores
  const modificada = await db.query("SELECT tarifa_min_usd FROM tarifas WHERE id = (SELECT min(id) FROM tarifas)");
  assert.equal(modificada.rows[0].tarifa_min_usd, 1111);
  // Volver a preparar la base no duplica nada.
  await db.cerrarConexiones();
  await db.asegurarBaseDeDatos();
  assert.equal(await contar(), 60);
});

test("IT-20 exportación San Antonio → Callao: se calcula sin IVA ni arancel y se filtra en el historial", { skip: omitir }, async () => {
  const token = await iniciarSesion(ADMIN);
  const comparacion = await llamar("/cotizaciones/tarifa?puertoOrigen=San%20Antonio&puertoDestino=Callao&cantidad=30000", { token });
  assert.equal(comparacion.status, 200);
  assert.equal(comparacion.datos.opciones.length, 6);
  const creada = await llamar("/cotizaciones", {
    metodo: "POST", token,
    cuerpo: { proveedor: "Segucargo", puertoOrigen: "San Antonio", puertoDestino: "Callao", cantidad: 30000,
              tipoContenedor: "40", precioFOB: 50000, otrosGastos: 200 },
  });
  assert.equal(creada.status, 201);
  assert.equal(creada.datos.operacion, "exportacion");
  assert.equal(creada.datos.cantidadContenedores, 2);
  const { datos } = await llamar(`/cotizaciones/${creada.datos._id}/calcular`, { metodo: "POST", token });
  const c = datos.cotizacion;
  assert.equal(c.operacion, "exportacion");
  assert.equal(c.ivaMinUSD, 0);
  assert.equal(c.arancelMinUSD, 0);
  assert.equal(c.cifMinUSD, 50000 + 2 * 900); // precio CFR
  assert.equal(c.totalMinUSD, 50000 + 1800 + 200);
  const soloExportaciones = await llamar("/cotizaciones?operacion=exportacion", { token });
  assert.ok(soloExportaciones.datos.length >= 1);
  assert.ok(soloExportaciones.datos.every((x) => x.operacion === "exportacion"));
  const soloImportaciones = await llamar("/cotizaciones?operacion=importacion", { token });
  assert.ok(soloImportaciones.datos.every((x) => x.operacion === "importacion"));
});

test("IT-22 capacidad del barco: parámetros de 24.000 (20') y 12.000 (40') y cantidad manual sobre 100", { skip: omitir }, async () => {
  const token = await sesionAdmin();
  const { datos } = await llamar("/cotizaciones/catalogo", { token });
  assert.equal(Number(datos.parametros.max_contenedores_20), 24000);
  assert.equal(Number(datos.parametros.max_contenedores_40), 12000);
  const decimal = await llamar("/tarifas/parametros/max_contenedores_40", { metodo: "PUT", token, cuerpo: { valor: 12000.5 } });
  assert.equal(decimal.status, 400);
  // 3.000 contenedores: antes se rechazaba (máximo 100), ahora es válido.
  const creada = await llamar("/cotizaciones", {
    metodo: "POST", token,
    cuerpo: { proveedor: "Delpa Group", tipoContenedor: "40", puertoOrigen: "Shanghai", puertoDestino: "Valparaiso",
              cantidad: 60000000, modoContenedor: "manual", cantidadContenedores: 3000 },
  });
  assert.equal(creada.status, 201);
  assert.equal(creada.datos.cantidadContenedores, 3000);
  const excedida = await llamar("/cotizaciones", {
    metodo: "POST", token,
    cuerpo: { proveedor: "Delpa Group", tipoContenedor: "40", puertoOrigen: "Shanghai", puertoDestino: "Valparaiso",
              cantidad: 1000, modoContenedor: "manual", cantidadContenedores: 12001 },
  });
  assert.equal(excedida.status, 400);
  assert.match(excedida.datos.error, /12\.000/);
});

test("IT-23 flete local y gastos en el puerto se guardan, se suman al total y aparecen en el desglose", { skip: omitir }, async () => {
  const token = await sesionAdmin();
  const creada = await llamar("/cotizaciones", {
    metodo: "POST", token,
    cuerpo: { proveedor: "Delpa Group", tipoContenedor: "40", puertoOrigen: "Shanghai", puertoDestino: "Valparaiso",
              cantidad: 50000, fleteLocal: 400, gastosPuerto: 250 },
  });
  assert.equal(creada.status, 201);
  assert.equal(Number(creada.datos.fleteLocal), 400);
  assert.equal(Number(creada.datos.gastosPuerto), 250);
  const { datos } = await llamar(`/cotizaciones/${creada.datos._id}/calcular`, { metodo: "POST", token });
  const c = datos.cotizacion;
  assert.equal(c.fleteLocalUSD, 400);
  assert.equal(c.gastosPuertoUSD, 250);
  assert.equal(c.totalMinUSD, 4700 + 400 + 250);
  const negativo = await llamar("/cotizaciones", {
    metodo: "POST", token,
    cuerpo: { proveedor: "Delpa Group", puertoOrigen: "Shanghai", puertoDestino: "Valparaiso", cantidad: 50000, gastosPuerto: -1 },
  });
  assert.equal(negativo.status, 400);
});

test("IT-24 N° de referencia correlativo y búsqueda por número y por rango de fechas", { skip: omitir }, async () => {
  const token = await sesionAdmin();
  const crear = () => llamar("/cotizaciones", {
    metodo: "POST", token,
    cuerpo: { proveedor: "Delpa Group", puertoOrigen: "Shanghai", puertoDestino: "Valparaiso", cantidad: 20000 },
  });
  const a = (await crear()).datos;
  const b = (await crear()).datos;
  assert.ok(Number.isInteger(a.numero));
  assert.equal(b.numero, a.numero + 1);
  const porNumero = await llamar(`/cotizaciones?numero=COT-2026-${String(b.numero).padStart(6, "0")}`, { token });
  assert.equal(porNumero.status, 200);
  assert.deepEqual(porNumero.datos.map((x) => x._id), [b._id]);
  const soloDigitos = await llamar(`/cotizaciones?numero=${a.numero}`, { token });
  assert.deepEqual(soloDigitos.datos.map((x) => x._id), [a._id]);
  const hoy = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Santiago" }).format(new Date());
  const deHoy = await llamar(`/cotizaciones?desde=${hoy}&hasta=${hoy}`, { token });
  assert.ok(deHoy.datos.some((x) => x._id === b._id));
  const futuro = await llamar("/cotizaciones?desde=2099-01-01", { token });
  assert.equal(futuro.datos.length, 0);
  const mala = await llamar("/cotizaciones?desde=01-12-2026", { token });
  assert.equal(mala.status, 400);
});

test("IT-15 fuerza bruta: el inicio de sesión se bloquea tras 20 intentos en 15 minutos", { skip: omitir }, async () => {
  let bloqueado = null;
  for (let i = 1; i <= 25 && !bloqueado; i += 1) {
    const r = await llamar("/usuarios/login", { metodo: "POST", cuerpo: { identifier: "nadie", password: "x" } });
    if (r.status === 429) bloqueado = i;
  }
  assert.ok(bloqueado, "se esperaba un 429");
  assert.ok(bloqueado <= 21);
});
