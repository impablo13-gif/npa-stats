import test from "node:test";
import assert from "node:assert/strict";
import { aPapelera, restaurar, listarPapelera } from "../src/papelera.js";

const fake = (data, { failSet = false } = {}) => {
  const m = new Map(Object.entries(data));
  return {
    m,
    get: async (k) => (m.has(k) ? { value: m.get(k) } : null),
    set: async (k, v) => (failSet ? false : (m.set(k, v), true)),
    del: async (k) => m.delete(k),
    list: async (p) => ({ keys: [...m.keys()].filter((k) => k.startsWith(p)) }),
  };
};
const key = "matches:t1:2026-09-20";
const value = JSON.stringify({ date: "2026-09-20", rivalName: "X", reportHtml: "<p>" });

test("borrar y restaurar deja el partido identico", async () => {
  const s = fake({ [key]: value });
  assert.equal(await aPapelera(s, key), true);
  assert.equal(s.m.has(key), false);
  const [item] = await listarPapelera(s, "t1");
  assert.equal(item.match.rivalName, "X");
  assert.equal(await restaurar(s, item.key), true);
  assert.deepEqual([...s.m], [[key, value]]);
});

test("si no se puede escribir la papelera, no se borra nada", async () => {
  const s = fake({ [key]: value }, { failSet: true });
  assert.equal(await aPapelera(s, key), false);
  assert.equal(s.m.get(key), value);
});
