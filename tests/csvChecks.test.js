import test from "node:test";
import assert from "node:assert/strict";
import { matchEventsRows, matchEventsCsv, matchSecondOf } from "../src/csvPartido.js";
import { matchChecks } from "../src/checks.js";

const labels = { phase: { ABP: "ABP" }, discipline: { yellow: "Amarilla" }, zoned: { shotsOn: "Tiro a puerta" }, zone: { z1: "Zona 1" } };
const match = {
  halfLength: 20,
  players: [{ id: "a", name: "Ana", number: 7 }],
  goalEvents: [
    { type: "for", half: 1, remaining: 900, authorId: "a", authorName: "Ana", assistName: "Beto", phase: "ABP", zone: "z1", onCourt: [{ number: 7 }, { number: 9 }] },
    { type: "against", half: 2, remaining: 1100, phase: "ABP", onCourt: [{ number: 7 }] },
  ],
  disciplineEvents: [{ type: "yellow", half: 1, remaining: 600, playerName: "Ana", playerNumber: 7 }],
  zonedEvents: [{ key: "shotsOn", half: 1, remaining: 1000, playerName: "Ana", playerNumber: 7, zone: "z1" }, { key: "fouls", half: 1, remaining: 500, playerName: "Ana", playerNumber: 7, zone: "z1" }],
  timeouts: [{ team: "for", half: 2, remaining: 800 }],
  rotations: [{ half: 1, startRemaining: 1200, endRemaining: 700, durationSeconds: 500, playerName: "Ana", playerNumber: 7 }],
};

test("segundo de partido: suma las partes anteriores y la prórroga dura 3 min", () => {
  assert.equal(matchSecondOf(match, 1, 900), 300);
  assert.equal(matchSecondOf(match, 2, 1100), 1200 + 100);
  assert.equal(matchSecondOf(match, 3, 100), 2400 + 80);
  assert.equal(matchSecondOf(match, 1, undefined), null);
});

test("eventos en orden de juego, sin duplicar las faltas", () => {
  const rows = matchEventsRows(match, labels);
  const ts = rows.map((r) => r.t);
  assert.deepEqual(ts, [...ts].sort((a, b) => a - b));
  assert.equal(rows.filter((r) => r.tipo === "Falta cometida").length, 0); // las faltas con zona se anotan como disciplina, no como acción
  const gol = rows.find((r) => r.tipo === "Gol a favor");
  assert.deepEqual([gol.dorsal, gol.jugador, gol.fase, gol.zona], [7, "Ana", "ABP", "Zona 1"]);
  assert.ok(gol.detalle.includes("asist. Beto") && gol.detalle.includes("7-9"));
  assert.ok(rows.some((r) => r.tipo === "Tiempo muerto" && r.equipo === "nuestro"));
  assert.equal(rows.filter((r) => r.tipo === "Entra a pista" || r.tipo === "Sale de pista").length, 2);
});

test("CSV: BOM, separador ; y comillas escapadas", () => {
  const csv = matchEventsCsv({ ...match, goalEvents: [{ type: "for", half: 1, remaining: 900, authorName: 'Ana "la 7"', phase: "ABP" }] }, labels);
  assert.ok(csv.startsWith("\ufeff\"parte\";\"reloj\";\"segundo_partido\""));
  assert.ok(csv.includes('"Ana ""la 7"""'));
});

test("comprobaciones al finalizar: marcador, fase, autor fuera de pista y convocados sin jugar", () => {
  const ok = matchChecks({ goalEvents: [{ type: "for", phase: "ABP", authorId: "a", onCourt: [{ id: "a" }] }], teamGoals: 1, rivalScore: 0, players: [{ id: "a", name: "Ana", number: 7 }], convocados: ["a"], stats: { a: { seconds: 60 } } });
  assert.deepEqual(ok, []);
  const mal = matchChecks({
    goalEvents: [{ type: "for", authorId: "b", authorName: "Beto", onCourt: [{ id: "a" }] }], teamGoals: 2, rivalScore: 1,
    players: [{ id: "a", name: "Ana", number: 7 }, { id: "c", name: "Cris", number: 3 }], convocados: ["a", "c"], stats: { a: { seconds: 60 }, c: { seconds: 0 } },
  });
  const texts = mal.map((c) => c.text).join("\n");
  assert.ok(texts.includes("marcador dice 2 a favor"));
  assert.ok(texts.includes("marcador dice 1 en contra"));
  assert.ok(texts.includes("sin fase"));
  assert.ok(texts.includes("Beto"));
  assert.ok(mal.some((c) => c.level === "info" && c.text.includes("Cris")));
});
