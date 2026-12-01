// Pruebas del motor de cálculo (node --test). Ejecutar: npm test
// Caso de referencia: Tabla 17 del informe (valores ilustrativos).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  calcularContenedores,
  calcularCostoImportacion,
  calcularCostoOperacion,
  contenedoresPorTipo,
  estimarFlete,
} from "../utils/calculoCosto.js";

const PARAMS = { iva: 0.19, arancel: 0 };

test("CP-01 Tabla 17: 50 t, 2 contenedores de 40', FOB US$ 35.000, dólar $950", () => {
  const cont = calcularContenedores({ pesoKg: 50000, toneladasPorContenedor: 25 });
  assert.equal(cont.cantidad, 2);
  const flete = estimarFlete({ tarifaMinUSD: 2350, tarifaMaxUSD: 3850, transitoMinDias: 26, transitoMaxDias: 34 }, cont.cantidad);
  assert.equal(flete.tarifaFleteMinUSD, 4700);
  assert.equal(flete.tarifaFleteMaxUSD, 7700);

  const r = calcularCostoImportacion(
    { valorFOB: 35000, moneda: "USD", costosLocales: 0, pesoKg: 50000,
      fleteMinUSD: 4700, fleteMaxUSD: 7700, transitoMinDias: 26, transitoMaxDias: 34, margenDias: 0 },
    PARAMS, 950
  );
  assert.equal(r.cifMinUSD, 39700);
  assert.equal(r.cifMaxUSD, 42700);
  assert.equal(r.ivaMinUSD, 7543);
  assert.equal(r.ivaMaxUSD, 8113);
  assert.equal(r.totalMinUSD, 47243);
  assert.equal(r.totalMaxUSD, 50813);
  assert.equal(r.costoTotalMinCLP, 44880850);
  assert.equal(r.costoTotalMaxCLP, 48272350);
});

test("CP-02 contenedores: borde exacto de 25 t usa 1, 25,001 t usa 2", () => {
  assert.equal(calcularContenedores({ pesoKg: 25000, toneladasPorContenedor: 25 }).cantidad, 1);
  assert.equal(calcularContenedores({ pesoKg: 25001, toneladasPorContenedor: 25 }).cantidad, 2);
  assert.equal(calcularContenedores({ pesoKg: 60000, toneladasPorContenedor: 25 }).cantidad, 3);
  assert.equal(calcularContenedores({ pesoKg: 1, toneladasPorContenedor: 25 }).cantidad, 1);
});

test("CP-03 contenedores manuales: se respeta el valor y se marca como modificado", () => {
  const r = calcularContenedores({ pesoKg: 30000, toneladasPorContenedor: 25, modo: "manual", cantidadManual: 3 });
  assert.equal(r.cantidad, 3);
  assert.equal(r.sugeridos, 2);
  assert.equal(r.modificado, true);
});

test("CP-04 contenedores manuales insuficientes para el peso se rechazan", () => {
  assert.throws(
    () => calcularContenedores({ pesoKg: 60000, toneladasPorContenedor: 25, modo: "manual", cantidadManual: 2 }),
    /supera el tope/
  );
});

test("CP-05 datos inválidos: peso cero, negativo o cantidad no entera", () => {
  assert.throws(() => calcularContenedores({ pesoKg: 0, toneladasPorContenedor: 25 }), /mayor que cero/);
  assert.throws(() => calcularContenedores({ pesoKg: -5, toneladasPorContenedor: 25 }), /mayor que cero/);
  assert.throws(
    () => calcularContenedores({ pesoKg: 1000, toneladasPorContenedor: 25, modo: "manual", cantidadManual: 1.5 }),
    /entero/
  );
});

test("CP-06 arancel 6 %: el IVA se calcula sobre CIF + arancel", () => {
  const r = calcularCostoImportacion(
    { valorFOB: 10000, moneda: "USD", costosLocales: 0, pesoKg: 1000,
      fleteMinUSD: 1000, fleteMaxUSD: 1000, transitoMinDias: 30, transitoMaxDias: 30 },
    { iva: 0.19, arancel: 0.06 }, 1000
  );
  assert.equal(r.cifMinUSD, 11000);
  assert.equal(r.arancelMinUSD, 660);
  assert.equal(r.ivaMinUSD, 2215.4); // (11000 + 660) × 0,19
  assert.equal(r.totalMinUSD, 13875.4);
});

