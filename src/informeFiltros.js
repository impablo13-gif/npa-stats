/* Filtros del informe interactivo. Lógica pura sobre el partido guardado:
 * la pantalla solo pinta lo que devuelve (y reutiliza resumenPartes, así que
 * las cifras son las mismas que las del informe estático).
 * Filtros: parte ("all" | número de parte) y jugador (id o null). */

import { quintetBalance } from "./analisis.js";
import { rowKey } from "./jugadores.js";

export const PLAYER_COLS = [
  ["goals", "G"], ["assists", "A"], ["shotsOn", "TP"], ["shotsOff", "TF"], ["shotsPost", "TPa"],
  ["turnovers", "Pér"], ["recoveries", "Rec"], ["fouls", "FC"], ["foulsReceived", "FR"],
  ["yellow", "TA"], ["red", "TR"], ["saves", "Par"],
];
const NUM_KEYS = ["seconds", ...PLAYER_COLS.map(([k]) => k), "gkOneVsOne", "gkInterceptions", "gkDistOk", "gkDistBad"];
// Menos de 5' de juego, una tasa por 40' amplifica el ruido: no se calcula.
export const MIN_SECONDS_RATE = 300;

export const keyOf = (p) => (p && (p.id ?? p.name)) ?? "?";
export const partesDe = (match) => (Array.isArray(match && match.halves) ? match.halves.map((h) => Number(h.half)).sort((a, b) => a - b) : []);

function sumar(listas) {
  const out = new Map();
  listas.flat().forEach((p) => {
    if (!p) return;
    const k = keyOf(p);
    if (!out.has(k)) out.set(k, { ...p, ...Object.fromEntries(NUM_KEYS.map((n) => [n, 0])) });
    const acc = out.get(k);
    NUM_KEYS.forEach((n) => { acc[n] += p[n] || 0; });
  });
  return [...out.values()];
}

export function filtrarPartido(match = {}, { half = "all", playerId = null, quinteto = null } = {}) {
  const todas = Array.isArray(match.halves) ? match.halves : [];
  const sel = todas.filter((h) => half === "all" || Number(h.half) === Number(half));
  const soloJugador = (lista) => (playerId === null ? lista : (lista || []).filter((p) => keyOf(p) === playerId));
  const halves = sel.map((h) => ({ half: h.half, players: soloJugador(h.players) }));
  const keepHalf = (h) => half === "all" || (Number(h) || 1) === Number(half);
  // Partidos antiguos: la fila del jugador puede no llevar id y los goles sí
  // (o al revés), así que se comparan id y nombre del jugador a la vez.
  const ident = new Set([playerId]);
  todas.forEach((h) => (h.players || []).forEach((p) => { if (keyOf(p) === playerId) { ident.add(p.id); ident.add(p.name); } }));
  ident.delete(undefined);
  const es = (id, name) => ident.has(id) || ident.has(name);
  const goalEvents = (match.goalEvents || []).filter((e) => keepHalf(e.half)
    && (quinteto === null || (e.onCourt || []).map(rowKey).sort().join("|") === quinteto)
    && (playerId === null || es(e.authorId, e.authorName) || es(e.assistId, e.assistName) || (e.onCourt || []).some((p) => es(p.id, p.name))));
  const teamFouls = match.teamFouls && playerId === null && quinteto === null
    ? Object.fromEntries(Object.entries(match.teamFouls).filter(([h]) => keepHalf(h))) : undefined;
  // Con desglose, el total filtrado es la suma de las partes filtradas.
  const players = todas.length ? sumar(halves.map((h) => h.players))
    : soloJugador(match.players);
  return { ...match, halves: todas.length ? halves : undefined, players, goalEvents, teamFouls };
}

/* Filas de la tabla de jugadores para la parte elegida, con tasa por 40'. */
export function filasJugadores(match = {}, half = "all") {
  const f = filtrarPartido(match, { half });
  return (f.players || []).filter((p) => NUM_KEYS.some((k) => p[k])).map((p) => {
    const por40 = p.seconds >= MIN_SECONDS_RATE
      ? Object.fromEntries(PLAYER_COLS.map(([k]) => [k, Math.round(((p[k] || 0) * 2400 / p.seconds) * 10) / 10]))
      : null;
    return { key: keyOf(p), id: p.id, name: p.name, number: p.number, seconds: p.seconds || 0, stats: p, por40 };
  }).sort((a, b) => b.seconds - a.seconds);
}

/* Comparación de dos jugadores sobre las filas ya filtradas por parte.
 * Devuelve una línea por estadística con total y tasa por 40' (null si <5'). */
export function compararJugadores(filas = [], keyA, keyB) {
  const a = filas.find((f) => f.key === keyA), b = filas.find((f) => f.key === keyB);
  if (!a || !b) return null;
  return {
    a, b,
    lineas: [["seconds", "Min"], ...PLAYER_COLS].map(([k, l]) => {
      const sec = k === "seconds";
      return { k, l, a: sec ? Math.floor(a.seconds / 60) : a.stats[k] || 0, b: sec ? Math.floor(b.seconds / 60) : b.stats[k] || 0,
        a40: sec || !a.por40 ? null : a.por40[k], b40: sec || !b.por40 ? null : b.por40[k] };
    }),
  };
}

/* Serie para el gráfico de barras: una estadística por jugador, ordenada de
 * mayor a menor. Por 40' omite a quien tenga <5' (valor null). */
export function serieBarras(filas = [], k, por40 = false) {
  const items = filas.map((f) => ({ key: f.key, label: `#${f.number} ${f.name}`, v: por40 ? (f.por40 ? f.por40[k] : null) : f.stats[k] || 0 }))
    .filter((i) => i.v !== null);
  items.sort((x, y) => y.v - x.v);
  return { items, max: Math.max(0, ...items.map((i) => i.v)) };
}

/* Quintetos que marcaron o encajaron en el partido (por parte). Solo hay datos
 * de goles por quinteto, no de minutos ni de otras estadísticas. */
export function quintetosPartido(match = {}, half = "all") {
  return quintetBalance([filtrarPartido(match, { half })]);
}
