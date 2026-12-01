// Motor de cálculo del costo de importación marítima, con las reglas que
// entregó Comex en la reunión de levantamiento (septiembre 2026):
//   * Contenedores = techo(peso en toneladas ÷ tope del tipo): el 20' admite 23 t y el
//     40' 25 t, así que se calculan las dos opciones y el usuario elige la que conviene.
//   * Flete = tarifa por contenedor × cantidad de contenedores (rango mín–máx, US$).
//   * El seguro NO se considera (lo toma Cintac directamente): CIF = FOB + flete.
//   * Arancel ad valorem parametrizable (0 % por defecto, por TLC) sobre el CIF.
//   * IVA 19 % sobre CIF + arancel (base imponible del IVA de importación en Chile;
//     con arancel 0 % equivale a "19 % del CIF", como lo planteó el cliente).
//   * Costos locales opcionales, se suman al final: flete local (transporte terrestre),
//     gastos en el puerto y otros, en la misma moneda elegida para el valor de la carga.
//   * Capacidad de un barco: hasta 24.000 contenedores de 20' y 12.000 de 40'
//     (parámetros editables); una carga mayor debe dividirse.
//   * Valor de la carga (FOB) opcional: sin él no se pueden calcular CIF, arancel ni
//     IVA, y el total queda en flete + costos locales.
//   * Margen de contingencia en días sobre el tránsito.
//
//   * Exportación (Evaluación 4): la carga sale de Chile. Las exportaciones están
//     exentas de IVA (DL 825, art. 12 letra D) y Chile no cobra arancel de salida, así
//     que el total es FOB + flete (precio CFR) + costos locales. El arancel e IVA del
//     país de destino los paga el importador extranjero y no se incluyen.
//
// Las funciones de este archivo son puras (sin base de datos ni red) para poder
// probarlas con casos de referencia (ver tests/calculo.test.js).

const redondear2 = (n) => Math.round(n * 100) / 100;

const fmt = (n) => Number(n).toLocaleString("es-CL");