test("CP-07 el seguro no se suma y los costos locales van al final, sin IVA", () => {
  const r = calcularCostoImportacion(
    { valorFOB: 10000, moneda: "USD", costosLocales: 500, seguro: 999, pesoKg: 1000,
      fleteMinUSD: 1000, fleteMaxUSD: 1000, transitoMinDias: 30, transitoMaxDias: 30 },
    PARAMS, 1000
  );
  assert.equal(r.cifMinUSD, 11000);
  assert.equal(r.totalMinUSD, 11000 * 1.19 + 500);
});

test("CP-08 moneda CLP: el FOB se convierte a US$ con el tipo de cambio", () => {
  const r = calcularCostoImportacion(
    { valorFOB: 9500000, moneda: "CLP", costosLocales: 0, pesoKg: 1000,
      fleteMinUSD: 0, fleteMaxUSD: 0, transitoMinDias: 30, transitoMaxDias: 30 },
    PARAMS, 950
  );
  assert.equal(r.valorFOBUSD, 10000);
  assert.equal(r.costoTotalCLP, Math.round(10000 * 1.19 * 950));
});

test("CP-09 margen de contingencia se suma al tránsito", () => {
  const r = calcularCostoImportacion(
    { valorFOB: 1, moneda: "USD", pesoKg: 1, fleteMinUSD: 1, fleteMaxUSD: 2,
      transitoMinDias: 26, transitoMaxDias: 34, margenDias: 5 },
    PARAMS, 950
  );
  assert.equal(r.transitoConMargenMinDias, 31);
  assert.equal(r.transitoConMargenMaxDias, 39);
});

test("CP-10 tipo de cambio inválido detiene el cálculo", () => {
  assert.throws(
    () => calcularCostoImportacion({ valorFOB: 1, pesoKg: 1, fleteMinUSD: 1, fleteMaxUSD: 1 }, PARAMS, 0),
    /Tipo de cambio/
  );
});

test("CP-11 opciones de contenedor: el 20' admite 23 t y el 40' 25 t", () => {
  const topes = { 20: 23, 40: 25 };
  const cantidades = (pesoKg) =>
    Object.fromEntries(Object.entries(contenedoresPorTipo({ pesoKg, topes })).map(([tipo, c]) => [tipo, c.cantidad]));
  assert.deepEqual(cantidades(50000), { 20: 3, 40: 2 });
  assert.deepEqual(cantidades(46000), { 20: 2, 40: 2 });
  assert.deepEqual(cantidades(23000), { 20: 1, 40: 1 });
  assert.deepEqual(cantidades(23001), { 20: 2, 40: 1 });
  // Con muchas toneladas siguen saliendo las dos opciones (antes el límite era 100).
  assert.deepEqual(cantidades(2400000), { 20: 105, 40: 96 });
  assert.throws(() => contenedoresPorTipo({ pesoKg: 0, topes }), /peso en kg mayor que cero/);
});

test("CP-12 sin valor de la carga: el total es flete + costos locales, sin CIF, arancel ni IVA", () => {
  const r = calcularCostoImportacion(
    { valorFOB: 0, moneda: "USD", costosLocales: 500, pesoKg: 50000,
      fleteMinUSD: 4600, fleteMaxUSD: 7600, transitoMinDias: 25, transitoMaxDias: 32 },
    PARAMS,
    950
  );
  assert.equal(r.valorCargaInformado, false);
  assert.deepEqual([r.cifMinUSD, r.arancelMaxUSD, r.ivaMinUSD, r.ivaMaxUSD], [null, null, null, null]);
  assert.equal(r.totalMinUSD, 5100);
  assert.equal(r.totalMaxUSD, 8100);
  assert.equal(r.costoTotalCLP, Math.round(6600 * 950));
});

test("CP-13 exportación: sin IVA ni arancel; el subtotal FOB + flete es el precio CFR", () => {
  const entrada = { operacion: "exportacion", valorFOB: 50000, moneda: "USD", costosLocales: 200, pesoKg: 30000,
    fleteMinUSD: 1800, fleteMaxUSD: 3200, transitoMinDias: 4, transitoMaxDias: 7, margenDias: 0 };
  // Aunque el arancel de importación esté en 6 %, a una exportación no se le aplica.
  const r = calcularCostoOperacion(entrada, { iva: 0.19, arancel: 0.06 }, 950);
  assert.equal(r.operacion, "exportacion");
  assert.equal(r.exentoIva, true);
  assert.equal(r.baseIncoterm, "CFR");
  assert.equal(r.ivaPctUsado, 0);
  assert.equal(r.arancelPctUsado, 0);
  assert.equal(r.cifMinUSD, 51800); // FOB + flete = CFR
  assert.equal(r.ivaMinUSD, 0);
  assert.equal(r.totalMinUSD, 52000);
  assert.equal(r.totalMaxUSD, 53400);
  assert.equal(r.costoTotalMinCLP, 52000 * 950);
});

