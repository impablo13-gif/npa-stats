import test from "node:test";
import assert from "node:assert/strict";
import { describeRecord, moveStat } from "../src/ultimoRegistro.js";

const players = [{ id: "a", name: "Ana" }, { id: "b", name: "Beto" }];
const ctx = {
  players,
  actionLabels: { shotsOn: "Tiro a puerta", yellow: "Amarilla" },
  zoneLabels: { z1: "Ataque centro" },
  zonedEvents: [{ id: "zone-1", zone: "z1" }],
  goalEvents: [{ id: "g1", type: "for", authorName: "Ana", phase: "ABP" }, { id: "g2", type: "for", ownGoal: true }],
};

test("describe lo recién marcado y si se puede editar", () => {
  assert.deepEqual(describeRecord({ kind: "action", playerId: "a", key: "shotsOn", zoneId: "zone-1" }, ctx), { text: "Tiro a puerta · Ana · Ataque centro", editable: true, zone: "z1" });
  assert.equal(describeRecord({ kind: "action", playerId: "a", key: "yellow" }, ctx).editable, false);
  assert.equal(describeRecord({ kind: "goal", id: "g1" }, ctx).text, "Gol · Ana · ABP");
  assert.equal(describeRecord({ kind: "goal", id: "g2" }, ctx).editable, false);
  assert.equal(describeRecord({ kind: "goal", id: "borrado" }, ctx), null);
  assert.equal(describeRecord(undefined, ctx), null);
});

test("moveStat pasa una acción de un jugador a otro sin tocar el resto", () => {
  const before = { 1: { a: { seconds: 60, shotsOn: 2 } } };
  const after = moveStat(before, 1, "a", "b", "shotsOn");
  assert.deepEqual(after[1], { a: { seconds: 60, shotsOn: 1 }, b: { seconds: 0, shotsOn: 1 } });
  assert.equal(before[1].a.shotsOn, 2);
  assert.equal(moveStat(before, 1, "a", "a", "shotsOn"), before);
});
