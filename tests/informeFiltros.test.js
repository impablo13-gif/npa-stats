import test from "node:test";
import assert from "node:assert/strict";
import { filtrarPartido, filasJugadores, partesDe } from "../src/informeFiltros.js";
import { resumenPartes } from "../src/resumenPartes.js";

// Calculado a mano. a: 1ª 600 s, 2 goles, 1 pérdida · 2ª 1200 s, 1 gol, 3 pérdidas. b: 1ª 600 s, 4 recuperaciones.
const match = {
  halves: [
    { half: 1, players: [{ id: "a", name: "A", number: 1, seconds: 600, goals: 2, turnovers: 1 }, { id: "b", name: "B", number: 2, seconds: 600, recoveries: 4 }] },
    { half: 2, players: [{ id: "a", name: "A", number: 1, seconds: 1200, goals: 1, turnovers: 3 }] },
  ],
  players: [{ id: "a", name: "A", number: 1, seconds: 1800, goals: 3, turnovers: 4 }, { id: "b", name: "B", number: 2, seconds: 600, recoveries: 4 }],
  goalEvents: [
    { type: "for", half: 1, authorId: "a", onCourt: [{ id: "a" }, { id: "b" }] }, { type: "for", half: 1, authorId: "a", onCourt: [{ id: "a" }, { id: "b" }] },
    { type: "for", half: 2, authorId: "a", onCourt: [{ id: "a" }] }, { type: "against", half: 2, onCourt: [{ id: "a" }] },
  ],
  teamFouls: { 1: 2, 2: 3 },
};
const row = (r, k) => r.rows.find((x) => x.key === k);

test("sin filtros el total no cambia y no genera avisos", () => {
  const r = resumenPartes(filtrarPartido(match));
  assert.equal(row(r, "goals").total, 3);
  assert.deepEqual(r.checks, []);
});

test("filtro de parte: solo esa parte, y el total filtrado la suma", () => {
  const f = filtrarPartido(match, { half: 2 });
  assert.deepEqual(partesDe(f), [2]);
  assert.equal(f.players.find((p) => p.id === "a").turnovers, 3);
  assert.equal(f.players.find((p) => p.id === "b"), undefined);
  assert.equal(f.goalEvents.length, 2);
  assert.deepEqual(f.teamFouls, { 2: 3 });
  assert.deepEqual(resumenPartes(f).checks, []);
});

test("filtro de jugador: sus cifras y los goles donde participó", () => {
  const f = filtrarPartido(match, { playerId: "b" });
  const r = resumenPartes(f);
  assert.equal(row(r, "recoveries").total, 4);
  assert.equal(row(r, "goals"), undefined);
  assert.equal(f.goalEvents.length, 2); // solo estaba en pista en los 2 goles de la 1ª
  assert.equal(f.teamFouls, undefined); // las faltas de equipo no son suyas
  assert.deepEqual(r.checks, []);
});

test("tasa por 40': a = 3 goles en 1800 s = 4 por 40', b = 4 rec en 600 s = 16", () => {
  const rows = filasJugadores(match);
  assert.equal(rows[0].name, "A");
  assert.equal(rows[0].por40.goals, 4);
  assert.equal(rows.find((x) => x.id === "b").por40.recoveries, 16);
});

test("pocos minutos: no se inventa tasa", () => {
  const rows = filasJugadores({ halves: [{ half: 1, players: [{ id: "c", name: "C", seconds: 120, goals: 1 }] }], players: [] });
  assert.equal(rows[0].por40, null);
});

test("partido antiguo sin partes: filtra el total sin romperse", () => {
  const old = { players: [{ id: "a", goals: 2, seconds: 900 }, { id: "b", goals: 1, seconds: 900 }], goalEvents: [] };
  assert.equal(filtrarPartido(old, { playerId: "a" }).players.length, 1);
  assert.equal(filtrarPartido(old, { half: 1 }).halves, undefined);
});

test("partido antiguo: fila sin id y goles con id se cruzan por nombre", () => {
  const m = {
    halves: [{ half: 2, players: [{ name: "Jugador 3", number: 3, seconds: 480, goals: 1 }] }],
    players: [{ name: "Jugador 3", number: 3, seconds: 480, goals: 1 }],
    goalEvents: [
      { type: "for", half: 2, authorId: "p3", authorName: "Jugador 3", onCourt: [{ id: "p3", name: "Jugador 3" }] },
      { type: "against", half: 2, onCourt: [{ id: "p9", name: "Jugador 9" }] },
    ],
  };
  assert.equal(filtrarPartido(m, { playerId: "Jugador 3" }).goalEvents.length, 1);
});

import { compararJugadores } from "../src/informeFiltros.js";
test("compararJugadores: totales, por 40' y null si faltan jugadores", () => {
  const filas = [
    { key: "a", seconds: 600, stats: { goals: 2 }, por40: { goals: 8 } },
    { key: "b", seconds: 120, stats: { goals: 1 }, por40: null },
  ];
  const r = compararJugadores(filas, "a", "b");
  const g = r.lineas.find((l) => l.k === "goals");
  assert.deepEqual([g.a, g.b, g.a40, g.b40], [2, 1, 8, null]);
  assert.equal(r.lineas[0].a, 10);
  assert.equal(compararJugadores(filas, "a", "zz"), null);
});

import { serieBarras } from "../src/informeFiltros.js";
test("serieBarras: ordena, y en por 40' omite a quien no tiene tasa", () => {
  const filas = [
    { key: "a", number: 1, name: "A", stats: { goals: 1 }, por40: { goals: 4 } },
    { key: "b", number: 2, name: "B", stats: { goals: 3 }, por40: null },
  ];
  assert.deepEqual(serieBarras(filas, "goals").items.map((i) => i.key), ["b", "a"]);
  const s = serieBarras(filas, "goals", true);
  assert.deepEqual([s.items.length, s.max], [1, 4]);
});

import { quintetosPartido } from "../src/informeFiltros.js";
test("quinteto: lista por parte y filtra solo los goles de ese quinteto", () => {
  const q1 = [{ id: "a" }, { id: "b" }], q2 = [{ id: "a" }, { id: "c" }];
  const m = { goalEvents: [
    { type: "for", half: 1, onCourt: q1 }, { type: "against", half: 1, onCourt: q1 }, { type: "for", half: 2, onCourt: q2 },
  ] };
  const lista = quintetosPartido(m);
  assert.equal(lista.length, 2);
  const k = lista.find((q) => q.favor === 1 && q.contra === 1).key;
  assert.equal(filtrarPartido(m, { quinteto: k }).goalEvents.length, 2);
  assert.equal(quintetosPartido(m, 2).length, 1);
});