test("CP-14 importación con calcularCostoOperacion da lo mismo que el cálculo original", () => {
  const entrada = { valorFOB: 35000, moneda: "USD", costosLocales: 0, pesoKg: 50000,
    fleteMinUSD: 4700, fleteMaxUSD: 7700, transitoMinDias: 26, transitoMaxDias: 34, margenDias: 0 };
  const original = calcularCostoImportacion(entrada, PARAMS, 950);
  const r = calcularCostoOperacion({ ...entrada, operacion: "importacion" }, PARAMS, 950);
  assert.equal(r.operacion, "importacion");
  assert.equal(r.baseIncoterm, "CIF");
  assert.equal(r.exentoIva, false);
  for (const campo of ["cifMinUSD", "ivaMinUSD", "totalMinUSD", "totalMaxUSD", "costoTotalCLP"]) {
    assert.equal(r[campo], original[campo], campo);
  }
  // Un valor desconocido se trata como importación (la regla más conservadora: con IVA).
  assert.equal(calcularCostoOperacion({ ...entrada, operacion: "otra" }, PARAMS, 950).operacion, "importacion");
});

test("CP-15 capacidad del barco: hasta 24.000 contenedores de 20' y 12.000 de 40'", () => {
  const topes = { 20: 23, 40: 25 };
  const maximos = { 20: 24000, 40: 12000 };
  const cantidades = (pesoKg) =>
    Object.fromEntries(
      Object.entries(contenedoresPorTipo({ pesoKg, topes, maximos })).map(([tipo, c]) => [tipo, c.cantidad])
    );
  // 300.000 t caben justo en 12.000 de 40'; 300.001 t ya no, y queda solo el de 20'.
  assert.deepEqual(cantidades(300000000), { 20: 13044, 40: 12000 });
  assert.deepEqual(cantidades(300001000), { 20: 13044 });
  // Más de 552.000 t no caben en ningún barco: se pide dividir la cotización.
  assert.throws(() => contenedoresPorTipo({ pesoKg: 552001000, topes, maximos }), /divide la cotización/);
  // Cantidad manual: el de 40' admite hasta 12.000.
  assert.equal(
    calcularContenedores({ pesoKg: 1000, toneladasPorContenedor: 25, modo: "manual", cantidadManual: 12000, maxContenedores: 12000 }).cantidad,
    12000
  );
  assert.throws(
    () => calcularContenedores({ pesoKg: 1000, toneladasPorContenedor: 25, modo: "manual", cantidadManual: 12001, maxContenedores: 12000, tipo: "40" }),
    /12\.000/
  );
});

test("CP-16 flete local y gastos en el puerto: opcionales, en la moneda elegida y sin IVA", () => {
  const base = { valorFOB: 10000, pesoKg: 1000, fleteMinUSD: 1000, fleteMaxUSD: 1000, transitoMinDias: 30, transitoMaxDias: 30 };
  const sinCostos = calcularCostoImportacion({ ...base, moneda: "USD" }, PARAMS, 1000);
  assert.equal(sinCostos.fleteLocalUSD, 0);
  assert.equal(sinCostos.gastosPuertoUSD, 0);
  const usd = calcularCostoImportacion({ ...base, moneda: "USD", fleteLocal: 300, gastosPuerto: 200, costosLocales: 50 }, PARAMS, 1000);
  assert.equal(usd.fleteLocalUSD, 300);
  assert.equal(usd.gastosPuertoUSD, 200);
  assert.equal(usd.costosLocalesUSD, 550);
  assert.equal(usd.totalMinUSD, sinCostos.totalMinUSD + 550);
  // En pesos: 300.000 CLP con dólar a 1.000 son US$ 300.
  const clp = calcularCostoImportacion({ ...base, valorFOB: 10000000, moneda: "CLP", fleteLocal: 300000, gastosPuerto: 200000 }, PARAMS, 1000);
  assert.equal(clp.fleteLocalUSD, 300);
  assert.equal(clp.gastosPuertoUSD, 200);
});