export function calcularContenedores({ pesoKg, toneladasPorContenedor, modo = "peso", cantidadManual, maxContenedores = 24000, tipo = "" }) {
  const peso = Number(pesoKg);
  const tope = Number(toneladasPorContenedor);
  if (!Number.isFinite(peso) || peso <= 0) {
    throw new Error("Ingresa un peso en kg mayor que cero.");
  }
  if (!Number.isFinite(tope) || tope <= 0) {
    throw new Error("El tope de toneladas por contenedor no está configurado.");
  }
  const toneladas = peso / 1000;
  const sugeridos = Math.max(1, Math.ceil(toneladas / tope - 1e-9));

  if (modo === "manual") {
    const cantidad = Number(cantidadManual);
    if (!Number.isInteger(cantidad) || cantidad < 1 || cantidad > maxContenedores) {
      throw new Error(`La cantidad de contenedores debe ser un número entero entre 1 y ${fmt(maxContenedores)} (capacidad de un barco${tipo ? ` con contenedores de ${tipo}'` : ""}).`);
    }
    if (toneladas > cantidad * tope + 1e-9) {
      throw new Error(`El peso (${redondear2(toneladas)} t) supera el tope de ${tope} t por contenedor para ${cantidad} contenedor(es).`);
    }
    return { toneladas: redondear2(toneladas), cantidad, sugeridos, modificado: cantidad !== sugeridos };
  }
  if (modo !== "peso") throw new Error("Selecciona el modo de cálculo del contenedor.");
  if (sugeridos > maxContenedores) {
    throw new Error(`La carga requiere ${fmt(sugeridos)} contenedores${tipo ? ` de ${tipo}'` : ""} y un barco admite hasta ${fmt(maxContenedores)}; divide la cotización.`);
  }
  return { toneladas: redondear2(toneladas), cantidad: sugeridos, sugeridos, modificado: false };
}

export function estimarFlete(tarifa, cantidadContenedores) {
  return {
    tarifaFleteMinPorContenedorUSD: tarifa.tarifaMinUSD,
    tarifaFleteMaxPorContenedorUSD: tarifa.tarifaMaxUSD,
    tarifaFleteMinUSD: redondear2(tarifa.tarifaMinUSD * cantidadContenedores),
    tarifaFleteMaxUSD: redondear2(tarifa.tarifaMaxUSD * cantidadContenedores),
    tiempoTransitoMinDias: tarifa.transitoMinDias,
    tiempoTransitoMaxDias: tarifa.transitoMaxDias,
  };
}

// Contenedores que necesita la carga con cada tipo, según su tope: topes = { 20: 23, 40: 25 }
// y la capacidad del barco: maximos = { 20: 24000, 40: 12000 }. Un tipo que no sirve (supera
// la capacidad) queda fuera; si no sirve ninguno, se informa el error.
export function contenedoresPorTipo({ pesoKg, topes, modo = "peso", cantidadManual, maximos = {} }) {
  const resultado = {};
  let primerError = null;
  for (const [tipo, tope] of Object.entries(topes)) {
    try {
      const contenedores = calcularContenedores({
        pesoKg, toneladasPorContenedor: tope, modo, cantidadManual,
        maxContenedores: Number(maximos[tipo]) || 24000, tipo,
      });
      resultado[tipo] = { ...contenedores, tope: Number(tope) };
    } catch (error) {
      primerError = primerError || error;
    }
  }
  if (!Object.keys(resultado).length) throw primerError;
  return resultado;
}

// entrada: { valorFOB, moneda, fleteLocal, gastosPuerto, costosLocales (otros), pesoKg, fleteMinUSD, fleteMaxUSD,
//            transitoMinDias, transitoMaxDias, margenDias }
// parametros: { iva, arancel }
// tipoCambio: CLP por 1 US$
export function calcularCostoImportacion(entrada, parametros, tipoCambio) {
  const tc = Number(tipoCambio);
  if (!Number.isFinite(tc) || tc <= 0) throw new Error("Tipo de cambio inválido.");
  const iva = Number(parametros.iva);
  const arancel = Number(parametros.arancel ?? 0);
  if (!Number.isFinite(iva) || iva < 0 || !Number.isFinite(arancel) || arancel < 0) {
    throw new Error("Los parámetros de IVA o arancel no son válidos.");
  }

  const aUSD = (monto) => (entrada.moneda === "CLP" ? Number(monto || 0) / tc : Number(monto || 0));
  const fobUSD = aUSD(entrada.valorFOB);
  const fleteLocalUSD = aUSD(entrada.fleteLocal);
  const gastosPuertoUSD = aUSD(entrada.gastosPuerto);
  const otrosGastosUSD = aUSD(entrada.costosLocales);
  const costosLocalesUSD = fleteLocalUSD + gastosPuertoUSD + otrosGastosUSD;
  const conValorCarga = fobUSD > 0;

  const escenario = (fleteUSD) => {
    if (!conValorCarga) {
      return { fleteUSD, cifUSD: null, arancelUSD: null, ivaUSD: null, totalUSD: fleteUSD + costosLocalesUSD };
    }
    const cifUSD = fobUSD + fleteUSD;
    const arancelUSD = cifUSD * arancel;
    const ivaUSD = (cifUSD + arancelUSD) * iva;
    const totalUSD = cifUSD + arancelUSD + ivaUSD + costosLocalesUSD;
    return { fleteUSD, cifUSD, arancelUSD, ivaUSD, totalUSD };
  };
  const minimo = escenario(Number(entrada.fleteMinUSD));
  const maximo = escenario(Number(entrada.fleteMaxUSD));
  const medio = escenario((Number(entrada.fleteMinUSD) + Number(entrada.fleteMaxUSD)) / 2);
  const margen = Math.max(0, Math.trunc(Number(entrada.margenDias || 0)));
  const peso = Number(entrada.pesoKg);
  const redondearSiHay = (n) => (n === null ? null : redondear2(n));

  return {
    tipoCambioUsado: tc,
    arancelPctUsado: arancel,
    ivaPctUsado: iva,
    valorCargaInformado: conValorCarga,
    valorFOBUSD: redondear2(fobUSD),
    fleteLocalUSD: redondear2(fleteLocalUSD),
    gastosPuertoUSD: redondear2(gastosPuertoUSD),
    otrosGastosUSD: redondear2(otrosGastosUSD),
    costosLocalesUSD: redondear2(costosLocalesUSD),
    cifMinUSD: redondearSiHay(minimo.cifUSD),
    cifMaxUSD: redondearSiHay(maximo.cifUSD),
    arancelMinUSD: redondearSiHay(minimo.arancelUSD),
    arancelMaxUSD: redondearSiHay(maximo.arancelUSD),
    ivaMinUSD: redondearSiHay(minimo.ivaUSD),
    ivaMaxUSD: redondearSiHay(maximo.ivaUSD),
    totalMinUSD: redondear2(minimo.totalUSD),
    totalMaxUSD: redondear2(maximo.totalUSD),
    totalUSD: redondear2(medio.totalUSD),
    costoTotalMinCLP: Math.round(minimo.totalUSD * tc),
    costoTotalMaxCLP: Math.round(maximo.totalUSD * tc),
    costoTotalCLP: Math.round(medio.totalUSD * tc),
    precioUnitarioFinalCLP: peso > 0 ? Math.round((medio.totalUSD * tc) / peso) : null, // CLP por kg
    margenDias: margen,
    transitoConMargenMinDias: Number(entrada.transitoMinDias) + margen,
    transitoConMargenMaxDias: Number(entrada.transitoMaxDias) + margen,
  };
}

export const OPERACIONES = ["importacion", "exportacion"];

// Calcula según el tipo de operación. En exportación el IVA y el arancel son 0 y el
// subtotal FOB + flete corresponde al precio CFR en lugar del CIF.
export function calcularCostoOperacion(entrada, parametros, tipoCambio) {
  const operacion = entrada.operacion === "exportacion" ? "exportacion" : "importacion";
  const resultado = calcularCostoImportacion(
    entrada,
    operacion === "exportacion" ? { iva: 0, arancel: 0 } : parametros,
    tipoCambio
  );
  return {
    ...resultado,
    operacion,
    exentoIva: operacion === "exportacion",
    baseIncoterm: operacion === "exportacion" ? "CFR" : "CIF",
  };
}
