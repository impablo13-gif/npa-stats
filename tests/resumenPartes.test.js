import test from "node:test";
import assert from "node:assert/strict";
import { resumenPartes, resumenPartesHtml, resumenPartesRows, diff21 } from "../src/resumenPartes.js";

// Calculado a mano: tiros a puerta 2+3=5, pérdidas 4+1=5, recuperaciones 6+2=8.
const match = {
  halves: [
    { half: 1, players: [{ shotsOn: 1, turnovers: 3, recoveries: 4 }, { shotsOn: 1, turnovers: 1, recoveries: 2 }] },
    { half: 2, players: [{ shotsOn: 3, turnovers: 1, recoveries: 2 }] },
  ],
  players: [{ shotsOn: 5, turnovers: 5, recoveries: 8 }],
  goalEvents: [{ type: "for", half: 1 }, { type: "for", half: 2 }, { type: "against", half: 2 }],
  teamFouls: { 1: 3, 2: 4 },
};
const row = (r, k) => r.rows.find((x) => x.key === k);

test("total = suma de partes y coincide con el guardado", () => {
  const r = resumenPartes(match);
  assert.deepEqual(r.halves, [1, 2]);
  assert.deepEqual(row(r, "shotsOn").per, { 1: 2, 2: 3 });
  assert.equal(row(r, "shotsOn").total, 5);
  assert.equal(row(r, "turnovers").total, 5);
  assert.equal(row(r, "recoveries").total, 8);
  assert.deepEqual(r.checks, []);
});

test("goles y faltas de equipo por parte", () => {
  const r = resumenPartes(match);
  assert.deepEqual(row(r, "gf").per, { 1: 1, 2: 1 });
  assert.deepEqual(row(r, "gc").per, { 1: 0, 2: 1 });
  assert.equal(row(r, "tf").total, 7);
});

test("avisa si partes y total guardado no cuadran", () => {
  const r = resumenPartes({ ...match, players: [{ shotsOn: 9, turnovers: 5, recoveries: 8 }] });
  assert.equal(r.checks.length, 1);
  assert.match(r.checks[0], /Tiros a puerta/);
});

test("partido antiguo sin partes: solo total, sin inventar desglose", () => {
  const r = resumenPartes({ players: [{ shotsOn: 4 }], goalEvents: [] });
  assert.equal(r.hasHalves, false);
  assert.equal(row(r, "shotsOn").total, 4);
  assert.match(resumenPartesHtml({ players: [{ shotsOn: 4 }] }), /sin desglose por parte/);
});

test("prórroga aparece como columna", () => {
  const m = { halves: [{ half: 1, players: [] }, { half: 2, players: [] }, { half: 3, players: [{ goals: 1 }] }], players: [{ goals: 1 }] };
  assert.deepEqual(resumenPartes(m).halves, [1, 2, 3]);
  assert.match(resumenPartesHtml(m), /Prórroga 1/);
});

// Calculado a mano: finalizaciones 1ª=1+1+2=4, 2ª=1+3+0+1=5, total 9.
// Efectividad 25% / 20% / 2/9=22,2% (NO el promedio 22,5%). Balance rec-pér: 1 / 1 / 2.
const m2 = {
  halves: [
    { half: 1, players: [{ goals: 1, shotsOn: 1, shotsOff: 2, recoveries: 4, turnovers: 3 }] },
    { half: 2, players: [{ goals: 1, shotsOn: 3, shotsPost: 1, recoveries: 2, turnovers: 1 }] },
  ],
  players: [{ goals: 2, shotsOn: 4, shotsOff: 2, shotsPost: 1, recoveries: 6, turnovers: 4 }],
};

test("derivados: finalizaciones, efectividad recalculada y balance", () => {
  const r = resumenPartes(m2);
  assert.deepEqual(row(r, "fin").per, { 1: 4, 2: 5 });
  assert.equal(row(r, "fin").total, 9);
  assert.equal(row(r, "efec").per[1], 25);
  assert.equal(row(r, "efec").per[2], 20);
  assert.ok(Math.abs(row(r, "efec").total - 22.222) < 0.01);
  assert.deepEqual(row(r, "bal").per, { 1: 1, 2: 1 });
  assert.equal(row(r, "bal").total, 2);
});

test("diferencia 2ª−1ª: puntos en porcentajes y nula sin desglose", () => {
  const r = resumenPartes(m2);
  assert.equal(diff21(row(r, "fin"), r.hasHalves), 1);
  assert.equal(diff21(row(r, "efec"), r.hasHalves), -5);
  const html = resumenPartesHtml(m2);
  assert.match(html, /2ª − 1ª/);
  assert.match(html, /-5 pp/);
  assert.match(html, /22%/);
  const old = resumenPartes({ goalEvents: [{ type: "for", half: 1 }], players: [{ goals: 1 }] });
  assert.equal(diff21(old.rows[0], old.hasHalves), null);
  assert.doesNotMatch(resumenPartesHtml({ goalEvents: [{ type: "for", half: 1 }], players: [{ goals: 1 }] }), /2ª − 1ª/);
});

test("efectividad sin finalizaciones no divide por cero", () => {
  const r = resumenPartes({ halves: [{ half: 1, players: [{ recoveries: 1 }] }, { half: 2, players: [{ shotsOn: 1 }] }], players: [{ recoveries: 1, shotsOn: 1 }] });
  assert.equal(row(r, "efec").per[1], null);
  assert.equal(diff21(row(r, "efec"), true), null);
});

test("filas de Excel: mismas cifras, con diferencia y sin celdas inventadas", () => {
  const rows = resumenPartesRows(m2);
  const fin = rows.find((x) => x["Estadística"].startsWith("Finalizaciones"));
  assert.deepEqual([fin["1ª parte"], fin["2ª parte"], fin.TOTAL, fin["2ª − 1ª"]], [4, 5, 9, 1]);
  const ef = rows.find((x) => x["Estadística"].startsWith("Efectividad"));
  assert.equal(ef.TOTAL, 22.2);
  assert.equal(ef["2ª − 1ª"], -5);
  const old = resumenPartesRows({ goalEvents: [{ type: "for", half: 1 }], players: [{ goals: 1 }] });
  assert.equal(old[0]["1ª parte"], "");
  assert.equal("2ª − 1ª" in old[0], false);
});
