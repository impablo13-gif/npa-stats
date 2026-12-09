import React, { useState, useEffect, useRef, useCallback, useMemo } from "react";
import {
  Play, Pause, RotateCcw, Plus, Minus, X, Save,
  Shirt, ChevronRight, Trash2, History, ClipboardList,
  Target, Footprints, Shield, Hand, ArrowLeftRight, AlertTriangle, Camera, BarChart3, Users, Check, ZoomIn,
  Home, FileSpreadsheet, ArrowRight, Trophy, Settings, Star, Dumbbell, CheckCheck, Undo2, Clock3, MapPin,
  Maximize2, Minimize2, Download, RefreshCw, WifiOff, Share2, Upload, DatabaseBackup,
  Swords, ShieldCheck, Send, Ban, TimerReset, FileUp,
} from "lucide-react";
import { storage, requestPersistence } from "./storage.js";
import { aPapelera, restaurar, listarPapelera } from "./papelera.js";
import { isPlaceholderRoster, mergeRoster, parseRosterFile } from "./rosterImport.js";
import { matchEventsCsv, matchEventsRows } from "./csvPartido.js";
import { matchChecks } from "./checks.js";
import { describeRecord, moveStat } from "./ultimoRegistro.js";
import { ZONE_ACTIONS, ZONES_COARSE, ZONES_FINE, ZONE_LABELS, FINE_ROW_NAMES, toCoarseKey, isFineKey, collectZoneEvents, playersOf, filterEvents, countByZone, eventsToCsv } from "./zonas.js";
import { selectMatches, seasonTable, playerReport, tableToCsv, seriesToCsv } from "./jugadores.js";
import { buildPlayerReportHtml } from "./fichaHtml.js";
import { buildBalanceBody } from "./balanceHtml.js";
import { resumenPartesHtml, resumenPartes, resumenPartesRows, diff21, halfName } from "./resumenPartes.js";
import { filtrarPartido, filasJugadores, partesDe, compararJugadores, serieBarras, quintetosPartido, PLAYER_COLS as INFORME_COLS } from "./informeFiltros.js";
import { seasonSummary, goalsByMinute, quintetBalance, goalsByPhase, BUCKET_OPTIONS, QUINTET_LOW_SAMPLE } from "./analisis.js";
import { buildSeasonReportHtml } from "./memoriaHtml.js";
import { buildBackup, summarizeBackup, fmtBytes, backupFileName, shareOrDownload, readBackupFile, applyBackup } from "./backup.js";

/* TOKENS — colores del escudo real del Noia Portus Apostoli FS:
   rojo (la daga/espada), negro (texto y balón) y blanco, sobre un fondo
   oscuro neutro para que se lea bien en pista. */
const T = {
  bg: "#0A0A0A",
  surface: "#161616",
  surface2: "#1F1F1F",
  surface3: "#2A2A2A",
  red: "#E63946",
  redDim: "#7A1620",
  white: "#F7F7F5",
  negative: "#8B2635",
  amber: "#E3B23C",
  gk: "#2C5FA8", // fondo distinto para el portero (o portero-jugador) en pista, para que se distinga a simple vista
  text: "#F5F5F5",
  dim: "#9A9A9A",
  line: "rgba(245,245,245,0.10)",
};

const POSITIONS = ["POR", "CIE", "ALA", "PIV"];
const POS_LABEL = { POR: "Portero", CIE: "Cierre", ALA: "Ala", PIV: "Pívot" };

const DRAFT_VERSION = 1;
const matchDraftKey = (teamId) => `draft:match:${teamId}`;
const trainingDraftKey = (teamId) => `draft:training:${teamId}`;

const defaultRoster = () =>
  Array.from({ length: 22 }, (_, i) => ({
    id: `p${i + 1}`,
    name: `Jugador ${i + 1}`,
    number: i + 1,
    position: i < 2 ? "POR" : POSITIONS[1 + (i % 3)],
    isGK: i < 2,
    photo: null,
  }));

const emptyStats = () => ({
  seconds: 0, goals: 0, assists: 0, fouls: 0, foulsReceived: 0, yellow: 0, red: 0,
  saves: 0, turnovers: 0, recoveries: 0, shotsOn: 0, shotsOff: 0, shotsPost: 0,
  // Acciones de portero (se anotan al portero en pista). Claves nuevas: los
  // partidos antiguos no las llevan y cuentan como 0.
  gkOneVsOne: 0, gkInterceptions: 0, gkDistOk: 0, gkDistBad: 0,
});
const STAT_KEYS = Object.keys(emptyStats());

// Todo se anota dentro de la parte en la que ocurrio: los totales del partido
// se calculan sumando las partes, nunca al reves. Asi el desglose por parte y
// el total no pueden acabar contando cosas distintas.
function sumHalves(statsByHalf, players) {
  const out = {};
  (players || []).forEach((p) => { out[p.id] = emptyStats(); });
  Object.values(statsByHalf || {}).forEach((halfMap) => {
    Object.entries(halfMap || {}).forEach(([id, s]) => {
      if (!out[id]) out[id] = emptyStats();
      STAT_KEYS.forEach((k) => { out[id][k] += s[k] || 0; });
    });
  });
  return out;
}

// Las partes a mostrar: siempre 1ª y 2ª (futbol sala), mas las prorrogas que
// existan si alguna vez se juegan.
function halvesPresent(statsByHalf, goalEvents) {
  const set = new Set([1, 2]);
  Object.keys(statsByHalf || {}).forEach((h) => set.add(Number(h)));
  (goalEvents || []).forEach((ev) => set.add(Number(ev.half) || 1));
  return [...set].filter((h) => h > 0).sort((a, b) => a - b);
}

const halfLabel = (h) => (h <= 2 ? `${h}ª parte` : `Prórroga ${h - 2}`);

// Las faltas acumuladas se cuentan por parte, pero según la FIFA las de la 2ª
// parte siguen sumando en la prórroga: la 6ª falta acumulada ya es de 10 m
// aunque se cometa en el tiempo extra. Cada falta se guarda en su propia parte
// (para el historial); aquí solo se suma lo que cuenta de cara a la 6ª.
function accumulatedFouls(byHalf, half) {
  const map = byHalf || {};
  if (half <= 2) return map[half] || 0;
  return Object.entries(map)
    .filter(([k]) => Number(k) >= 2 && Number(k) <= half)
    .reduce((s, [, v]) => s + (v || 0), 0);
}

// El fútbol sala solo tiene 2 partes reglamentarias. La prórroga (solo en
// partidos de eliminatoria, nunca en liga) son 2 partes fijas de 3 minutos
// cada una, independientes de la duración configurada para el partido.
const OT_HALF_MIN = 3;
const MAX_HALVES = 4; // 2 partes + 2 prórrogas; a partir de ahí, penaltis (fuera de la app)
const halfMinutesFor = (h, baseHalfLength) => (h <= 2 ? baseHalfLength : OT_HALF_MIN);
const halfShortLabel = (h) => (h <= 2 ? `${h}ª` : `P${h - 2}`);

// Como mucho un portero en el quinteto inicial -- nunca dos, aunque los dos
// primeros de la convocatoria (o de la plantilla) sean porteros. Se recorre
// en orden y se salta cualquier portero de más, dejando su hueco al
// siguiente jugador de campo disponible. Es el mismo criterio que ya aplica
// wouldDoubleGoalkeeper() durante el partido, pero aplicado también al
// quinteto de salida, que antes se montaba con un simple slice(0,5) sin
// mirar la posición.
function pickStartingFive(ids, roster) {
  const out = [];
  let usedGK = false;
  for (const id of ids || []) {
    if (out.length >= 5) break;
    const p = (roster || []).find((pp) => pp.id === id);
    const isGK = p && p.position === "POR";
    if (isGK && usedGK) continue;
    out.push(id);
    if (isGK) usedGK = true;
  }
  return out;
}

// Agrupa las rotaciones (cada entrada y salida de la pista) primero por
// jugador y dentro de cada jugador por parte — así es como se lee en el
// resumen y en las exportaciones: la ficha de un jugador, parte a parte.
function groupRotations(rotations) {
  const byPlayer = new Map();
  (rotations || []).forEach((r) => {
    if (!byPlayer.has(r.playerId)) {
      byPlayer.set(r.playerId, { playerId: r.playerId, name: r.playerName, number: r.playerNumber, halves: new Map(), total: 0 });
    }
    const entry = byPlayer.get(r.playerId);
    if (!entry.halves.has(r.half)) entry.halves.set(r.half, { list: [], total: 0 });
    const h = entry.halves.get(r.half);
    h.list.push(r);
    h.total += r.durationSeconds;
    entry.total += r.durationSeconds;
  });
  return [...byPlayer.values()].sort((a, b) => (Number(a.number) || 0) - (Number(b.number) || 0));
}

function fmtClock(t) { const m = Math.floor(t / 60), s = t % 60; return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`; }
function fmtMin(t) { const m = Math.floor(t / 60), s = t % 60; return `${m}'${String(s).padStart(2, "0")}"`; }
function clamp(v, min, max) { return Math.min(max, Math.max(min, v)); }

function Square({ size = 16, color = "currentColor" }) {
  return <div style={{ width: size * 0.62, height: size * 0.85, background: color, borderRadius: 2 }} />;
}

const STAT_DEFS = [
  { key: "goals", label: "Gol", icon: Target, color: T.red },
  { key: "assists", label: "Asistencia", icon: ArrowLeftRight, color: T.red },
  { key: "shotsOn", label: "Tiro a puerta", icon: Target, color: T.red },
  { key: "shotsOff", label: "Tiro fuera", icon: X, color: T.dim },
  { key: "shotsPost", label: "Tiro al palo", icon: Minus, color: T.amber },
  { key: "recoveries", label: "Recuperación", icon: Shield, color: T.red },
  { key: "turnovers", label: "Pérdida", icon: Footprints, color: T.dim },
  { key: "fouls", label: "Falta cometida", icon: AlertTriangle, color: T.negative },
  { key: "foulsReceived", label: "Falta recibida", icon: Shield, color: T.red },
  { key: "yellow", label: "Amarilla", icon: Square, color: T.amber },
  { key: "red", label: "Roja", icon: Square, color: T.negative },
];

// The bottom quick-action bar's "Acciones" button opens a picker of these.
// "Parada" es un caso especial: no se arma como las demás para tocar luego a
// un jugador — se anota directa al portero que esté en pista (ver
// armStatAction), así que no hace falta tocar nada más.
const QUICK_STAT_ACTIONS = [
  { key: "shotsOn", label: "Tiro a puerta", icon: Target, color: T.red },
  { key: "shotsOff", label: "Tiro fuera", icon: X, color: T.dim },
  { key: "shotsPost", label: "Tiro al palo", icon: Minus, color: T.amber },
  { key: "turnovers", label: "Pérdida", icon: Footprints, color: T.dim },
  { key: "recoveries", label: "Recuperación", icon: Shield, color: T.red },
  { key: "fouls", label: "Falta cometida", icon: AlertTriangle, color: T.negative },
  { key: "foulsReceived", label: "Falta recibida", icon: Shield, color: T.red },
];

// Acciones de portero: van siempre al portero que esté en pista (el de la
// plantilla o quien juegue de portero-jugador), sin elegir jugador.
const GK_ACTION_LABEL = { saves: "Parada", gkOneVsOne: "1x1 ganado", gkInterceptions: "Salida / corte", gkDistOk: "Saque bueno", gkDistBad: "Saque fallado" };
const GK_KEYS = new Set(Object.keys(GK_ACTION_LABEL));
const GK_ACTIONS = [
  { key: "saves", icon: Hand, color: T.red },
  { key: "gkOneVsOne", icon: Swords, color: T.red },
  { key: "gkInterceptions", icon: ShieldCheck, color: T.red },
  { key: "gkDistOk", icon: Send, color: T.red },
  { key: "gkDistBad", icon: Ban, color: T.negative },
].map((a) => ({ ...a, label: GK_ACTION_LABEL[a.key] }));

// Estas cuatro llevan minuto: cada vez que se anotan (desde Acciones, la
// tarjeta dedicada, o la ficha del jugador) queda registrado a qué marca del
// reloj pasó, para la sección "Faltas y tarjetas" del resumen e historial.
const DISCIPLINE_KEYS = new Set(["fouls", "foulsReceived", "yellow", "red"]);
const DISCIPLINE_LABEL = { fouls: "Falta cometida", foulsReceived: "Falta recibida", yellow: "Amarilla", red: "Roja" };
const DISCIPLINE_COLOR = { fouls: T.negative, foulsReceived: T.red, yellow: T.amber, red: T.negative };
const ZONED_LABEL = { turnovers: "Pérdida", recoveries: "Recuperación", shotsOn: "Tiro a puerta", shotsOff: "Tiro fuera", shotsPost: "Tiro al palo", fouls: "Falta cometida", foulsReceived: "Falta recibida" };
const ZONED_COLOR = { turnovers: T.dim, recoveries: T.red, shotsOn: T.red, shotsOff: T.dim, shotsPost: T.amber, fouls: T.negative, foulsReceived: T.red };

// The bottom bar's own dedicated "Tarjeta" button opens this separate, smaller picker.
const CARD_ACTIONS = [
  { key: "yellow", label: "Amarilla", icon: (p) => <Square {...p} />, color: T.amber },
  { key: "red", label: "Roja", icon: (p) => <Square {...p} />, color: T.negative },
];

// Every goal (a favor or en contra) must be tagged with exactly one of these — mandatory,
// no "skip" option — grouped and color-coded so the origin is readable at a glance.
const GOAL_PHASES = [
  { key: "ABP", label: "ABP", group: 1, color: "#8E5FD9" },
  { key: "Ataque Posicional", label: "Ataque Posicional", group: 2, color: "#E0A030" },
  { key: "Incorporación", label: "Incorporación", group: 2, color: "#E0A030" },
  { key: "Recuperación", label: "Recuperación", group: 3, color: "#2FBF87" },
  { key: "Transición", label: "Transición", group: 3, color: "#2FBF87" },
  { key: "5x4", label: "5x4", group: 4, color: "#3B82C4" },
  { key: "4x5", label: "4x5", group: 4, color: "#3B82C4" },
  { key: "4x3", label: "4x3", group: 5, color: "#E08A3C" },
  { key: "3x4", label: "3x4", group: 5, color: "#E08A3C" },
  { key: "6M (Penalti)", label: "6M (Penalti)", group: 6, color: T.red },
  { key: "10M (Doble penalti)", label: "10M (Doble penalti)", group: 6, color: T.negative },
  { key: "En propia", label: "En propia", group: 7, color: "#6b7280" },
];

// GOAL_PHASES agrupadas por su "group" -- la base del marcador de temporada
// al estilo del informe de Santoro: cada bloque de fases afines comparte una
// franja de color (la de su primera fase) en vez de que cada una lleve la suya,
// para que la cabecera de cada categoría se lea de un solo golpe de vista.
const GOAL_PHASE_GROUPS = (() => {
  const map = new Map();
  GOAL_PHASES.forEach((p) => {
    if (!map.has(p.group)) map.set(p.group, { id: p.group, color: p.color, phases: [] });
    map.get(p.group).phases.push(p);
  });
  return [...map.values()]
    .sort((a, b) => a.id - b.id)
    .map((g) => ({ ...g, label: g.phases.map((p) => p.label).join(" / ") }));
})();

// Pérdidas, recuperaciones, tiros y faltas llevan zona del campo — campo propio
// abajo, campo rival arriba, como se ve el campo de pie en la banda.
// Desde ahora se registran en 18 zonas (6 filas x 3 carriles, ~6,7 m de lado):
// PITCH_ZONES_FINE. Los partidos ya guardados llevan las 9 de antes (3x3,
// PITCH_ZONES) y siguen valiendo; el informe PDF las sigue dibujando en 9, y
// cada zona fina cae entera en una de esas 9 (ver zonas.js). Todas las
// definiciones viven en zonas.js, que es lo que prueban los tests.
const PITCH_ZONES = ZONES_COARSE;
const PITCH_ZONES_FINE = ZONES_FINE;
const PITCH_ZONE_LABEL = ZONE_LABELS;

// El informe dibuja el campo en 9 zonas: las zonas finas de los partidos nuevos
// se pasan a la zona gruesa que las contiene antes de pintarlo, sin tocar el
// partido guardado.
function withCoarseZones(match) {
  const fix = (ev) => (ev && ev.zone ? { ...ev, zone: toCoarseKey(ev.zone) } : ev);
  return {
    ...match,
    zonedEvents: (match.zonedEvents || []).map(fix),
    disciplineEvents: (match.disciplineEvents || []).map(fix),
    goalEvents: (match.goalEvents || []).map(fix),
  };
}

// Estas acciones llevan quién y en qué zona del campo, con el mismo
// asistente en tres pasos que ya usan los goles: acción → jugador → zona.
// Las faltas, además, siguen llevando el minuto exacto (bump las trata
// también como DISCIPLINE_KEYS), así que la zona se suma a lo que ya había.
const ZONED_KEYS = new Set(["turnovers", "recoveries", "shotsOn", "shotsOff", "shotsPost", "fouls", "foulsReceived"]);

// Some browsers rotate the <img> preview to respect a photo's EXIF orientation tag but
// ignore that same tag when the pixels are later drawn onto a <canvas> — which is exactly
// what made the saved crop not match what was seen while framing it. Normalizing every
// picked photo through createImageBitmap's orientation-aware decoder once, up front, means
// the crop editor and the final save always work from the same, already-corrected pixels.
async function fileToDataUrl(file) {
  try {
    if (window.createImageBitmap) {
      const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width; canvas.height = bitmap.height;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(bitmap, 0, 0);
      return canvas.toDataURL("image/jpeg", 0.92);
    }
  } catch (e) { /* fall through to the raw read below */ }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("read failed"));
    reader.onload = () => resolve(reader.result);
    reader.readAsDataURL(file);
  });
}

/* Excel export ------------------------------------------------------ */

// Excel rechaza los nombres de hoja con : \ / ? * [ ] y los de mas de 31
// caracteres. El nombre del rival entra tal cual en el nombre de la hoja, asi
// que un rival como "C.D. Pepe/Juan" tumbaba la exportacion entera.
function sanitizeSheetName(name) {
  return String(name || "").replace(/[:\\/?*[\]]/g, "-").replace(/\s+/g, " ").trim().slice(0, 31);
}

// Dos partidos el mismo dia (torneos, por ejemplo) generaban dos hojas con el
// mismo nombre y XLSX aborta al encontrar la repetida.
function uniqueSheetName(wb, desired, fallback) {
  const base = sanitizeSheetName(desired) || sanitizeSheetName(fallback) || "Hoja";
  if (!wb.SheetNames.includes(base)) return base;
  for (let i = 2; i < 100; i++) {
    const suffix = ` (${i})`;
    const candidate = base.slice(0, 31 - suffix.length) + suffix;
    if (!wb.SheetNames.includes(candidate)) return candidate;
  }
  return base.slice(0, 27) + Math.floor(Math.random() * 1000);
}

function addSheet(XLSX, wb, rows, desiredName, fallback) {
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), uniqueSheetName(wb, desiredName, fallback));
}

// Los nombres de archivo tampoco admiten \ / : * ? " < > |
function sanitizeFileName(name) {
  return String(name || "").replace(/[\\/:*?"<>|]/g, "-").replace(/\s+/g, "_").replace(/_+/g, "_").replace(/^[_.-]+|[_.-]+$/g, "").slice(0, 60);
}

const dateLabelOf = (iso) => new Date(iso).toLocaleDateString("es-ES").replace(/\//g, "-");

// Un jugador con solo una asistencia se quedaba fuera de todas las
// exportaciones, porque las asistencias faltaban en este filtro.
const hasActivity = (p) =>
  p.seconds > 0 || p.goals || p.assists || p.fouls || p.foulsReceived || p.yellow || p.red ||
  p.saves || p.recoveries || p.turnovers || p.shotsOn || p.shotsOff || p.shotsPost ||
  p.gkOneVsOne || p.gkInterceptions || p.gkDistOk || p.gkDistBad;

const playerRow = (p) => ({
  Dorsal: p.number, Jugador: p.name, Posición: p.position,
  Minutos: fmtMin(p.seconds), "Segundos jugados": p.seconds,
  Goles: p.goals || 0, Asistencias: p.assists || 0,
  "Tiros a puerta": p.shotsOn || 0, "Tiros fuera": p.shotsOff || 0, "Tiros al palo": p.shotsPost || 0,
  "Faltas cometidas": p.fouls || 0, "Faltas recibidas": p.foulsReceived || 0,
  Amarillas: p.yellow || 0, Rojas: p.red || 0, Paradas: p.saves || 0,
  "1x1 ganados": p.gkOneVsOne || 0, "Salidas / cortes": p.gkInterceptions || 0, "Saques buenos": p.gkDistOk || 0, "Saques fallados": p.gkDistBad || 0,
  Recuperaciones: p.recoveries || 0, Pérdidas: p.turnovers || 0,
});

const goalRowsOf = (match) => (match.goalEvents || []).map((ev) => ({
  Parte: ev.half,
  "Tiempo restante": fmtClock(ev.remaining !== undefined ? ev.remaining : ev.seconds),
  Tipo: ev.type === "for" ? "A favor" : "En contra",
  Autor: ev.authorName || (ev.ownGoal ? "Autogol del rival" : ""),
  Fase: ev.phase,
  "Jugadores en pista": (ev.onCourt || []).map((p) => `#${p.number} ${p.name}`).join(", "),
}));

// Una fila por partido con el recuento de goles por fase, a favor y en
// contra -- la base del marcador de temporada al estilo Santoro, con la
// diferencia de que aquí cada fila es un partido propio y no un equipo rival
// de liga, que es la unidad que tiene sentido cuando solo se seguimos a un
// equipo. Partidos sin ningún gol registrado con fase quedan todos a 0, no
// se descartan, para que el partido siga contando en el marcador.
function seasonGoalStatsRows(matches) {
  return [...matches]
    .sort((a, b) => new Date(a.date) - new Date(b.date))
    .map((m) => {
      const forCounts = {}, againstCounts = {};
      GOAL_PHASES.forEach((p) => { forCounts[p.key] = 0; againstCounts[p.key] = 0; });
      (m.goalEvents || []).forEach((ev) => {
        const bucket = ev.type === "for" ? forCounts : againstCounts;
        if (bucket[ev.phase] === undefined) bucket[ev.phase] = 0;
        bucket[ev.phase] += 1;
      });
      return { date: m.date, rivalName: m.rivalName, teamGoals: m.teamGoals, rivalScore: m.rivalScore, forCounts, againstCounts };
    });
}

const sumSeasonGoalCounts = (rows, side) => {
  const totals = {};
  GOAL_PHASES.forEach((p) => { totals[p.key] = 0; });
  rows.forEach((r) => GOAL_PHASES.forEach((p) => { totals[p.key] += r[side][p.key] || 0; }));
  return totals;
};

const disciplineRowsOf = (match) => (match.disciplineEvents || []).map((ev) => ({
  Parte: ev.half,
  "Tiempo restante": fmtClock(ev.remaining),
  Tipo: DISCIPLINE_LABEL[ev.type] || ev.type,
  Dorsal: ev.playerNumber, Jugador: ev.playerName,
  Zona: ev.zone ? PITCH_ZONE_LABEL[ev.zone] || ev.zone : "",
}));

const zonedRowsOf = (match) => (match.zonedEvents || []).map((ev) => ({
  Parte: ev.half,
  "Tiempo restante": fmtClock(ev.remaining),
  Tipo: ZONED_LABEL[ev.key] || ev.key,
  Dorsal: ev.playerNumber, Jugador: ev.playerName,
  Zona: PITCH_ZONE_LABEL[ev.zone] || ev.zone,
}));

// Marcador de una parte concreta, para poder leer de un vistazo en que mitad
// se decidio el partido.
function halfScore(match, half) {
  const evs = (match.goalEvents || []).filter((ev) => Number(ev.half) === Number(half));
  return { favor: evs.filter((e) => e.type === "for").length, contra: evs.filter((e) => e.type !== "for").length };
}

/* Un partido guardado lleva `halves`: el desglose de cada parte por separado.
   Los partidos guardados antes de existir ese desglose solo tienen el total,
   y entonces estas funciones simplemente no generan las hojas por parte. */
const halvesOf = (match) => (Array.isArray(match.halves) ? match.halves : []);

// Qué partes tiene realmente un partido guardado — 1ª y 2ª siempre, más las
// prórrogas que se hayan jugado, mirando cualquier rastro que hayan dejado
// (desglose por parte, goles, faltas o pérdidas/tiros).
function matchHalvesPresent(match) {
  const set = new Set([1, 2]);
  halvesOf(match).forEach((h) => set.add(Number(h.half)));
  (match.goalEvents || []).forEach((e) => set.add(Number(e.half) || 1));
  (match.disciplineEvents || []).forEach((e) => set.add(Number(e.half) || 1));
  (match.zonedEvents || []).forEach((e) => set.add(Number(e.half) || 1));
  return [...set].filter((h) => h > 0).sort((a, b) => a - b);
}

// Filas para la hoja de Excel de rotaciones: jugador por jugador, cada
// entrada/salida de la parte que le corresponde, y el acumulado de esa parte
// y el total al cierre de cada bloque. Los partidos guardados antes de que
// existiera este seguimiento no traen `rotations`, y entonces no hay filas.
function rotationRowsOf(match) {
  const grouped = groupRotations(match.rotations || []);
  const rows = [];
  grouped.forEach((g) => {
    [...g.halves.entries()].sort((a, b) => a[0] - b[0]).forEach(([half, h]) => {
      h.list.forEach((r, i) => {
        rows.push({
          Dorsal: g.number, Jugador: g.name, Parte: half, "Nº rotación": i + 1,
          Entra: fmtClock(r.startRemaining), Sale: fmtClock(r.endRemaining),
          Duración: fmtMin(r.durationSeconds), "Duración (seg)": r.durationSeconds,
        });
      });
      rows.push({
        Dorsal: g.number, Jugador: g.name, Parte: half, "Nº rotación": `Acumulado ${halfLabel(Number(half))}`,
        Entra: "", Sale: "", Duración: fmtMin(h.total), "Duración (seg)": h.total,
      });
    });
    rows.push({
      Dorsal: g.number, Jugador: g.name, Parte: "", "Nº rotación": "Acumulado total",
      Entra: "", Sale: "", Duración: fmtMin(g.total), "Duración (seg)": g.total,
    });
  });
  return rows;
}

/* ---------------------------------------------------------------------- */
/* ANÁLISIS PARA EL INFORME: quiénes coincidieron más tiempo en pista       */
/*                                                                          */
/* Cada rotación es un intervalo en "tiempo restante" (baja segundo a       */
/* segundo dentro de una parte, igual que el reloj grande) — se puede medir */
/* el solape de dos intervalos así igual que con tiempo transcurrido, sin   */
/* necesidad de conocer la duración de la parte para convertir nada.        */
/* ---------------------------------------------------------------------- */

// half -> playerId -> [{start, end}] (start >= end, en tiempo restante)
function buildRotationIndex(rotations) {
  const idx = new Map();
  (rotations || []).forEach((r) => {
    if (!idx.has(r.half)) idx.set(r.half, new Map());
    const halfMap = idx.get(r.half);
    if (!halfMap.has(r.playerId)) halfMap.set(r.playerId, []);
    halfMap.get(r.playerId).push({ start: r.startRemaining, end: r.endRemaining });
  });
  return idx;
}

// Cuánto tiempo coincidieron EN PISTA A LA VEZ todos los jugadores de
// `playerIds`, dentro de una parte concreta. Barrido por los puntos de corte
// de sus propias rachas: entre dos puntos de corte consecutivos, o están
// todos dentro de alguna racha suya, o no cuenta ese trozo.
function comboOverlapSecondsInHalf(halfMap, playerIds) {
  const lists = playerIds.map((id) => halfMap.get(id) || []);
  if (lists.some((l) => l.length === 0)) return 0;
  const cuts = new Set();
  lists.forEach((list) => list.forEach((iv) => { cuts.add(iv.start); cuts.add(iv.end); }));
  const sorted = [...cuts].sort((a, b) => b - a);
  let total = 0;
  for (let i = 0; i < sorted.length - 1; i++) {
    const hi = sorted[i], lo = sorted[i + 1];
    if (hi <= lo) continue;
    const cubierto = lists.every((list) => list.some((iv) => iv.start >= hi && iv.end <= lo));
    if (cubierto) total += hi - lo;
  }
  return total;
}

function comboMinutesTogether(idx, playerIds) {
  let total = 0;
  idx.forEach((halfMap) => { total += comboOverlapSecondsInHalf(halfMap, playerIds); });
  return total;
}

function kCombinations(arr, k) {
  const out = [];
  const pick = (start, combo) => {
    if (combo.length === k) { out.push(combo.slice()); return; }
    for (let i = start; i < arr.length; i++) { combo.push(arr[i]); pick(i + 1, combo); combo.pop(); }
  };
  pick(0, []);
  return out;
}

// Las combinaciones con más minutos juntos, de entre quienes de verdad
// pisaron la pista (limitar a esos evita miles de combinaciones vacías).
function topCombosTogether(rotations, size, limit) {
  const idx = buildRotationIndex(rotations);
  const playerIds = [...new Set((rotations || []).map((r) => r.playerId))];
  if (playerIds.length < size) return [];
  const results = kCombinations(playerIds, size)
    .map((combo) => ({ combo, seconds: comboMinutesTogether(idx, combo) }))
    .filter((r) => r.seconds > 0)
    .sort((a, b) => b.seconds - a.seconds)
    .slice(0, limit);
  return results;
}

// Busca la foto de un jugador guardado en el partido cruzando con la
// plantilla actual: por id si el partido ya lo guarda, si no por nombre y
// dorsal (partidos guardados antes de que se empezara a guardar el id).
function resolveRosterPlayer(row, rosterPlayers) {
  if (!rosterPlayers || !rosterPlayers.length) return null;
  if (row.id) { const byId = rosterPlayers.find((p) => p.id === row.id); if (byId) return byId; }
  return rosterPlayers.find((p) => p.name === row.name && String(p.number) === String(row.number)) || null;
}

// SheetJS solo se carga al pulsar exportar (no en el arranque de la app):
// es una libreria pesada que la mayoria de sesiones en el pabellon nunca usa.
async function exportClubDataToExcel(matches, trainings, teamName) {
  if (!matches.length && !trainings.length) return;
  const XLSX = await import("xlsx");
  const wb = XLSX.utils.book_new();

  if (matches.length) {
    const summaryRows = matches.map((m) => {
      const h1 = halfScore(m, 1), h2 = halfScore(m, 2);
      const otHalves = matchHalvesPresent(m).filter((h) => h > 2);
      return {
        Fecha: new Date(m.date).toLocaleDateString("es-ES"),
        Hora: m.startTime || "",
        Pabellón: m.venue || "",
        Rival: m.rivalName,
        [teamName || "Equipo"]: m.teamGoals,
        "Goles rival": m.rivalScore,
        "1ª parte": `${h1.favor}-${h1.contra}`,
        "2ª parte": `${h2.favor}-${h2.contra}`,
        ...(otHalves.length ? { "Prórroga": otHalves.map((h) => { const sc = halfScore(m, h); return `${sc.favor}-${sc.contra}`; }).join(" / ") } : {}),
        "Duración parte (min)": m.halfLength,
      };
    });
    addSheet(XLSX, wb, summaryRows, "Resumen partidos");

    matches.forEach((m, idx) => {
      const dateLabel = dateLabelOf(m.date);
      const rows = m.players.filter(hasActivity).map(playerRow);
      addSheet(XLSX, wb, rows, `P ${dateLabel}${m.rivalName ? " vs " + m.rivalName : ""}`, `Partido ${idx + 1}`);

      // Una sola hoja por partido con las partes apiladas: separarlas en varias
      // hojas dispararia el numero de pestañas de una temporada entera.
      const byHalfRows = [];
      halvesOf(m).forEach((h) => {
        h.players.filter(hasActivity).forEach((p) => byHalfRows.push({ Parte: h.half, ...playerRow(p) }));
      });
      if (byHalfRows.length) addSheet(XLSX, wb, byHalfRows, `Partes ${dateLabel}`, `Partes ${idx + 1}`);

      const goalRows = goalRowsOf(m);
      if (goalRows.length) addSheet(XLSX, wb, goalRows, `G ${dateLabel}`, `Goles ${idx + 1}`);

      const discRows = disciplineRowsOf(m);
      if (discRows.length) addSheet(XLSX, wb, discRows, `F ${dateLabel}`, `Faltas ${idx + 1}`);

      const zoneRows = zonedRowsOf(m);
      if (zoneRows.length) addSheet(XLSX, wb, zoneRows, `Z ${dateLabel}`, `Zonas ${idx + 1}`);

      const rotRows = rotationRowsOf(m);
      if (rotRows.length) addSheet(XLSX, wb, rotRows, `R ${dateLabel}`, `Rotaciones ${idx + 1}`);
    });
  }

  if (trainings.length) {
    const trainingSummaryRows = trainings.map((t) => ({
      Fecha: new Date(t.date).toLocaleDateString("es-ES"),
      "Duración sesión": fmtMin(t.durationSeconds),
      "Jugadores con actividad": t.players.filter((p) => p.seconds > 0).length,
    }));
    addSheet(XLSX, wb, trainingSummaryRows, "Resumen entrenos");

    trainings.forEach((t, idx) => {
      const rows = t.players
        .filter((p) => p.seconds > 0)
        .map((p) => ({
          Dorsal: p.number, Jugador: p.name, Posición: p.position,
          "Tiempo activo": fmtMin(p.seconds), "Segundos activo": p.seconds,
        }));
      addSheet(XLSX, wb, rows, `E ${dateLabelOf(t.date)}`, `Entreno ${idx + 1}`);
    });
  }

  XLSX.writeFile(wb, `${sanitizeFileName(teamName) || "equipo"}_estadisticas_${new Date().toISOString().slice(0, 10)}.xlsx`);
}

/* Informe global de temporada: UN Excel con una hoja de resumen, una de totales por
   jugador y UNA HOJA POR PARTIDO con todo su contenido apilado en secciones
   (cabecera, jugadores, partes, goles, faltas, acciones por zona, rotaciones y
   cronologia de eventos). Pensado para pasarlo tal cual a otra herramienta. */
const GLOBAL_NUM_COLS = ["Segundos jugados", "Goles", "Asistencias", "Tiros a puerta", "Tiros fuera", "Tiros al palo", "Faltas cometidas", "Faltas recibidas", "Amarillas", "Rojas", "Paradas", "1x1 ganados", "Salidas / cortes", "Saques buenos", "Saques fallados", "Recuperaciones", "Pérdidas"];

function sectionRows(title, rows) {
  if (!rows.length) return [];
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  return [[title], cols, ...rows.map((r) => cols.map((c) => (r[c] === undefined ? "" : r[c]))), []];
}

async function exportGlobalReportToExcel(matches, teamName) {
  if (!matches.length) return;
  const XLSX = await import("xlsx");
  const wb = XLSX.utils.book_new();
  const sorted = [...matches].sort((a, b) => new Date(a.date) - new Date(b.date));
  const sheet = (aoa, name, fallback) => XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), uniqueSheetName(wb, name, fallback));

  const summary = sorted.map((m, i) => {
    const h1 = halfScore(m, 1), h2 = halfScore(m, 2);
    return {
      "Nº": i + 1, Fecha: new Date(m.date).toLocaleDateString("es-ES"), Hora: m.startTime || "", Pabellón: m.venue || "",
      Rival: m.rivalName || "", [teamName || "Equipo"]: m.teamGoals, "Goles rival": m.rivalScore,
      Resultado: m.teamGoals > m.rivalScore ? "Victoria" : m.teamGoals < m.rivalScore ? "Derrota" : "Empate",
      "1ª parte": `${h1.favor}-${h1.contra}`, "2ª parte": `${h2.favor}-${h2.contra}`, "Duración parte (min)": m.halfLength,
    };
  });
  sheet(sectionRows("RESUMEN DE TEMPORADA", summary).slice(0, -1), "Resumen temporada", "Resumen");

  const totals = new Map();
  sorted.forEach((m) => (m.players || []).filter(hasActivity).forEach((p) => {
    const key = p.id || p.name;
    const row = playerRow(p);
    const t = totals.get(key) || { Dorsal: row.Dorsal, Jugador: row.Jugador, Posición: row.Posición, Partidos: 0, ...Object.fromEntries(GLOBAL_NUM_COLS.map((c) => [c, 0])) };
    t.Partidos += 1;
    GLOBAL_NUM_COLS.forEach((c) => { t[c] += Number(row[c]) || 0; });
    totals.set(key, t);
  }));
  const playerTotals = [...totals.values()].map((t) => ({ ...t, Minutos: fmtMin(t["Segundos jugados"]) })).sort((a, b) => b["Segundos jugados"] - a["Segundos jugados"]);
  sheet(sectionRows("TOTALES DE TEMPORADA POR JUGADOR", playerTotals).slice(0, -1), "Jugadores temporada", "Jugadores");

  sorted.forEach((m, idx) => {
    const h1 = halfScore(m, 1), h2 = halfScore(m, 2);
    const aoa = [
      ["PARTIDO"],
      ["Fecha", new Date(m.date).toLocaleDateString("es-ES")], ["Hora", m.startTime || ""], ["Pabellón", m.venue || ""],
      ["Equipo", teamName || ""], ["Rival", m.rivalName || ""],
      ["Goles equipo", m.teamGoals], ["Goles rival", m.rivalScore], ["1ª parte", `${h1.favor}-${h1.contra}`], ["2ª parte", `${h2.favor}-${h2.contra}`],
      ["Duración parte (min)", m.halfLength], [],
      ...sectionRows("RESUMEN POR PARTES Y TOTAL", resumenPartesRows(m)),
      ...sectionRows("JUGADORES (TOTAL PARTIDO)", (m.players || []).filter(hasActivity).map(playerRow)),
      ...sectionRows("JUGADORES POR PARTE", halvesOf(m).flatMap((h) => (h.players || []).filter(hasActivity).map((p) => ({ Parte: h.half, ...playerRow(p) })))),
      ...sectionRows("GOLES", goalRowsOf(m)),
      ...sectionRows("FALTAS Y TARJETAS", disciplineRowsOf(m)),
      ...sectionRows("ACCIONES POR ZONA", zonedRowsOf(m)),
      ...sectionRows("ROTACIONES", rotationRowsOf(m)),
      ...sectionRows("CRONOLOGIA DE EVENTOS", matchEventsRows(m, CSV_LABELS).map((r) => ({
        Parte: halfLabel(r.half), Reloj: typeof r.remaining === "number" ? fmtClock(r.remaining) : "", "Segundo partido": r.t ?? "",
        Tipo: r.tipo, Equipo: r.equipo, Dorsal: r.dorsal, Jugador: r.jugador, Zona: r.zona, Fase: r.fase, Detalle: r.detalle, "Duración (s)": r.duracion,
      }))),
    ];
    sheet(aoa, `${idx + 1} ${dateLabelOf(m.date)}${m.rivalName ? " " + m.rivalName : ""}`, `Partido ${idx + 1}`);
  });

  XLSX.writeFile(wb, `${sanitizeFileName(teamName) || "equipo"}_informe_global_${new Date().toISOString().slice(0, 10)}.xlsx`);
}

async function exportSingleMatchToExcel(match, teamName) {
  const XLSX = await import("xlsx");
  const wb = XLSX.utils.book_new();
  const h1 = halfScore(match, 1), h2 = halfScore(match, 2);
  const otHalves = matchHalvesPresent(match).filter((h) => h > 2);
  const summary = [{
    Fecha: new Date(match.date).toLocaleDateString("es-ES"),
    Hora: match.startTime || "",
    Pabellón: match.venue || "",
    Rival: match.rivalName,
    [teamName || "Equipo"]: match.teamGoals,
    "Goles rival": match.rivalScore,
    "1ª parte": `${h1.favor}-${h1.contra}`,
    "2ª parte": `${h2.favor}-${h2.contra}`,
    ...(otHalves.length ? { "Prórroga": otHalves.map((h) => { const sc = halfScore(match, h); return `${sc.favor}-${sc.contra}`; }).join(" / ") } : {}),
    "Duración parte (min)": match.halfLength,
  }];
  addSheet(XLSX, wb, summary, "Resumen");

  const porPartes = resumenPartesRows(match);
  if (porPartes.length) addSheet(XLSX, wb, porPartes, "Por partes y total");

  addSheet(XLSX, wb, match.players.filter(hasActivity).map(playerRow), "Total partido");

  // Una hoja por parte, que es como se analiza despues: que paso en la primera
  // y que paso en la segunda.
  halvesOf(match).forEach((h) => {
    const rows = h.players.filter(hasActivity).map(playerRow);
    if (rows.length) addSheet(XLSX, wb, rows, halfLabel(h.half), `Parte ${h.half}`);
  });

  const goalRows = goalRowsOf(match);
  if (goalRows.length) addSheet(XLSX, wb, goalRows, "Goles");

  const discRows = disciplineRowsOf(match);
  if (discRows.length) addSheet(XLSX, wb, discRows, "Faltas y tarjetas");

  const zoneRows = zonedRowsOf(match);
  if (zoneRows.length) addSheet(XLSX, wb, zoneRows, "Zonas");

  const rotRows = rotationRowsOf(match);
  if (rotRows.length) addSheet(XLSX, wb, rotRows, "Rotaciones");

  if ((match.convocados || []).length) {
    addSheet(XLSX, wb, match.convocados.map((p) => ({ Dorsal: p.number, Jugador: p.name })), "Convocatoria");
  }

  const dateLabel = dateLabelOf(match.date);
  const rivalLabel = sanitizeFileName(match.rivalName) || "rival";
  XLSX.writeFile(wb, `${sanitizeFileName(teamName) || "equipo"}_${dateLabel}_vs_${rivalLabel}.xlsx`);
}

/* ---- Excel del marcador de goles por fase, al estilo del informe de
   Santoro: tabla coloreada por categoría con GOLES A FAVOR y EN CONTRA en
   bloques espejados, fila de TOTALES y una fila por partido. Usa
   "xlsx-js-style" (no el "xlsx" de arriba) porque la edición community de
   SheetJS descarta los colores de celda al escribir el archivo. ---- */
const hexToRgb = (hex) => {
  const h = hex.replace("#", "");
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
};
// Aclara un color mezclándolo hacia blanco, para las sub-columnas de cada
// categoría: mismo tono que la cabecera de su grupo, pero legible con texto oscuro.
const tintHex = (hex, amount) => {
  const [r, g, b] = hexToRgb(hex);
  const mix = (c) => Math.round(c + (255 - c) * amount).toString(16).padStart(2, "0");
  return `${mix(r)}${mix(g)}${mix(b)}`.toUpperCase();
};
const rgbNoHash = (hex) => hex.replace("#", "").toUpperCase();
const XLSX_THIN_BORDER = { top: { style: "thin", color: { rgb: "D9D9D9" } }, bottom: { style: "thin", color: { rgb: "D9D9D9" } }, left: { style: "thin", color: { rgb: "D9D9D9" } }, right: { style: "thin", color: { rgb: "D9D9D9" } } };
const xlsxFill = (hex) => ({ patternType: "solid", fgColor: { rgb: rgbNoHash(hex) } });
const xlsxCenter = { horizontal: "center", vertical: "center", wrapText: true };

function buildSeasonGoalStatsSheet(XLSXStyle, rows, teamName) {
  const groups = GOAL_PHASE_GROUPS;
  const blocks = [
    { key: "forCounts", label: "GOLES A FAVOR" },
    { key: "againstCounts", label: "GOLES EN CONTRA" },
  ];
  const FIXED = ["Fecha", "Rival", "Resultado"];
  const phasesPerBlock = groups.reduce((n, g) => n + g.phases.length, 0);
  const totalCols = FIXED.length + blocks.length * (phasesPerBlock + 1); // +1 = columna "Total" de cada bloque
  const dataStartRow = 3; // filas 0-2 son las tres cabeceras
  const totalRows = dataStartRow + 1 + rows.length; // +1 = fila TOTALES

  const aoa = Array.from({ length: totalRows }, () => Array(totalCols).fill(""));
  const merges = [];
  const styles = {};
  const setStyle = (r, c, s) => { styles[`${r}-${c}`] = s; };

  FIXED.forEach((label, i) => {
    aoa[0][i] = label;
    merges.push({ s: { r: 0, c: i }, e: { r: 2, c: i } });
    setStyle(0, i, { font: { bold: true, color: { rgb: "FFFFFF" } }, fill: xlsxFill("#15181c"), alignment: xlsxCenter, border: XLSX_THIN_BORDER });
  });

  let col = FIXED.length;
  const colMeta = [];
  blocks.forEach((block) => {
    const blockStart = col;
    groups.forEach((g) => {
      const groupStart = col;
      g.phases.forEach((p) => {
        aoa[2][col] = p.label;
        setStyle(2, col, { font: { bold: true, sz: 9 }, fill: xlsxFill(`#${tintHex(g.color, 0.72)}`), alignment: xlsxCenter, border: XLSX_THIN_BORDER });
        colMeta[col] = { block: block.key, phaseKey: p.key };
        col++;
      });
      aoa[1][groupStart] = g.label;
      setStyle(1, groupStart, { font: { bold: true, color: { rgb: "FFFFFF" } }, fill: xlsxFill(g.color), alignment: xlsxCenter, border: XLSX_THIN_BORDER });
      if (col - 1 > groupStart) merges.push({ s: { r: 1, c: groupStart }, e: { r: 1, c: col - 1 } });
    });
    aoa[0][blockStart] = block.label;
    setStyle(0, blockStart, { font: { bold: true, color: { rgb: "FFFFFF" } }, fill: xlsxFill("#3a3a3a"), alignment: xlsxCenter, border: XLSX_THIN_BORDER });
    merges.push({ s: { r: 0, c: blockStart }, e: { r: 0, c: col - 1 } });

    aoa[0][col] = "Total";
    merges.push({ s: { r: 0, c: col }, e: { r: 2, c: col } });
    setStyle(0, col, { font: { bold: true, color: { rgb: "FFFFFF" } }, fill: xlsxFill("#3a3a3a"), alignment: xlsxCenter, border: XLSX_THIN_BORDER });
    colMeta[col] = { block: block.key, isTotal: true };
    col++;
  });

  aoa[dataStartRow][0] = "TOTALES";
  merges.push({ s: { r: dataStartRow, c: 0 }, e: { r: dataStartRow, c: 2 } });
  setStyle(dataStartRow, 0, { font: { bold: true }, fill: xlsxFill("#FDE9A8"), border: XLSX_THIN_BORDER });

  const totalsByBlock = { forCounts: sumSeasonGoalCounts(rows, "forCounts"), againstCounts: sumSeasonGoalCounts(rows, "againstCounts") };
  for (let c = FIXED.length; c < totalCols; c++) {
    const meta = colMeta[c];
    const value = meta.isTotal
      ? Object.values(totalsByBlock[meta.block]).reduce((a, b) => a + b, 0)
      : (totalsByBlock[meta.block][meta.phaseKey] || 0);
    aoa[dataStartRow][c] = value;
    setStyle(dataStartRow, c, { font: { bold: true }, fill: xlsxFill("#FDE9A8"), alignment: xlsxCenter, border: XLSX_THIN_BORDER });
  }

  rows.forEach((row, i) => {
    const r = dataStartRow + 1 + i;
    aoa[r][0] = new Date(row.date).toLocaleDateString("es-ES");
    aoa[r][1] = row.rivalName || "";
    aoa[r][2] = `${row.teamGoals ?? ""}-${row.rivalScore ?? ""}`;
    setStyle(r, 0, { border: XLSX_THIN_BORDER });
    setStyle(r, 1, { border: XLSX_THIN_BORDER });
    setStyle(r, 2, { alignment: xlsxCenter, border: XLSX_THIN_BORDER });
    for (let c = FIXED.length; c < totalCols; c++) {
      const meta = colMeta[c];
      const value = meta.isTotal
        ? Object.values(row[meta.block]).reduce((a, b) => a + b, 0)
        : (row[meta.block][meta.phaseKey] || 0);
      aoa[r][c] = value;
      setStyle(r, c, { alignment: xlsxCenter, border: XLSX_THIN_BORDER, font: meta.isTotal ? { bold: true } : undefined });
    }
  });

  const ws = XLSXStyle.utils.aoa_to_sheet(aoa);
  ws["!merges"] = merges;
  Object.entries(styles).forEach(([key, s]) => {
    const [r, c] = key.split("-").map(Number);
    const addr = XLSXStyle.utils.encode_cell({ r, c });
    if (ws[addr]) ws[addr].s = s;
  });
  ws["!cols"] = Array.from({ length: totalCols }, (_, c) => ({ wch: c < FIXED.length ? 14 : 9 }));
  ws["!rows"] = [{ hpt: 20 }, { hpt: 20 }, { hpt: 26 }];
  return ws;
}

async function exportSeasonGoalStatsToExcel(matches, teamName) {
  const rows = seasonGoalStatsRows(matches);
  if (!rows.length) return;
  // "xlsx-js-style" (no el "xlsx" de arriba) porque la edicion community de
  // SheetJS descarta los colores de celda al escribir el archivo -- las dos
  // son pesadas, asi que las dos se cargan solo al pulsar exportar.
  const XLSXStyle = await import("xlsx-js-style");
  const wb = XLSXStyle.utils.book_new();
  XLSXStyle.utils.book_append_sheet(wb, buildSeasonGoalStatsSheet(XLSXStyle, rows, teamName), "Fases de gol");
  XLSXStyle.writeFile(wb, `${sanitizeFileName(teamName) || "equipo"}_fases_de_gol_${new Date().toISOString().slice(0, 10)}.xlsx`);
}

const POS_GROUP_COLOR = { POR: "#E0A030", CIE: "#2E9BD6", ALA: "#16B889", PIV: "#E2574C" };
const POS_GROUP_ICON = { POR: "🧤", CIE: "🛡", ALA: "🪽", PIV: "🎯" };

// Monta el HTML del informe (mismo diseño de siempre: cabecera, minutos,
// goles, cronología, faltas, tiros, presencia en pista, fichas). Es una
// función pura -- no toca el DOM -- para que openMatchReportTab, más abajo,
// pueda escribirla directamente en una pestaña nueva.
//
// `rosterPlayers` es la plantilla ACTUAL (con fotos) — se cruza con los datos
// guardados del partido para poder ilustrarlo, ya que las fotos no se
// guardan dentro del propio partido. `teamCrest` es el escudo del equipo.
// Las fotos y escudos se guardan como data URL y el informe los mete dentro de
// un atributo src="...". Una copia de seguridad ajena podia traer en ese campo
// algo como `x" onerror="...` y ejecutar codigo al abrir el informe, asi que solo
// pasa lo que de verdad es una imagen en base64 (lo unico que genera la app).
const SAFE_IMG_SRC = /^data:image\/(?:png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+$/;
function safeImgSrc(v) {
  return typeof v === "string" && SAFE_IMG_SRC.test(v) ? v : "";
}

function buildMatchReportHtml(rawMatch, teamName, rosterPlayers, teamCrest) {
  const match = withCoarseZones(rawMatch);
  const dateStr = new Date(match.date).toLocaleDateString("es-ES", { day: "2-digit", month: "long", year: "numeric" });
  const presentHalves = matchHalvesPresent(match);

  // Los nombres los escribe el usuario: un "<" en el nombre de un jugador o de
  // un rival rompia el informe entero al inyectarse crudo en el HTML.
  const esc = (v) => String(v === undefined || v === null ? "" : v)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

  // Paleta y tarjeta compartidas por todo el informe, para que se note como
  // un mismo sistema visual y no como secciones sueltas.
  const PAL = {
    favor: "#1FA971", favorBg: "#EAFBF3", favorBorder: "#c8f0dd",
    contra: "#D93B4A", contraBg: "#FDEEF0", contraBorder: "#f6d0d5",
    blue: "#2E9BD6", blueBg: "#EAF4FC",
    orange: "#E0A030", orangeBg: "#FBF1E1",
    amber: "#E3B23C",
  };
  const CARD = "border:1px solid #e6e8eb; border-radius:12px; padding:12px; background:#fff; box-shadow:0 1px 3px rgba(15,23,32,0.05);";

  const avatarImg = (row, size = 32) => {
    const rp = resolveRosterPlayer(row, rosterPlayers);
    const photo = safeImgSrc(rp && rp.photo);
    if (photo) return `<img src="${photo}" style="width:${size}px;height:${size}px;border-radius:50%;object-fit:cover;border:1px solid #ddd;flex-shrink:0;" />`;
    return `<div style="width:${size}px;height:${size}px;border-radius:50%;background:#eee;display:flex;align-items:center;justify-content:center;font-size:${Math.round(size * 0.36)}px;font-weight:700;color:#888;border:1px solid #ddd;flex-shrink:0;">${esc(row.number)}</div>`;
  };

  // Donut de tarta rasterizado con <canvas> y embebido como <img> -- NO como
  // SVG (ni <circle> con stroke-dasharray, ni <path> con arcos): html2canvas
  // se ve bien en pantalla con cualquiera de las dos, pero al capturar la
  // página completa para el PDF, con muchos <path>/<circle> superpuestos en
  // el mismo radio, descarta en silencio alguno de los trazos -- el donut
  // salía como un anillo a medias o un hilo casi invisible. Un <img> ya
  // rasterizado no depende de que html2canvas interprete SVG: solo compone
  // los píxeles que ya existen.
  const donutImg = (segments, size = 120) => {
    const total = segments.reduce((s, x) => s + (x.value || 0), 0);
    const active = segments.filter((x) => (x.value || 0) > 0);
    if (!total || !active.length) return "";
    const dpr = 3; // se dibuja a 3x y se reduce por CSS, para que no se vea pixelado
    const canvas = document.createElement("canvas");
    canvas.width = size * dpr;
    canvas.height = size * dpr;
    const ctx = canvas.getContext("2d");
    const cx = (size * dpr) / 2, cy = (size * dpr) / 2;
    const R = (42 / 110) * size * dpr, sw = (15 / 110) * size * dpr;
    ctx.lineWidth = sw;
    let angle = -Math.PI / 2; // 12 en punto, igual que el diseño anterior
    active.forEach((s) => {
      const sweep = (s.value / total) * 2 * Math.PI;
      ctx.beginPath();
      ctx.strokeStyle = s.color;
      ctx.arc(cx, cy, R, angle, angle + sweep);
      ctx.stroke();
      angle += sweep;
    });
    return `<img src="${canvas.toDataURL("image/png")}" style="width:${size}px; height:${size}px; display:block; margin:0 auto;" />`;
  };

  const sectionTitle = (icon, text) => `
    <div data-pdf-block="true" style="display:flex; align-items:center; gap:7px; font-size:13.5px; font-weight:800; color:#C0202E; text-transform:uppercase; letter-spacing:0.5px; margin:26px 0 10px; padding-bottom:7px; border-bottom:2px solid #f0f1f3;">
      <span style="font-size:15px;">${icon}</span><span>${esc(text)}</span>
    </div>`;

  // Convocados de este partido si se guardaron — si no (partidos de antes de
  // que existiera la convocatoria), se enseña a toda la plantilla guardada.
  const convocadoKeys = (match.convocados || []).length
    ? new Set(match.convocados.map((c) => c.id || `${c.name}|${c.number}`))
    : null;
  const squadRows = convocadoKeys
    ? match.players.filter((p) => convocadoKeys.has(p.id) || convocadoKeys.has(`${p.name}|${p.number}`))
    : match.players;

  const rotGroups = groupRotations(match.rotations || []);
  const rotByKey = new Map();
  rotGroups.forEach((g) => { rotByKey.set(g.playerId, g); rotByKey.set(`${g.name}|${g.number}`, g); });
  const rotFor = (row) => rotByKey.get(row.id) || rotByKey.get(`${row.name}|${row.number}`) || null;

  /* ---- Minutos y rotaciones, agrupado por posición ---- */
  const minutesRow = (row) => {
    const g = rotFor(row);
    const halvesHtml = presentHalves.map((half) => {
      const h = g && g.halves.get(half);
      if (!h) return `<div style="min-width:70px; color:#d0d3d7; font-size:11px;">—</div>`;
      const chips = h.list.map((r) => `${fmtClock(r.startRemaining)}→${fmtClock(r.endRemaining)} <b style="color:#333;">${fmtMin(r.durationSeconds)}</b>`).join(" · ");
      return `<div style="min-width:110px;">
          <div style="font-size:7.5px; color:#9aa0a6; text-transform:uppercase; font-weight:700; margin-bottom:2px;">${esc(halfLabel(half))}</div>
          <div style="display:inline-block; background:#15181c; color:#fff; font-size:11px; font-weight:800; border-radius:6px; padding:3px 9px; margin-bottom:3px;">${fmtMin(h.total)}</div>
          <div style="line-height:1.5; font-size:8px; color:#8a9099;">${chips}</div>
        </div>`;
    }).join("");
    return `<div data-pdf-block="true" style="display:flex; align-items:center; gap:12px; padding:9px 12px; border-bottom:1px solid #f0f1f3; break-inside:avoid;">
        ${avatarImg(row, 34)}
        <div style="min-width:100px;">
          <div style="font-size:12px; font-weight:700;">${esc(row.name)}</div>
          <div style="font-size:9px; color:#9aa0a6;">#${esc(row.number)}</div>
        </div>
        <div style="display:flex; gap:16px; flex:1; flex-wrap:wrap;">${halvesHtml}</div>
        <div style="font-size:14px; font-weight:800; min-width:50px; text-align:right;">${fmtMin(row.seconds)}</div>
      </div>`;
  };

  const byPosition = (rowRenderer) => POSITIONS.map((pos) => {
    const rows = squadRows.filter((p) => (p.position || "ALA") === pos);
    if (!rows.length) return "";
    return `<div data-pdf-block="true" style="margin-bottom:14px; border-radius:12px; overflow:hidden; border:1px solid #e6e8eb; box-shadow:0 1px 3px rgba(15,23,32,0.05); break-inside:avoid;">
        <div style="background:${POS_GROUP_COLOR[pos]}; color:#fff; font-size:11.5px; font-weight:800; letter-spacing:1px; text-transform:uppercase; padding:9px 14px;">${POS_GROUP_ICON[pos]} ${esc(POS_LABEL[pos])}S</div>
        <div style="background:#fff;">${rows.map(rowRenderer).join("")}</div>
      </div>`;
  }).join("");

  const byPositionGrid = (rowRenderer) => POSITIONS.map((pos) => {
    const rows = squadRows.filter((p) => (p.position || "ALA") === pos);
    if (!rows.length) return "";
    return `<div data-pdf-block="true" style="margin-bottom:16px;">
        <div style="background:${POS_GROUP_COLOR[pos]}; color:#fff; font-size:11.5px; font-weight:800; letter-spacing:1px; text-transform:uppercase; padding:9px 14px; border-radius:10px; margin-bottom:10px;">${POS_GROUP_ICON[pos]} ${esc(POS_LABEL[pos])}S</div>
        <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px;">${rows.map(rowRenderer).join("")}</div>
      </div>`;
  }).join("");

  const minutesHtml = byPosition(minutesRow);

  /* ---- Ranking de minutos en pista, sin porteros -- muy visual, para ver
     de un vistazo quién cargó más partido. ---- */
  const minutesRanking = squadRows.filter((p) => !p.isGK && (p.seconds || 0) > 0).sort((a, b) => (b.seconds || 0) - (a.seconds || 0)).slice(0, 5);
  const maxRankSeconds = Math.max(1, ...minutesRanking.map((p) => p.seconds || 0));
  const rankMedal = (i) => (i === 0 ? "🥇" : i === 1 ? "🥈" : i === 2 ? "🥉" : `${i + 1}`);
  const minutesRankingHtml = !minutesRanking.length ? "" : `${sectionTitle("🏅", "Top 5 · Minutos en pista")}
    <div data-pdf-block="true" style="${CARD}">
      ${minutesRanking.map((p, i) => `
        <div style="display:flex; align-items:center; gap:10px; padding:7px 0; ${i < minutesRanking.length - 1 ? "border-bottom:1px solid #f2f3f5;" : ""}">
          <span style="width:24px; text-align:center; font-size:${i < 3 ? 16 : 12}px; font-weight:800; color:#9aa0a6;">${rankMedal(i)}</span>
          ${avatarImg(p, 32)}
          <span style="width:110px; font-size:12px; font-weight:700; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${esc(p.name)}</span>
          <div style="flex:1; background:#f0f1f3; border-radius:7px; height:16px; overflow:hidden;"><div style="width:${((p.seconds || 0) / maxRankSeconds) * 100}%; height:100%; background:linear-gradient(90deg,#E63946,#7A1620);"></div></div>
          <span style="width:52px; text-align:right; font-size:13px; font-weight:800;">${fmtMin(p.seconds)}</span>
        </div>`).join("")}
    </div>`;

  /* ---- Goles del partido, separados por parte, con quinteto en pista ---- */
  const goalCard = (ev) => {
    const phaseDef = GOAL_PHASES.find((p) => p.key === ev.phase);
    const phaseColor = phaseDef ? phaseDef.color : "#888";
    const onCourt = ev.onCourt || [];
    const isFor = ev.type === "for";
    return `<div data-pdf-block="true" style="border:1px solid ${isFor ? PAL.favorBorder : PAL.contraBorder}; background:${isFor ? PAL.favorBg : PAL.contraBg}; border-radius:10px; padding:10px 12px; margin-bottom:8px; break-inside:avoid;">
        <div style="display:flex; align-items:center; gap:7px; margin-bottom:8px;">
          <span style="background:#15181c; color:#fff; font-size:11px; font-weight:800; border-radius:6px; padding:3px 8px;">${fmtClock(ev.remaining !== undefined ? ev.remaining : ev.seconds)}</span>
          ${phaseDef ? `<span style="background:${phaseColor}; color:#fff; font-size:8px; font-weight:800; border-radius:5px; padding:3px 7px; text-transform:uppercase; letter-spacing:0.3px;">${esc(phaseDef.label)}</span>` : ""}
        </div>
        <div style="display:flex; gap:8px; align-items:flex-start; flex-wrap:wrap;">
          ${onCourt.map((p) => {
            const isScorer = isFor && (p.id === ev.authorId || p.name === ev.authorName);
            const isAssist = isFor && ev.assistName && p.name === ev.assistName;
            const rosterRow = squadRows.find((sr) => sr.id === p.id || `${sr.name}|${sr.number}` === `${p.name}|${p.number}`);
            const badge = isScorer ? `<span style="position:absolute; bottom:-2px; right:-2px; background:${PAL.favor}; color:#fff; border-radius:50%; width:14px; height:14px; font-size:8px; display:flex; align-items:center; justify-content:center; border:1.5px solid #fff;">⚽</span>`
              : isAssist ? `<span style="position:absolute; bottom:-2px; right:-2px; background:${PAL.blue}; color:#fff; border-radius:50%; width:13px; height:13px; font-size:7px; font-weight:800; display:flex; align-items:center; justify-content:center; border:1.5px solid #fff;">A</span>`
              : (rosterRow && rosterRow.isGK) ? `<span style="position:absolute; bottom:-2px; right:-2px; background:${PAL.blue}; color:#fff; border-radius:50%; width:13px; height:13px; font-size:7px; display:flex; align-items:center; justify-content:center; border:1.5px solid #fff;">🧤</span>` : "";
            return `<div style="text-align:center; width:38px;">
                <div style="position:relative; display:inline-block;">${avatarImg(p, 30)}${badge}</div>
                <div style="font-size:7px; color:${isScorer ? PAL.favor : "#555"}; font-weight:${isScorer ? 700 : 500}; margin-top:3px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${esc((p.name || "").split(" ")[0])}</div>
              </div>`;
          }).join("")}
        </div>
        <div style="font-size:10px; margin-top:7px; font-weight:700; color:${isFor ? PAL.favor : PAL.contra};">
          ⚽ ${isFor ? esc(ev.authorName || (ev.ownGoal ? "Autogol del rival" : "")) : "Gol del rival"}
          ${isFor && ev.assistName ? `<span style="font-weight:600; color:${PAL.blue};"> · 🅰 ${esc(ev.assistName)}</span>` : ""}
        </div>
      </div>`;
  };

  const goals = match.goalEvents || [];
  const goalsByHalfHtml = presentHalves.filter((h) => goals.some((g) => g.half === h)).map((h) => {
    const sc = halfScore(match, h);
    return `<div>
        <div style="text-align:center; font-size:10px; font-weight:800; color:#6b7280; text-transform:uppercase; letter-spacing:1px; padding-bottom:8px; margin-bottom:10px; border-bottom:2px solid #eef0f2;">${esc(halfLabel(h))} <span style="color:#15181c;">· ${sc.favor}-${sc.contra}</span></div>
        ${goals.filter((g) => g.half === h).map(goalCard).join("")}
      </div>`;
  }).join("");

  // Donut con la fase de origen de cada gol propio -- de qué juega más nos
  // vienen los goles, de un vistazo, junto al quinteto en pista de cada uno.
  const phaseDonutHtml = (() => {
    const forGoals = goals.filter((g) => g.type === "for");
    if (!forGoals.length) return `<div style="font-size:10px; color:#aaa; text-align:center;">Sin goles propios.</div>`;
    const total = forGoals.length;
    const counts = new Map();
    forGoals.forEach((g) => counts.set(g.phase, (counts.get(g.phase) || 0) + 1));
    const entries = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    const segsHtml = donutImg(entries.map(([phase, count]) => {
      const def = GOAL_PHASES.find((p) => p.key === phase);
      return { value: count, color: def ? def.color : "#888" };
    }), 100);
    const legendHtml = entries.map(([phase, count]) => {
      const def = GOAL_PHASES.find((p) => p.key === phase);
      const color = def ? def.color : "#888";
      const label = def ? def.label : phase;
      return `<div style="display:flex; align-items:center; gap:5px; font-size:8.5px;">
          <span style="display:inline-block; width:7px; height:7px; border-radius:50%; background:${color}; flex-shrink:0;"></span>
          <span style="flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${esc(label)}</span>
          <b>${count}</b>
        </div>`;
    }).join("");
    return `${segsHtml}
      <div style="display:flex; flex-direction:column; gap:4px; margin-top:8px;">${legendHtml}</div>`;
  })();

  const goalsHtml = !goals.length ? "" : `${sectionTitle("⚽", "Goles del partido")}
    <div style="display:grid; grid-template-columns:1fr 1fr; gap:16px;">${goalsByHalfHtml}</div>
    <div data-pdf-block="true" style="${CARD} max-width:220px; margin:14px auto 0;">
      <div style="font-size:10px; font-weight:800; color:#6b7280; text-transform:uppercase; text-align:center; margin-bottom:6px;">Fases de los goles</div>
      ${phaseDonutHtml}
    </div>`;

  /* ---- Cronología: los goles como puntos en una línea de tiempo ---- */
  // Cada parte puede durar algo distinto (la prórroga son 3 min fijos), así
  // que el minuto absoluto de un gol se calcula sumando la duración real de
  // las partes que la preceden, no multiplicando por una duración única.
  const startOfHalfMin = (h) => presentHalves.filter((x) => x < h).reduce((s, x) => s + halfMinutesFor(x, match.halfLength), 0);
  const totalMin = Math.max(1, presentHalves.reduce((s, h) => s + halfMinutesFor(h, match.halfLength), 0));
  const timelineHtml = !goals.length ? "" : (() => {
    const W = 720, H = 130, pad = 30;
    const minToX = (min) => pad + (min / totalMin) * (W - pad * 2);
    const points = goals.map((ev) => {
      const elapsedInHalf = Math.max(0, halfMinutesFor(ev.half, match.halfLength) * 60 - (ev.remaining !== undefined ? ev.remaining : 0));
      const minuteAbs = startOfHalfMin(ev.half) + elapsedInHalf / 60;
      return { ev, minute: Math.max(0, Math.min(totalMin, minuteAbs)) };
    }).sort((a, b) => a.minute - b.minute);
    const dotsHtml = points.map((pt, i) => {
      const x = minToX(pt.minute);
      const above = i % 2 === 0;
      const isFor = pt.ev.type === "for";
      const color = isFor ? PAL.favor : PAL.contra;
      const labelY = above ? 20 : H - 32;
      const timeY = above ? 32 : H - 44;
      const lineY1 = above ? 26 : H - 26;
      return `
        <line x1="${x}" y1="${lineY1}" x2="${x}" y2="${H / 2}" stroke="#e0e2e5" stroke-width="1" />
        <circle cx="${x}" cy="${H / 2}" r="5" fill="${color}" />
        <text x="${x}" y="${labelY}" text-anchor="middle" font-size="8" font-weight="700" fill="${isFor ? "#15181c" : PAL.contra}">${esc(isFor ? (pt.ev.authorName || "") : "En contra")}</text>
        <text x="${x}" y="${timeY}" text-anchor="middle" font-size="7" fill="#9aa0a6">${fmtMin(Math.round(pt.minute * 60))}</text>`;
    }).join("");
    const breaksHtml = presentHalves.slice(1).map((h) => {
      const x = minToX(startOfHalfMin(h));
      return `<circle cx="${x}" cy="${H / 2}" r="3" fill="#b7bcc2" />
        <text x="${x}" y="${H / 2 + 18}" text-anchor="middle" font-size="8" fill="#9aa0a6">${esc(h > 2 ? "Prórroga" : "Descanso")}</text>`;
    }).join("");
    return `${sectionTitle("⏱", "Cronología")}
      <svg viewBox="0 0 ${W} ${H}" style="width:100%; height:auto; display:block;">
        <line x1="${pad}" y1="${H / 2}" x2="${W - pad}" y2="${H / 2}" stroke="#ccc" stroke-width="1.5" />
        ${breaksHtml}
        <text x="${pad}" y="${H - 6}" font-size="8" fill="#9aa0a6">0'</text>
        <text x="${W - pad}" y="${H - 6}" text-anchor="end" font-size="8" fill="#9aa0a6">${totalMin}'</text>
        ${dotsHtml}
      </svg>`;
  })();

  /* ---- Presencia en pista: goles con cada uno dentro, y con quién más minutos junto ---- */
  const onCourtGoalStats = new Map();
  goals.forEach((ev) => {
    (ev.onCourt || []).forEach((p) => {
      const key = p.id || `${p.name}|${p.number}`;
      if (!onCourtGoalStats.has(key)) onCourtGoalStats.set(key, { ...p, favor: 0, contra: 0 });
      const d = onCourtGoalStats.get(key);
      if (ev.type === "for") d.favor++; else d.contra++;
    });
  });
  const presenceRows = [...onCourtGoalStats.values()].sort((a, b) => (b.favor + b.contra) - (a.favor + a.contra));
  const maxPresenceSide = Math.max(1, ...presenceRows.map((r) => Math.max(r.favor, r.contra)));
  // Barra divergente desde el centro -- roja hacia la izquierda (en contra),
  // verde hacia la derecha (a favor), como un saldo visual de un vistazo.
  const presenceHtml = !presenceRows.length ? `<div style="font-size:10px; color:#aaa;">Sin goles registrados.</div>` : presenceRows.map((r) => {
    const net = r.favor - r.contra;
    const leftPct = (r.contra / maxPresenceSide) * 100;
    const rightPct = (r.favor / maxPresenceSide) * 100;
    return `<div style="display:flex; align-items:center; gap:8px; padding:5px 0; font-size:10px;">
        ${avatarImg(r, 22)}
        <span style="width:66px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-weight:600;">${esc((r.name || "").split(" ")[0])}</span>
        <span style="width:24px; text-align:right; font-size:10px; font-weight:800; color:${net >= 0 ? PAL.favor : PAL.contra};">${net > 0 ? `+${net}` : net}</span>
        <div style="flex:1; display:flex; align-items:center; height:13px;">
          <div style="flex:1; display:flex; justify-content:flex-end;"><div style="width:${leftPct}%; background:${PAL.contra}; height:100%; border-radius:3px 0 0 3px; display:flex; align-items:center; justify-content:flex-start; padding-left:3px;">${r.contra ? `<span style="font-size:8px; color:#fff; font-weight:700;">${r.contra}</span>` : ""}</div></div>
          <div style="width:1px; height:100%; background:#d8dce0;"></div>
          <div style="flex:1; display:flex; justify-content:flex-start;"><div style="width:${rightPct}%; background:${PAL.favor}; height:100%; border-radius:0 3px 3px 0; display:flex; align-items:center; justify-content:flex-end; padding-right:3px;">${r.favor ? `<span style="font-size:8px; color:#fff; font-weight:700;">${r.favor}</span>` : ""}</div></div>
        </div>
      </div>`;
  }).join("");

  // Foto y nombre de cada combinación, con el mismo lenguaje visual que ya
  // usa el quinteto en pista de cada gol.
  const rowOf = (id) => {
    const g = rotGroups.find((x) => x.playerId === id);
    return g ? { id, name: g.name, number: g.number } : { id, name: "?", number: "?" };
  };
  const comboRow = (combo, seconds) => `<div style="display:flex; align-items:center; gap:8px; padding:5px 0; border-bottom:1px solid #f7f7f7;">
        <div style="display:flex; gap:4px; flex:1; flex-wrap:wrap;">
          ${combo.map((id) => {
            const row = rowOf(id);
            return `<div style="text-align:center; width:34px;">
                ${avatarImg(row, 26)}
                <div style="font-size:7px; color:#666; margin-top:2px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${esc((row.name || "").split(" ")[0])}</div>
              </div>`;
          }).join("")}
        </div>
        <span style="font-weight:700; color:${PAL.blue}; flex-shrink:0; font-size:11px;">${fmtMin(seconds)}</span>
      </div>`;
  // Los porteros no cuentan para "más minutos juntos" -- casi siempre están
  // los 40 minutos en pista sin que eso diga nada táctico, y dominarían
  // todas las combinaciones.
  const gkIds = new Set(squadRows.filter((p) => p.isGK).map((p) => p.id));
  const outfieldRotations = (match.rotations || []).filter((r) => !gkIds.has(r.playerId));
  const pairs = topCombosTogether(outfieldRotations, 2, 4);
  const trios = topCombosTogether(outfieldRotations, 3, 4);
  const quartets = topCombosTogether(outfieldRotations, 4, 4);
  const pairingHtml = (!pairs.length && !trios.length && !quartets.length) ? `<div style="font-size:10px; color:#aaa;">No hay suficientes rotaciones para calcularlo.</div>` : `
      ${pairs.length ? `<div style="font-size:9px; font-weight:700; color:#999; text-transform:uppercase; margin:6px 0 2px;">Parejas</div>${pairs.map((r) => comboRow(r.combo, r.seconds)).join("")}` : ""}
      ${trios.length ? `<div style="font-size:9px; font-weight:700; color:#999; text-transform:uppercase; margin:6px 0 2px;">Tríos</div>${trios.map((r) => comboRow(r.combo, r.seconds)).join("")}` : ""}
      ${quartets.length ? `<div style="font-size:9px; font-weight:700; color:#999; text-transform:uppercase; margin:6px 0 2px;">Cuartetos</div>${quartets.map((r) => comboRow(r.combo, r.seconds)).join("")}` : ""}`;

  const presenceSectionHtml = (!presenceRows.length && !pairs.length && !trios.length && !quartets.length) ? "" : `${sectionTitle("👥", "Presencia en pista")}
    <div style="display:grid; grid-template-columns:1fr 1fr; gap:16px;">
      <div data-pdf-block="true" style="${CARD}">
        <div style="font-size:10px; font-weight:700; color:#888; text-transform:uppercase; margin-bottom:8px;">Goles en pista <span style="color:${PAL.contra};">en contra</span> · <span style="color:${PAL.favor};">a favor</span></div>
        ${presenceHtml}
      </div>
      <div data-pdf-block="true" style="${CARD}">
        <div style="font-size:10px; font-weight:700; color:#888; text-transform:uppercase;">Más minutos juntos</div>
        ${pairingHtml}
      </div>
    </div>`;

  /* ---- Balance más/menos de todos los convocados ---- */
  const balanceSectionHtml = `${sectionTitle("➕", "Balance más/menos")}${buildBalanceBody(match)}`;

  /* ---- Campogramas: dónde pasó cada tiro, pérdida y recuperación. Estático
     a propósito (sin desplegable ni JavaScript): un jugador con varias
     acciones en la misma zona sale una vez, como texto, sobre el dibujo de
     la pista -- así se ve todo de un vistazo y no complica rasterizar la
     página para el PDF. ---- */
  const zoneLinesFor = (events, color) => {
    const byZone = new Map();
    events.forEach((ev) => {
      if (!byZone.has(ev.zone)) byZone.set(ev.zone, new Map());
      const byPlayer = byZone.get(ev.zone);
      const key = ev.playerId || ev.playerName;
      const cur = byPlayer.get(key) || { name: ev.playerName, count: 0 };
      cur.count++;
      byPlayer.set(key, cur);
    });
    return PITCH_ZONES.map((z) => {
      const byPlayer = byZone.get(z.key);
      if (!byPlayer) return [];
      return [...byPlayer.values()].map((v) => `<div style="font-size:6.5px; font-weight:700; color:${color}; line-height:1.3;">${esc((v.name || "").split(" ")[0])} ×${v.count}</div>`);
    });
  };
  const zoneCell = (linesHtml) => `<div style="display:flex; flex-direction:column; align-items:center; justify-content:center; gap:1px; text-align:center; overflow:hidden; padding:1px;">${linesHtml.join("")}</div>`;
  const courtLinesSvg = () => `
    <svg viewBox="0 0 100 120" preserveAspectRatio="none" style="position:absolute; inset:0; width:100%; height:100%;">
      <line x1="0" y1="60" x2="100" y2="60" stroke="#B8D9F0" stroke-width="0.7" />
      <circle cx="50" cy="60" r="11" fill="none" stroke="#B8D9F0" stroke-width="0.7" />
      <rect x="28" y="0" width="44" height="7" fill="none" stroke="#B8D9F0" stroke-width="0.7" />
      <rect x="28" y="113" width="44" height="7" fill="none" stroke="#B8D9F0" stroke-width="0.7" />
      <line x1="0" y1="40" x2="100" y2="40" stroke="#D6E9F7" stroke-width="0.5" stroke-dasharray="1.6 1.6" />
      <line x1="0" y1="80" x2="100" y2="80" stroke="#D6E9F7" stroke-width="0.5" stroke-dasharray="1.6 1.6" />
      <line x1="33.33" y1="0" x2="33.33" y2="120" stroke="#D6E9F7" stroke-width="0.5" stroke-dasharray="1.6 1.6" />
      <line x1="66.66" y1="0" x2="66.66" y2="120" stroke="#D6E9F7" stroke-width="0.5" stroke-dasharray="1.6 1.6" />
    </svg>`;
  const courtFrame = (cellsHtml) => `
    <div style="position:relative; border:1.5px solid #BFDDF3; border-radius:12px; overflow:hidden; background:repeating-linear-gradient(90deg,#EFF6FC 0,#EFF6FC 12.5%,#F8FBFE 12.5%,#F8FBFE 25%); aspect-ratio:1/1.2; max-width:230px; margin:0 auto;">
      ${courtLinesSvg()}
      ${safeImgSrc(teamCrest) ? `<img src="${safeImgSrc(teamCrest)}" style="position:absolute; top:50%; left:50%; width:24%; transform:translate(-50%,-50%); opacity:0.15;" />` : ""}
      <div style="position:absolute; left:2px; top:8px; bottom:8px; display:flex; align-items:center; z-index:2; pointer-events:none;">
        <span style="writing-mode:vertical-rl; font-size:6.5px; font-weight:800; letter-spacing:1.4px; color:#5B9BCB; white-space:nowrap;">▲ ATAQUE</span>
      </div>
      <div style="position:relative; z-index:1; display:grid; grid-template-columns:1fr 1fr 1fr; grid-auto-rows:1fr; height:100%; padding:3px 3px 3px 15px; box-sizing:border-box;">
        ${cellsHtml}
      </div>
    </div>`;
  const pitchCard = (label, color, bg, events) => {
    const cellsHtml = zoneLinesFor(events, color).map(zoneCell).join("");
    return `<div data-pdf-block="true">
        <div style="display:flex; align-items:center; justify-content:center; gap:6px; margin-bottom:8px;">
          <span style="font-size:10px; font-weight:800; color:${color}; text-transform:uppercase; letter-spacing:0.4px;">${esc(label)}</span>
          <span style="background:${bg}; color:${color}; font-size:9px; font-weight:800; border-radius:9px; padding:1px 7px;">${events.length}</span>
        </div>
        ${courtFrame(cellsHtml)}
      </div>`;
  };

  const turnoverEvents = (match.zonedEvents || []).filter((ev) => ev.key === "turnovers");
  const recoveryEvents = (match.zonedEvents || []).filter((ev) => ev.key === "recoveries");
  const shotOnEvents = (match.zonedEvents || []).filter((ev) => ev.key === "shotsOn");
  const shotOffEvents = (match.zonedEvents || []).filter((ev) => ev.key === "shotsOff");
  const shotPostEvents = (match.zonedEvents || []).filter((ev) => ev.key === "shotsPost");
  // La zona de finalización de los propios goles (si se marcó al anotarlos)
  // se pinta como un campograma más, junto a los otros dos tipos de tiro.
  const goalZoneEvents = (match.goalEvents || []).filter((ev) => ev.type === "for" && ev.zone).map((ev) => {
    const onCourtRow = (ev.onCourt || []).find((p) => p.id === ev.authorId);
    return { zone: ev.zone, playerId: ev.authorId, playerName: ev.authorName, playerNumber: onCourtRow ? onCourtRow.number : "?", half: ev.half, remaining: ev.remaining };
  });

  /* ---- Tiros: por jugador, proporción a puerta/fuera/palo/gol, campogramas ---- */
  const shooters = squadRows.filter((p) => (p.shotsOn || 0) + (p.shotsOff || 0) + (p.shotsPost || 0) + (p.goals || 0) > 0)
    .sort((a, b) => ((b.shotsOn || 0) + (b.shotsOff || 0) + (b.shotsPost || 0) + (b.goals || 0)) - ((a.shotsOn || 0) + (a.shotsOff || 0) + (a.shotsPost || 0) + (a.goals || 0)));

  const shotsByPlayerHtml = shooters.map((p) => {
    const total = (p.shotsOn || 0) + (p.shotsOff || 0) + (p.shotsPost || 0) + (p.goals || 0);
    const badge = (label, val, color) => val ? `<span style="color:${color}; font-weight:700; margin-right:6px;">${label}×${val}</span>` : "";
    return `<div data-pdf-block="true" style="display:flex; align-items:center; gap:8px; padding:5px 0; break-inside:avoid;">
        ${avatarImg(p, 26)}
        <div style="flex:1; min-width:0;">
          <div style="font-size:11px; font-weight:700; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${esc(p.name)}</div>
          <div style="font-size:8.5px;">${badge("P", p.shotsOn, PAL.blue)}${badge("F", p.shotsOff, PAL.orange)}${badge("T", p.shotsPost, PAL.amber)}${badge("G", p.goals, PAL.favor)}</div>
        </div>
        <span style="font-size:15px; font-weight:800;">${total}</span>
      </div>`;
  }).join("");

  const totShotsOn = squadRows.reduce((s, p) => s + (p.shotsOn || 0), 0);
  const totShotsOff = squadRows.reduce((s, p) => s + (p.shotsOff || 0), 0);
  const totShotsPost = squadRows.reduce((s, p) => s + (p.shotsPost || 0), 0);
  const totGoals = squadRows.reduce((s, p) => s + (p.goals || 0), 0);
  const totShots = totShotsOn + totShotsOff + totShotsPost + totGoals;

  const donutHtml = (() => {
    if (!totShots) return `<div style="font-size:10px; color:#aaa; text-align:center;">Sin tiros registrados.</div>`;
    const segsHtml = donutImg([
      { value: totShotsOn, color: PAL.blue },
      { value: totShotsOff, color: PAL.orange },
      { value: totShotsPost, color: PAL.amber },
      { value: totGoals, color: PAL.favor },
    ], 120);
    return `${segsHtml}
      <div style="display:flex; flex-direction:column; gap:4px; font-size:9px; margin-top:10px;">
        <span><span style="display:inline-block;width:7px;height:7px;border-radius:50%;background:${PAL.blue};"></span> A puerta: <b>${totShotsOn}</b> (${Math.round((totShotsOn / totShots) * 100)}%)</span>
        <span><span style="display:inline-block;width:7px;height:7px;border-radius:50%;background:${PAL.orange};"></span> Fuera: <b>${totShotsOff}</b> (${Math.round((totShotsOff / totShots) * 100)}%)</span>
        <span><span style="display:inline-block;width:7px;height:7px;border-radius:50%;background:${PAL.amber};"></span> Al palo: <b>${totShotsPost}</b> (${Math.round((totShotsPost / totShots) * 100)}%)</span>
        <span><span style="display:inline-block;width:7px;height:7px;border-radius:50%;background:${PAL.favor};"></span> Gol: <b>${totGoals}</b> (${Math.round((totGoals / totShots) * 100)}%)</span>
      </div>`;
  })();

  const incidenceHtml = (() => {
    const allShots = [...shotOnEvents, ...shotOffEvents, ...shotPostEvents, ...goalZoneEvents];
    if (!allShots.length) return "";
    const rowCounts = [0, 0, 0];
    allShots.forEach((ev) => { const z = PITCH_ZONES.find((zz) => zz.key === ev.zone); if (z) rowCounts[z.row]++; });
    const total = allShots.length;
    const cellsHtml = [0, 1, 2].map((r) => {
      const pct = Math.round((rowCounts[r] / total) * 100);
      const alpha = (0.15 + (pct / 100) * 0.65).toFixed(2);
      return `<div style="grid-column:1 / 4; display:flex; align-items:center; justify-content:center; background:rgba(217,59,74,${alpha});">
          <span style="font-size:17px; font-weight:800; color:${pct >= 45 ? "#fff" : "#B23044"};">${pct}%</span>
        </div>`;
    }).join("");
    return `<div data-pdf-block="true">
        <div style="display:flex; align-items:center; justify-content:center; gap:6px; margin-bottom:8px;">
          <span style="font-size:10px; font-weight:800; color:${PAL.contra}; text-transform:uppercase; letter-spacing:0.4px;">% Incidencia de tiro</span>
          <span style="background:${PAL.contraBg}; color:${PAL.contra}; font-size:9px; font-weight:800; border-radius:9px; padding:1px 7px;">${total}</span>
        </div>
        ${courtFrame(cellsHtml)}
      </div>`;
  })();

  const shotsHtml = !totShots ? "" : `${sectionTitle("🎯", "Tiros")}
    <div style="display:grid; grid-template-columns:1.3fr 1fr; gap:14px; margin-bottom:14px; align-items:start;">
      <div data-pdf-block="true" style="${CARD}"><div style="column-count:2; column-gap:16px;">${shotsByPlayerHtml}</div></div>
      <div data-pdf-block="true" style="${CARD}">
        <div style="font-size:10px; font-weight:800; color:#6b7280; text-transform:uppercase; text-align:center; margin-bottom:6px;">Distribución</div>
        ${donutHtml}
      </div>
    </div>
    <div style="display:grid; grid-template-columns:1fr 1fr 1fr; gap:14px; margin-bottom:14px;">
      ${pitchCard("Tiros a puerta", PAL.blue, PAL.blueBg, shotOnEvents)}
      ${pitchCard("Tiros fuera", PAL.orange, PAL.orangeBg, shotOffEvents)}
      ${pitchCard("Tiros al palo", PAL.amber, "#FBF1D8", shotPostEvents)}
    </div>
    <div style="display:grid; grid-template-columns:1fr 1fr; gap:14px;">
      ${pitchCard("Goles", PAL.favor, PAL.favorBg, goalZoneEvents)}
      ${incidenceHtml}
    </div>`;

  /* ---- Pérdidas y recuperaciones -- cada cosa en su propio dashboard ---- */
  const discByPlayer = new Map();
  (match.disciplineEvents || []).forEach((ev) => {
    const key = ev.playerId || `${ev.playerName}|${ev.playerNumber}`;
    if (!discByPlayer.has(key)) discByPlayer.set(key, { id: ev.playerId, name: ev.playerName, number: ev.playerNumber, fouls: 0, foulsReceived: 0, yellowHalves: [], redHalves: [] });
    const d = discByPlayer.get(key);
    if (ev.type === "fouls") d.fouls++;
    else if (ev.type === "foulsReceived") d.foulsReceived++;
    else if (ev.type === "yellow") d.yellowHalves.push(ev.half);
    else if (ev.type === "red") d.redHalves.push(ev.half);
  });

  const totalRecoveries = squadRows.reduce((s, p) => s + (p.recoveries || 0), 0);
  const totalTurnovers = squadRows.reduce((s, p) => s + (p.turnovers || 0), 0);

  const recTurnDonutHtml = (() => {
    const total = totalRecoveries + totalTurnovers;
    if (!total) return `<div style="font-size:10px; color:#aaa; text-align:center;">Sin registros.</div>`;
    const segsHtml = donutImg([
      { value: totalTurnovers, color: PAL.contra },
      { value: totalRecoveries, color: PAL.favor },
    ], 120);
    return `${segsHtml}
      <div style="display:flex; flex-direction:column; gap:4px; font-size:9px; margin-top:10px;">
        <span><span style="display:inline-block;width:7px;height:7px;border-radius:50%;background:${PAL.favor};"></span> Recuperaciones: <b>${totalRecoveries}</b> (${Math.round((totalRecoveries / total) * 100)}%)</span>
        <span><span style="display:inline-block;width:7px;height:7px;border-radius:50%;background:${PAL.contra};"></span> Pérdidas: <b>${totalTurnovers}</b> (${Math.round((totalTurnovers / total) * 100)}%)</span>
      </div>`;
  })();

  const recPerRows = squadRows.filter((p) => (p.recoveries || 0) + (p.turnovers || 0) > 0)
    .sort((a, b) => ((b.recoveries || 0) + (b.turnovers || 0)) - ((a.recoveries || 0) + (a.turnovers || 0)));
  const recPerTableHtml = !recPerRows.length ? `<div style="font-size:10px; color:#aaa;">Sin registros.</div>` : `
    <div style="display:flex; font-size:8px; font-weight:800; color:#9aa0a6; text-transform:uppercase; padding:0 0 6px; border-bottom:1px solid #eef0f2; margin-bottom:4px;">
      <span style="flex:1;">Jugador</span><span style="width:34px; text-align:center; color:${PAL.favor};">Rec</span><span style="width:34px; text-align:center; color:${PAL.contra};">Pér</span>
    </div>
    ${recPerRows.map((p) => `<div data-pdf-block="true" style="display:flex; align-items:center; gap:7px; padding:4px 0; font-size:10px;">
        ${avatarImg(p, 20)}<span style="flex:1; font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${esc(p.name)}</span>
        <span style="width:34px; text-align:center; font-weight:800; color:${PAL.favor};">${p.recoveries || 0}</span>
        <span style="width:34px; text-align:center; font-weight:800; color:${PAL.contra};">${p.turnovers || 0}</span>
      </div>`).join("")}`;

  const zonePctLinesFor = (events, total, label, color) => {
    const byZone = new Map();
    events.forEach((ev) => byZone.set(ev.zone, (byZone.get(ev.zone) || 0) + 1));
    return PITCH_ZONES.map((z) => {
      const c = byZone.get(z.key) || 0;
      if (!c) return "";
      const pct = total ? Math.round((c / total) * 100) : 0;
      return `<div style="font-size:6.5px; font-weight:800; color:${color}; line-height:1.3;">${label} ${c}·${pct}%</div>`;
    });
  };
  const recZoneLines = zonePctLinesFor(recoveryEvents, totalRecoveries, "R", PAL.favor);
  const turnZoneLines = zonePctLinesFor(turnoverEvents, totalTurnovers, "P", PAL.contra);
  const zonePctCellsHtml = PITCH_ZONES.map((z, i) => zoneCell([recZoneLines[i], turnZoneLines[i]].filter(Boolean))).join("");

  const foulsAndCardsRows = [...discByPlayer.values()].filter((d) => d.fouls || d.foulsReceived || d.yellowHalves.length || d.redHalves.length)
    .sort((a, b) => (b.fouls + b.foulsReceived + b.yellowHalves.length + b.redHalves.length) - (a.fouls + a.foulsReceived + a.yellowHalves.length + a.redHalves.length));
  const foulsAndCardsHtml = !foulsAndCardsRows.length ? `<div style="font-size:10px; color:#aaa;">Sin faltas ni tarjetas.</div>` : foulsAndCardsRows.map((d) => `
      <div data-pdf-block="true" style="display:flex; align-items:center; gap:8px; padding:5px 0; font-size:10px;">
        ${avatarImg(d, 22)}
        <span style="flex:1; font-weight:700; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${esc(d.name)}</span>
        ${d.fouls ? `<span style="color:${PAL.contra}; font-weight:700;">↩ ${d.fouls}</span>` : ""}
        ${d.foulsReceived ? `<span style="color:${PAL.favor}; font-weight:700;">↪ ${d.foulsReceived}</span>` : ""}
        ${d.yellowHalves.map(() => `<span style="background:${PAL.amber}; color:#fff; border-radius:3px; padding:2px 6px; font-weight:700; font-size:9px;">🟨</span>`).join("")}
        ${d.redHalves.map(() => `<span style="background:#8B2635; color:#fff; border-radius:3px; padding:2px 6px; font-weight:700; font-size:9px;">🟥</span>`).join("")}
      </div>`).join("");

  // Faltas con zona -- ya quedan registradas con zona al anotarlas (mismo
  // asistente en tres pasos que tiros o pérdidas), así que salen con el
  // mismo formato de campograma por jugador, cometidas y recibidas.
  const foulsCommittedZoned = (match.disciplineEvents || []).filter((ev) => ev.type === "fouls" && ev.zone);
  const foulsReceivedZoned = (match.disciplineEvents || []).filter((ev) => ev.type === "foulsReceived" && ev.zone);

  const turnoverRecoverySectionHtml = (!turnoverEvents.length && !recoveryEvents.length && !foulsAndCardsRows.length) ? "" : `${sectionTitle("🔄", "Pérdidas y recuperaciones")}
    <div style="display:grid; grid-template-columns:1fr 1.3fr; gap:14px; margin-bottom:14px;">
      <div data-pdf-block="true" style="${CARD}">${recTurnDonutHtml}</div>
      <div data-pdf-block="true" style="${CARD}">${recPerTableHtml}</div>
    </div>
    <div style="display:grid; grid-template-columns:1fr 1fr; gap:14px; margin-bottom:14px;">
      <div data-pdf-block="true" style="${CARD}">
        <div style="font-size:10px; font-weight:800; color:#6b7280; text-transform:uppercase; text-align:center; margin-bottom:8px;">% por zona</div>
        ${courtFrame(zonePctCellsHtml)}
      </div>
      <div data-pdf-block="true" style="${CARD}">
        <div style="font-size:10px; font-weight:800; color:#6b7280; text-transform:uppercase; margin-bottom:8px;">Faltas y amarillas</div>
        ${foulsAndCardsHtml}
      </div>
    </div>
    <div style="display:grid; grid-template-columns:1fr 1fr; gap:14px; margin-bottom:14px;">
      ${pitchCard("Pérdidas", PAL.contra, PAL.contraBg, turnoverEvents)}
      ${pitchCard("Recuperaciones", PAL.favor, PAL.favorBg, recoveryEvents)}
    </div>
    <div style="display:grid; grid-template-columns:1fr 1fr; gap:14px;">
      ${pitchCard("Faltas cometidas", PAL.contra, PAL.contraBg, foulsCommittedZoned)}
      ${pitchCard("Faltas recibidas", PAL.favor, PAL.favorBg, foulsReceivedZoned)}
    </div>`;

  /* ---- Fichas de jugadores, agrupado por posición ---- */
  const statPill = (icon, val, color, bg) => val ? `<span style="display:inline-flex; align-items:center; gap:3px; background:${bg}; color:${color}; font-weight:800; border-radius:5px; padding:2px 6px; font-size:9px; margin-right:5px;">${icon} ${val}</span>` : "";
  // Goles encajados mientras este portero estaba en pista -- se cruza el
  // minuto del gol en contra con sus tramos de rotación de esa parte.
  const concededBy = (row) => {
    const g = rotFor(row);
    if (!g) return 0;
    let n = 0;
    (match.goalEvents || []).filter((ev) => ev.type === "against").forEach((ev) => {
      const h = g.halves.get(ev.half);
      if (!h) return;
      if (h.list.some((iv) => ev.remaining <= iv.startRemaining && ev.remaining >= iv.endRemaining)) n++;
    });
    return n;
  };
  // Acciones de portero anotadas (solo las que tengan algo).
  const gkLine = (row) => {
    const items = [["1x1 ganados", row.gkOneVsOne], ["Salidas / cortes", row.gkInterceptions], ["Saques buenos", row.gkDistOk], ["Saques fallados", row.gkDistBad]].filter(([, v]) => v > 0);
    return items.length ? `<div style="font-size:8.5px; color:#7a808a; margin:3px 0 2px;">${items.map(([l, v]) => `${esc(l)} <b>${v}</b>`).join(" · ")}</div>` : "";
  };
  const fichaCard = (row) => {
    const g = rotFor(row);
    const halvesHtml = presentHalves.map((half) => {
      const h = g && g.halves.get(half);
      if (!h) return "";
      const chips = h.list.map((r) => `${fmtClock(r.startRemaining)}→${fmtClock(r.endRemaining)} <b>${fmtMin(r.durationSeconds)}</b>`).join(" · ");
      return `<div style="font-size:8.5px; color:#7a808a; margin-bottom:2px;"><b style="color:#333;">${esc(halfLabel(half))}:</b> ${chips || "—"}</div>`;
    }).join("");
    const nameRow = row.isGK ? `<div style="display:flex; align-items:center; justify-content:space-between; gap:8px;">
          <div style="font-size:12.5px; font-weight:800;">#${esc(row.number)} ${esc(row.name)}</div>
          <div style="display:flex; gap:12px; text-align:center; flex-shrink:0;">
            <div><div style="font-size:16px; font-weight:800; color:${PAL.favor};">${row.saves || 0}</div><div style="font-size:6px; color:#9aa0a6; text-transform:uppercase; font-weight:700;">Paradas</div></div>
            <div><div style="font-size:16px; font-weight:800; color:${PAL.contra};">${concededBy(row)}</div><div style="font-size:6px; color:#9aa0a6; text-transform:uppercase; font-weight:700;">Encajados</div></div>
          </div>
        </div>${gkLine(row)}` : `<div style="font-size:12.5px; font-weight:800;">#${esc(row.number)} ${esc(row.name)}</div>`;
    return `<div data-pdf-block="true" style="border:1px solid #e6e8eb; border-radius:11px; padding:11px; display:flex; gap:11px; align-items:flex-start; background:#fff; break-inside:avoid;">
        ${avatarImg(row, 42)}
        <div style="flex:1; min-width:0;">
          ${nameRow}
          ${halvesHtml}
          <div style="margin-top:4px;">
            ${statPill("⚽", row.goals, PAL.favor, PAL.favorBg)}${statPill("🅰", row.assists, PAL.blue, PAL.blueBg)}${statPill("🟨", row.yellow, "#9a7a1f", "#FBF1D8")}${statPill("🟥", row.red, "#8B2635", "#FBE6E9")}${statPill("⚠", row.fouls, PAL.contra, PAL.contraBg)}
          </div>
        </div>
        <div style="text-align:right; flex-shrink:0;">
          <div style="font-size:15px; font-weight:800;">${fmtMin(row.seconds)}</div>
          <div style="font-size:7px; color:#9aa0a6; text-transform:uppercase; font-weight:700;">Total</div>
        </div>
      </div>`;
  };
  const fichasHtml = byPositionGrid(fichaCard);

  const halvesScoreLine = presentHalves.map((h) => { const sc = halfScore(match, h); return `${esc(halfLabel(h))}: ${sc.favor}-${sc.contra}`; }).join(" · ");

  // Datos de cabecera que se piden al pulsar "Crear informe" (ciudad, hora de
  // fin, material de la pista, competición) — se muestran como una línea de
  // chips discretos dentro de la propia cabecera, para que se noten a
  // simple vista sin competir con el marcador. Opcionales: solo aparece el
  // chip de lo que de verdad se rellenó.
  const hours = match.startTime || match.endTime ? `${esc(match.startTime || "?")}–${esc(match.endTime || "?")}` : null;
  const metaChip = (icon, text) => (text ? `<span style="display:inline-flex; align-items:center; gap:4px; font-size:10.5px; font-weight:600; color:rgba(255,255,255,0.85);">${icon} ${esc(text)}</span>` : "");
  const metaLine = [metaChip("📅", dateStr), metaChip("🕐", hours), metaChip("📍", match.city), metaChip("🏟", match.venue), metaChip("🪵", match.pitchMaterial)].filter(Boolean);
  const competitionLabel = match.competition ? esc(match.competition).toUpperCase() : "PARTIDO";

  const headerHtml = `
    <div style="background: linear-gradient(120deg, #7A1620, #C0202E); border-radius: 14px; padding: 18px 22px; color:#fff; margin-bottom: 12px;">
      <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:12px; flex-wrap:wrap;">
        <div style="display:flex; align-items:center; gap:12px;">
          <div style="width:48px; height:48px; border-radius:11px; background:#fff; display:flex; align-items:center; justify-content:center; overflow:hidden; flex-shrink:0;">
            ${safeImgSrc(teamCrest) ? `<img src="${safeImgSrc(teamCrest)}" style="width:100%; height:100%; object-fit:cover;" />` : `<span style="font-size:20px;">🛡</span>`}
          </div>
          <div>
            <div style="font-size:18px; font-weight:800; line-height:1.2;">${esc(teamName || "Equipo")}</div>
            <div style="font-size:10px; opacity:0.8;">Informe de partido</div>
          </div>
        </div>
        <div style="text-align:right;">
          <div style="font-size:9.5px; font-weight:700; letter-spacing:1px; opacity:0.75; text-transform:uppercase; margin-bottom:6px;">${competitionLabel} · ${esc(dateStr)}</div>
          <div style="display:flex; align-items:center; gap:10px; justify-content:flex-end;">
            <span style="font-size:14px; font-weight:700;">${esc(teamName || "Equipo")}</span>
            <span style="background:rgba(255,255,255,0.96); color:#15181c; border-radius:9px; padding:5px 14px; font-size:18px; font-weight:800; letter-spacing:0.5px;">${esc(match.teamGoals)} - ${esc(match.rivalScore)}</span>
            <span style="font-size:14px; font-weight:700;">${esc(match.rivalName || "Rival")}</span>
            ${safeImgSrc(match.rivalCrest) ? `<img src="${safeImgSrc(match.rivalCrest)}" style="width:26px; height:26px; border-radius:6px; object-fit:cover; background:#fff;" />` : ""}
          </div>
        </div>
      </div>
      ${metaLine.length ? `<div style="display:flex; flex-wrap:wrap; gap:12px; margin-top:14px; padding-top:12px; border-top:1px solid rgba(255,255,255,0.25);">${metaLine.join("")}</div>` : ""}
    </div>
    <div style="font-size:10px; color:#6b7280; margin-bottom:6px;">
      ${halvesScoreLine} · Duración parte: ${esc(match.halfLength)} min
    </div>
    ${match.observations ? `<div style="background:#FEF8E7; border:1px solid #F0DCA0; border-radius:8px; padding:8px 12px; font-size:10px; color:#665; margin-bottom:10px;"><b style="color:#333;">Observaciones:</b> ${esc(match.observations)}</div>` : ""}`;

  return `
    <div style="font-family: Arial, Helvetica, sans-serif; color:#15181c; padding:24px; max-width:900px; margin:0 auto; background:#fff;">
      ${headerHtml}
      ${resumenPartesHtml(match)}
      ${sectionTitle("⏱", "Minutos y rotaciones")}
      ${minutesHtml}
      ${minutesRankingHtml}
      ${goalsHtml}
      ${timelineHtml}
      ${presenceSectionHtml}
      ${balanceSectionHtml}
      ${shotsHtml}
      ${turnoverRecoverySectionHtml}
      ${sectionTitle("👤", "Fichas de jugadores")}
      ${fichasHtml}
    </div>`;
}

// Título de la pestaña/vista del informe: equipo vs rival y fecha.
function matchReportTitle(match, teamName) {
  const esc = (v) => String(v === undefined || v === null ? "" : v)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const dateLabel = new Date(match.date).toLocaleDateString("es-ES", { day: "2-digit", month: "long", year: "numeric" });
  return `${esc(teamName || "Equipo")} vs ${esc(match.rivalName || "Rival")} — ${esc(dateLabel)}`;
}

// Descarga el informe como .pdf de verdad, sin pasar por el diálogo de
// impresión del navegador -- en muchas tablets ese diálogo no tiene forma
// directa de "guardar como PDF" (o solo lo tiene tras varios pasos
// escondidos), así que esto es un botón aparte. Se renderiza el mismo HTML
// del informe fuera de la vista, se rasteriza con html2canvas -- así los
// campogramas y el resto del diseño salen pixel a pixel iguales -- y esa
// captura se trocea en páginas A4 dentro del PDF.
async function exportReportToPdf(html, fileName) {
  const [{ default: html2canvas }, { jsPDF }] = await Promise.all([import("html2canvas"), import("jspdf")]);

  const RENDER_WIDTH = 900; // px — el mismo max-width que ya usaba el informe en pantalla
  const container = document.createElement("div");
  container.style.cssText = `position:fixed; left:-10000px; top:0; width:${RENDER_WIDTH}px; background:#fff;`;
  container.innerHTML = html;
  document.body.appendChild(container);

  try {
    const imgs = Array.from(container.querySelectorAll("img"));
    await Promise.all(imgs.map((img) => (img.complete ? Promise.resolve() : new Promise((res) => { img.onload = res; img.onerror = res; }))));

    const scale = 2;
    const fullCanvas = await html2canvas(container, { scale, backgroundColor: "#ffffff", useCORS: true, width: RENDER_WIDTH, windowWidth: RENDER_WIDTH });

    // Puntos de corte seguros: el borde superior de cada bloque marcado con
    // data-pdf-block (secciones, tarjetas, campogramas, fichas...). Cortar
    // solo ahí, en vez de a una altura fija, evita que una página parta una
    // tarjeta o un campograma por la mitad -- el informe sale encuadrado,
    // aunque quede algo de margen en blanco al final de alguna página.
    const containerTop = container.getBoundingClientRect().top;
    const blockTops = Array.from(container.querySelectorAll("[data-pdf-block]"))
      .map((el) => (el.getBoundingClientRect().top - containerTop) * scale)
      .filter((y) => y > 0)
      .sort((a, b) => a - b);

    const pdf = new jsPDF({ unit: "pt", format: "a4" });
    const pageWidth = pdf.internal.pageSize.getWidth();
    const pageHeight = pdf.internal.pageSize.getHeight();
    const scaleFactor = pageWidth / fullCanvas.width;
    const idealSliceHeightPx = Math.max(1, Math.floor(pageHeight / scaleFactor));

    let renderedPx = 0;
    let firstPage = true;
    while (renderedPx < fullCanvas.height) {
      const idealEnd = Math.min(renderedPx + idealSliceHeightPx, fullCanvas.height);
      let cut = idealEnd;
      if (cut < fullCanvas.height) {
        // El mejor corte seguro que quepa en esta página: el último bloque
        // que arranca pasado el 40% de la página, para no desperdiciar
        // demasiado espacio en blanco. Si ninguno cae en esa franja (una
        // sección corta seguida de un bloque grande que no entra), se
        // relaja a "cualquier bloque que quepa", aunque deje más margen en
        // blanco -- la alternativa es el corte "ideal" a ciegas, que puede
        // caer en mitad de un título o de una fila. Solo si ni eso hay
        // (un único bloque más alto que la página entera) se cae a él.
        const preferred = blockTops.filter((y) => y > renderedPx + idealSliceHeightPx * 0.4 && y <= idealEnd);
        const candidates = preferred.length ? preferred : blockTops.filter((y) => y > renderedPx && y <= idealEnd);
        if (candidates.length) cut = candidates[candidates.length - 1];
      }
      const sliceHeight = Math.max(1, cut - renderedPx);
      const sliceCanvas = document.createElement("canvas");
      sliceCanvas.width = fullCanvas.width;
      sliceCanvas.height = sliceHeight;
      const ctx = sliceCanvas.getContext("2d");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, sliceCanvas.width, sliceHeight);
      ctx.drawImage(fullCanvas, 0, renderedPx, fullCanvas.width, sliceHeight, 0, 0, fullCanvas.width, sliceHeight);
      const imgData = sliceCanvas.toDataURL("image/jpeg", 0.92);
      if (!firstPage) pdf.addPage();
      pdf.addImage(imgData, "JPEG", 0, 0, pageWidth, sliceHeight * scaleFactor);
      renderedPx += sliceHeight;
      firstPage = false;
    }

    pdf.save(fileName);
  } finally {
    document.body.removeChild(container);
  }
}

// Datos en crudo del partido para llevarlos a Segundo Cerebro (noia-planificador)
// sin pasar por el PDF -- el PDF es una imagen rasterizada (sin texto real ni
// datos embebidos), así que un archivo aparte con los mismos números que ya
// calculamos aquí (goles, asistencias, tarjetas, minutos, convocatoria) es la
// única vía fiable para que esa app los lea automáticamente. Formato y campos
// fijados por lo que ya espera syncNpaMatchExport en noia-planificador/src/npaSync.js
// -- no añadir ni renombrar campos ahí sin tocar los dos lados a la vez.
function buildMatchJsonPayload(match, teamName) {
  return {
    formato: "npa-stats-partido",
    version: 1,
    equipo: teamName || "",
    partido: {
      date: match.date,
      rivalName: match.rivalName || "",
      teamGoals: match.teamGoals ?? 0,
      rivalScore: match.rivalScore ?? 0,
      halfLength: match.halfLength,
      venue: match.venue || "",
      startTime: match.startTime || "",
      players: match.players || [],
      goalEvents: match.goalEvents || [],
      convocados: match.convocados || null,
      reportGeneratedAt: match.reportGeneratedAt || new Date().toISOString(),
    },
  };
}

function downloadMatchDataJson(match, teamName, fileName) {
  const payload = buildMatchJsonPayload(match, teamName);
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

// Muestra el informe a pantalla completa DENTRO de la propia app -- una PWA
// instalada (sin barra de pestañas) no puede fiarse de window.open(): en
// modo standalone, la mayoría de navegadores lo ignoran o lo bloquean sin
// avisar, que es justo por lo que antes "no generaba nada" en la tablet.
// Desde aquí, "Imprimir" llama a window.print() (funciona igual instalada
// en la tablet), y "Exportar a PDF" descarga el archivo directamente --
// separado a propósito, porque en varias tablets el diálogo de impresión
// no deja guardar como PDF de forma sencilla.
/* Informe interactivo: los mismos datos del informe, con filtros de parte y
   jugador. Todo el cálculo está en informeFiltros.js / resumenPartes.js; aquí
   solo se pinta. El PDF/impresión siguen siendo el informe estático. */
function InformeInteractivo({ match }) {
  const [half, setHalf] = useState("all");
  const [playerId, setPlayerId] = useState(null);
  const [por40, setPor40] = useState(false);
  const [cmp, setCmp] = useState(null); // null = fuera de comparar; si no, hasta 2 claves
  const [graf, setGraf] = useState("goals");
  const [quinteto, setQuinteto] = useState(null);
  const partes = partesDe(match);
  const filtrado = useMemo(() => filtrarPartido(match, { half, playerId, quinteto }), [match, half, playerId, quinteto]);
  const quintetos = useMemo(() => quintetosPartido(match, half), [match, half]);
  const qSel = quinteto === null ? null : quintetos.find((q) => q.key === quinteto);
  const filas = useMemo(() => filasJugadores(match, half), [match, half]);
  const comp = cmp && cmp.length === 2 ? compararJugadores(filas, cmp[0], cmp[1]) : null;
  const sel = playerId === null ? null : filas.find((f) => f.key === playerId);
  const chip = (activo) => ({ border: "1px solid " + (activo ? "#C0202E" : "#cfd3d8"), background: activo ? "#C0202E" : "#fff", color: activo ? "#fff" : "#15181c", borderRadius: 999, padding: "6px 12px", fontSize: 12, fontWeight: 700, cursor: "pointer" });
  const th = { padding: "6px 6px", fontSize: 10, textAlign: "right", background: "#15181c", color: "#fff", position: "sticky", top: 0 };
  const td = { padding: "5px 6px", fontSize: 12, textAlign: "right", borderBottom: "1px solid #e3e5e8" };
  const hayFiltro = half !== "all" || playerId !== null || quinteto !== null;
  const goles = filtrado.goalEvents || [];
  return (
    <div style={{ fontFamily: "Arial, Helvetica, sans-serif", color: "#15181c", padding: 16, maxWidth: 900, margin: "0 auto", background: "#fff" }}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", marginBottom: 10 }}>
        <span style={{ fontSize: 11, fontWeight: 800, color: "#6b7280", textTransform: "uppercase" }}>Periodo</span>
        <button style={chip(half === "all")} onClick={() => setHalf("all")}>Partido completo</button>
        {partes.map((h) => <button key={h} style={chip(half === h)} onClick={() => setHalf(h)}>{halfName(h)}</button>)}
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", marginBottom: 14, minHeight: 30 }}>
        <span style={{ fontSize: 11, fontWeight: 800, color: "#6b7280", textTransform: "uppercase" }}>Filtros activos</span>
        {!hayFiltro && <span style={{ fontSize: 12, color: "#6b7280" }}>ninguno: se ve todo el partido</span>}
        {half !== "all" && <span style={chip(true)}>{halfName(half)}</span>}
        {sel && <span style={chip(true)}>#{sel.number} {sel.name}</span>}
        {quinteto !== null && <span style={chip(true)}>Quinteto: {qSel ? qSel.players.map((p) => p.number || p.name).join("-") : "sin goles en este periodo"}</span>}
        {hayFiltro && <button style={chip(false)} onClick={() => { setHalf("all"); setPlayerId(null); setQuinteto(null); }}>Restablecer</button>}
      </div>

      {quinteto === null ? <div dangerouslySetInnerHTML={{ __html: resumenPartesHtml(filtrado) }} /> : <div style={{ fontSize: 12, color: "#6b7280" }}>Con un quinteto elegido solo se filtran los goles: no hay minutos ni estadísticas por quinteto.</div>}
      {sel && <div style={{ fontSize: 11, color: "#6b7280", marginTop: 6 }}>Con un jugador seleccionado, los goles incluyen aquellos con él en pista o participando: es presencia, no causalidad.</div>}

      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", margin: "26px 0 8px" }}>
        <div style={{ fontSize: 13.5, fontWeight: 800, color: "#C0202E", textTransform: "uppercase" }}>Jugadores · toca una fila para filtrar</div>
        <span style={{ display: "flex", gap: 6 }}>
          <button style={chip(!!cmp)} onClick={() => { setCmp(cmp ? null : []); setPlayerId(null); }}>Comparar</button>
          <button style={chip(por40)} onClick={() => setPor40((v) => !v)}>{por40 ? "Por 40'" : "Totales"}</button>
        </span>
      </div>
      {por40 && <div style={{ fontSize: 11, color: "#6b7280", marginBottom: 6 }}>Tasa por 40' de juego. No se calcula con menos de 5' jugados.</div>}
      <div style={{ overflowX: "auto" }}>
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <thead><tr>
            <th style={{ ...th, textAlign: "left" }}>Jugador</th><th style={th}>Min</th>
            {INFORME_COLS.map(([k, l]) => <th key={k} style={th}>{l}</th>)}
          </tr></thead>
          <tbody>
            {filas.map((f) => (
              <tr key={f.key} onClick={() => (cmp ? setCmp(cmp.includes(f.key) ? cmp.filter((k) => k !== f.key) : [...cmp, f.key].slice(-2)) : setPlayerId(playerId === f.key ? null : f.key))}
                style={{ cursor: "pointer", background: (cmp ? cmp.includes(f.key) : playerId === f.key) ? "#fdecee" : "transparent", opacity: !cmp && playerId !== null && playerId !== f.key ? 0.55 : 1 }}>
                <td style={{ ...td, textAlign: "left", fontWeight: 700 }}>#{f.number} {f.name}</td>
                <td style={td}>{Math.floor(f.seconds / 60)}'</td>
                {INFORME_COLS.map(([k]) => <td key={k} style={td}>{por40 ? (f.por40 ? f.por40[k] : "—") : (f.stats[k] || 0)}</td>)}
              </tr>
            ))}
            {!filas.length && <tr><td colSpan={INFORME_COLS.length + 2} style={{ ...td, textAlign: "center", color: "#6b7280" }}>Sin actividad registrada en este periodo.</td></tr>}
          </tbody>
        </table>
      </div>

      <div style={{ fontSize: 13.5, fontWeight: 800, color: "#C0202E", textTransform: "uppercase", margin: "26px 0 8px" }}>Gráfico por jugador</div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 8 }}>
        {INFORME_COLS.map(([k, l]) => <button key={k} style={chip(graf === k)} onClick={() => setGraf(k)}>{l}</button>)}
      </div>
      {(() => {
        const { items, max } = serieBarras(filas, graf, por40);
        if (!items.length || !max) return <div style={{ fontSize: 12, color: "#6b7280" }}>Sin datos de esta estadística en este periodo{por40 ? " (o con menos de 5' jugados)" : ""}.</div>;
        return items.map((i) => (
          <div key={i.key} style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 4, fontSize: 12 }}>
            <div style={{ width: 130, flexShrink: 0, fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{i.label}</div>
            <div style={{ flex: 1, background: "#eef0f2", borderRadius: 4, height: 16 }}>
              <div style={{ width: (i.v / max * 100) + "%", background: "#C0202E", height: "100%", borderRadius: 4 }} />
            </div>
            <div style={{ width: 36, textAlign: "right" }}>{i.v}</div>
          </div>
        ));
      })()}
      <div style={{ fontSize: 11, color: "#6b7280", marginTop: 4 }}>Sigue el selector "Totales / Por 40'" y el periodo elegido.</div>

      {cmp && (
        <div style={{ marginTop: 18 }}>
          {!comp ? <div style={{ fontSize: 12, color: "#6b7280" }}>Toca dos jugadores de la tabla para compararlos ({cmp.length}/2).</div> : (
            <table style={{ width: "100%", borderCollapse: "collapse", maxWidth: 480 }}>
              <thead><tr><th style={{ ...th, textAlign: "left" }}> </th><th style={th}>#{comp.a.number} {comp.a.name}</th><th style={th}>#{comp.b.number} {comp.b.name}</th></tr></thead>
              <tbody>{comp.lineas.map((l) => {
                const m = (v, v40) => (por40 ? (v40 === null ? "—" : v40) : v);
                const x = m(l.a, l.a40), y = m(l.b, l.b40), num = typeof x === "number" && typeof y === "number";
                return (<tr key={l.k}><td style={{ ...td, textAlign: "left" }}>{(INFORME_COLS.find(([k]) => k === l.k) || [0, l.l])[1]}</td>
                  <td style={{ ...td, fontWeight: num && x > y ? 800 : 400 }}>{x}</td><td style={{ ...td, fontWeight: num && y > x ? 800 : 400 }}>{y}</td></tr>);
              })}</tbody>
            </table>
          )}
          <div style={{ fontSize: 11, color: "#6b7280", marginTop: 6 }}>Comparar minutos distintos engaña: usa "Por 40'" para igualar. Más no es siempre mejor (pérdidas, faltas).</div>
        </div>
      )}

      <div style={{ fontSize: 13.5, fontWeight: 800, color: "#C0202E", textTransform: "uppercase", margin: "26px 0 8px" }}>Quintetos · toca uno para filtrar los goles</div>
      {!quintetos.length && <div style={{ fontSize: 12, color: "#6b7280" }}>Sin goles con quinteto registrado en este periodo.</div>}
      {quintetos.map((q) => (
        <div key={q.key} onClick={() => setQuinteto(quinteto === q.key ? null : q.key)}
          style={{ display: "flex", justifyContent: "space-between", gap: 8, fontSize: 12, padding: "6px 8px", marginBottom: 4, borderRadius: 6, cursor: "pointer", border: "1px solid " + (quinteto === q.key ? "#C0202E" : "#e3e5e8"), background: quinteto === q.key ? "#fdecee" : "#fff" }}>
          <span>{q.players.map((p) => "#" + (p.number || "?") + " " + p.name).join(" · ")}</span>
          <b style={{ whiteSpace: "nowrap" }}>{q.favor}–{q.contra}{q.lowSample ? " *" : ""}</b>
        </div>
      ))}
      {quintetos.some((q) => q.lowSample) && <div style={{ fontSize: 11, color: "#6b7280" }}>* Menos de {QUINTET_LOW_SAMPLE} goles: dato anecdótico. Balance de goles a favor–en contra, no de minutos.</div>}

      <div style={{ fontSize: 13.5, fontWeight: 800, color: "#C0202E", textTransform: "uppercase", margin: "26px 0 8px" }}>Goles ({goles.length})</div>
      {goles.length === 0 && <div style={{ fontSize: 12, color: "#6b7280" }}>Ninguno con estos filtros.</div>}
      {goles.map((ev, i) => (
        <div key={ev.id || i} style={{ fontSize: 12, padding: "5px 8px", marginBottom: 4, borderRadius: 6, background: ev.type === "for" ? "#eaf7ef" : "#fdecee" }}>
          <b>{halfName(Number(ev.half) || 1)}</b> · {fmtClock(ev.remaining !== undefined ? ev.remaining : ev.seconds)} · {ev.phase || "—"} · {ev.type === "for" ? (ev.authorName || "Autogol del rival") : "Gol del rival"}
        </div>
      ))}
    </div>
  );
}

function MatchReportView({ html, title, fileName, matchData, teamName, onExportError, onClose }) {
  const [exporting, setExporting] = useState(false);
  const [explorando, setExplorando] = useState(false);
  const handleExportPdf = async () => {
    if (exporting) return;
    setExporting(true);
    try { await exportReportToPdf(html, fileName || "informe.pdf"); }
    catch (e) { if (onExportError) onExportError(); }
    setExporting(false);
  };
  const handleDownloadJson = () => {
    const jsonFileName = (fileName || "informe.pdf").replace(/\.pdf$/i, "") + "_datos.json";
    downloadMatchDataJson(matchData, teamName, jsonFileName);
  };
  return (
    <div className="match-report-view" style={{ position: "fixed", inset: 0, zIndex: 300, background: "#f2f2f2", overflowY: "auto" }}>
      <style>{`
        @media print {
          /* .match-report-view no es hija directa de <body> (va dentro de
             #root), así que ocultar "los demás hijos de body" no basta --
             hay que ocultar TODO por visibilidad y volver a mostrar solo
             esto, que es lo que de verdad no depende de dónde cuelga en el
             árbol. Sin este ajuste, "Guardar como PDF" salía en blanco. */
          body * { visibility: hidden !important; }
          .match-report-view, .match-report-view * { visibility: visible !important; }
          .match-report-view { position: absolute !important; top: 0; left: 0; width: 100%; background: #fff !important; }
          .match-report-view .report-toolbar { display: none !important; }
        }
      `}</style>
      <div className="report-toolbar" style={{ position: "sticky", top: 0, zIndex: 1, background: "#1a1a1a", color: "#fff", padding: "10px 14px", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, fontFamily: "Arial, Helvetica, sans-serif" }}>
        <span style={{ fontSize: 12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{title}</span>
        <div style={{ display: "flex", gap: 8, flexShrink: 0 }}>
          {matchData && (
            <button onClick={() => setExplorando((v) => !v)} style={{ background: explorando ? "#fff" : "transparent", color: explorando ? "#15181c" : "#fff", border: "1px solid rgba(255,255,255,0.35)", borderRadius: 6, padding: "8px 12px", fontSize: 12, fontWeight: 700, cursor: "pointer" }}>{explorando ? "Ver informe" : "Explorar datos"}</button>
          )}
          <button onClick={handleExportPdf} disabled={exporting} style={{ background: "#C0202E", color: "#fff", border: "none", borderRadius: 6, padding: "8px 12px", fontSize: 12, fontWeight: 700, cursor: exporting ? "default" : "pointer", opacity: exporting ? 0.7 : 1 }}>{exporting ? "Generando…" : "Exportar a PDF"}</button>
          {matchData && (
            <button onClick={handleDownloadJson} title="Datos en crudo del partido, para subirlos a Segundo Cerebro" style={{ background: "transparent", color: "#fff", border: "1px solid rgba(255,255,255,0.35)", borderRadius: 6, padding: "8px 12px", fontSize: 12, fontWeight: 700, cursor: "pointer" }}>Descargar datos (JSON)</button>
          )}
          <button onClick={() => window.print()} style={{ background: "transparent", color: "#fff", border: "1px solid rgba(255,255,255,0.35)", borderRadius: 6, padding: "8px 12px", fontSize: 12, fontWeight: 700, cursor: "pointer" }}>Imprimir</button>
          <button onClick={onClose} style={{ background: "transparent", color: "#fff", border: "1px solid rgba(255,255,255,0.35)", borderRadius: 6, padding: "8px 12px", fontSize: 12, fontWeight: 700, cursor: "pointer" }}>Cerrar</button>
        </div>
      </div>
      {explorando && matchData ? <InformeInteractivo match={matchData} /> : <div dangerouslySetInnerHTML={{ __html: html }} />}
    </div>
  );
}

/* Avatars ------------------------------------------------------------ */
function Avatar({ player, size = 44, onClick }) {
  if (player.photo) {
    return <img src={player.photo} alt="" onClick={onClick} style={{ width: size, height: size, borderRadius: "50%", objectFit: "cover", border: `2px solid ${T.line}`, flexShrink: 0, cursor: onClick ? "pointer" : "default" }} />;
  }
  return (
    <div onClick={onClick} style={{ width: size, height: size, borderRadius: "50%", background: T.surface3, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, border: `2px solid ${T.line}`, cursor: onClick ? "pointer" : "default" }}>
      <span className="oswald" style={{ fontSize: size * 0.38, fontWeight: 700, color: T.dim }}>{player.number}</span>
    </div>
  );
}

function EditableAvatar({ player, size = 48, onNewFile, onReframe, onRemove }) {
  const inputRef = useRef(null);
  const [dragOver, setDragOver] = useState(false);
  const handleDrop = (e) => {
    e.preventDefault(); e.stopPropagation(); setDragOver(false);
    const f = e.dataTransfer.files && e.dataTransfer.files[0];
    if (f && f.type.startsWith("image/")) onNewFile(f);
  };
  return (
    <div
      style={{ position: "relative", flexShrink: 0, borderRadius: "50%", outline: dragOver ? `3px solid ${T.red}` : "none", outlineOffset: 2 }}
      onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
      onDragLeave={() => setDragOver(false)}
      onDrop={handleDrop}
    >
      <Avatar player={player} size={size} onClick={player.photo ? onReframe : () => inputRef.current && inputRef.current.click()} />
      <button onClick={() => inputRef.current && inputRef.current.click()} style={{ position: "absolute", bottom: -2, right: -2, width: 20, height: 20, borderRadius: "50%", background: T.red, display: "flex", alignItems: "center", justifyContent: "center", border: `2px solid ${T.surface}`, cursor: "pointer" }} title="Elegir otra foto">
        <Camera size={10} color="#0A0A0A" />
      </button>
      {player.photo && (
        <button onClick={onRemove} style={{ position: "absolute", top: -4, left: -4, width: 18, height: 18, borderRadius: "50%", background: T.negative, display: "flex", alignItems: "center", justifyContent: "center", border: `2px solid ${T.surface}`, cursor: "pointer" }} title="Quitar foto">
          <X size={10} color="#0A0A0A" />
        </button>
      )}
      <input ref={inputRef} type="file" accept="image/*" style={{ display: "none" }} onChange={(e) => { onNewFile(e.target.files && e.target.files[0]); e.target.value = ""; }} />
    </div>
  );
}

/* square crest badge — used for both "own" and rival, always square so they line up */
function CrestAvatar({ crest, size = 44, onPick, onReframe, onRemove, shape = "square" }) {
  const inputRef = useRef(null);
  const [dragOver, setDragOver] = useState(false);
  const radius = shape === "circle" ? "50%" : 10;
  const handleDrop = (e) => {
    e.preventDefault(); e.stopPropagation(); setDragOver(false);
    const f = e.dataTransfer.files && e.dataTransfer.files[0];
    if (f && f.type.startsWith("image/")) onPick(f);
  };
  return (
    <div
      style={{ position: "relative", flexShrink: 0, borderRadius: radius, outline: dragOver ? `3px solid ${T.red}` : "none", outlineOffset: 2 }}
      onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
      onDragLeave={() => setDragOver(false)}
      onDrop={handleDrop}
    >
      <div onClick={crest ? onReframe : () => inputRef.current && inputRef.current.click()} style={{ width: size, height: size, borderRadius: radius, overflow: "hidden", background: T.surface3, display: "flex", alignItems: "center", justifyContent: "center", border: `2px solid ${T.line}`, cursor: "pointer" }} title={crest ? "Encuadrar escudo" : "Añadir escudo"}>
        {crest ? <img src={crest} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} /> : <Shield size={size * 0.5} color={T.red} />}
      </div>
      <button onClick={() => inputRef.current && inputRef.current.click()} style={{ position: "absolute", bottom: -4, right: -4, width: 16, height: 16, borderRadius: "50%", background: T.red, display: "flex", alignItems: "center", justifyContent: "center", border: `2px solid ${T.surface}`, cursor: "pointer" }} title="Elegir escudo">
        <Camera size={8} color="#0A0A0A" />
      </button>
      {crest && (
        <button onClick={onRemove} style={{ position: "absolute", top: -4, left: -4, width: 14, height: 14, borderRadius: "50%", background: T.negative, display: "flex", alignItems: "center", justifyContent: "center", border: `2px solid ${T.surface}`, cursor: "pointer" }} title="Quitar escudo">
          <X size={8} color="#0A0A0A" />
        </button>
      )}
      <input ref={inputRef} type="file" accept="image/*" style={{ display: "none" }} onChange={(e) => { onPick(e.target.files && e.target.files[0]); e.target.value = ""; }} />
    </div>
  );
}

/* Photo framer — native pointer listeners, re-attached once the image container actually mounts */
function PhotoCropEditor({ src, onCancel, onSave }) {
  const containerSize = 260;
  const outputSize = 320;
  const [natural, setNatural] = useState(null);
  const [zoom, setZoom] = useState(1.3);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const imgElRef = useRef(null);
  const boundsRef = useRef({ minX: 0, minY: 0 });
  const dragState = useRef({ dragging: false, lastX: 0, lastY: 0 });

  useEffect(() => {
    const img = new Image();
    img.onload = () => {
      imgElRef.current = img;
      const baseScale = containerSize / Math.min(img.naturalWidth, img.naturalHeight);
      const z = 1.3;
      const w = img.naturalWidth * baseScale * z, h = img.naturalHeight * baseScale * z;
      setNatural({ w: img.naturalWidth, h: img.naturalHeight });
      setZoom(z);
      setOffset({ x: -(w - containerSize) / 2, y: -(h - containerSize) / 2 });
    };
    img.src = src;
  }, [src]);

  const baseScale = natural ? containerSize / Math.min(natural.w, natural.h) : 1;
  const scale = baseScale * zoom;
  const dispW = natural ? natural.w * scale : 0;
  const dispH = natural ? natural.h * scale : 0;
  boundsRef.current = { minX: -(dispW - containerSize), minY: -(dispH - containerSize) };

  // Callback ref: React calls this the instant the draggable div is actually created in
  // the DOM (and again with null when it's removed). Uses unified Pointer Events with
  // setPointerCapture — one consistent event stream per finger/mouse, captured to this
  // element specifically, so there's no risk of touch and mouse events double-firing
  // on hybrid touchscreen devices (a common cause of "drag feels broken").
  const dragCleanupRef = useRef(null);
  const attachContainer = useCallback((node) => {
    if (dragCleanupRef.current) { dragCleanupRef.current(); dragCleanupRef.current = null; }
    if (!node) return;
    const down = (e) => {
      dragState.current = { dragging: true, lastX: e.clientX, lastY: e.clientY };
      try { node.setPointerCapture(e.pointerId); } catch (err) {}
    };
    const move = (e) => {
      if (!dragState.current.dragging) return;
      const dx = e.clientX - dragState.current.lastX, dy = e.clientY - dragState.current.lastY;
      dragState.current.lastX = e.clientX; dragState.current.lastY = e.clientY;
      const { minX, minY } = boundsRef.current;
      setOffset((o) => ({ x: clamp(o.x + dx, minX, 0), y: clamp(o.y + dy, minY, 0) }));
    };
    const up = (e) => {
      dragState.current.dragging = false;
      try { node.releasePointerCapture(e.pointerId); } catch (err) {}
    };
    node.addEventListener("pointerdown", down);
    node.addEventListener("pointermove", move);
    node.addEventListener("pointerup", up);
    node.addEventListener("pointercancel", up);
    dragCleanupRef.current = () => {
      node.removeEventListener("pointerdown", down);
      node.removeEventListener("pointermove", move);
      node.removeEventListener("pointerup", up);
      node.removeEventListener("pointercancel", up);
    };
  }, []);

  if (!natural) {
    return <div style={overlayStyle}><div style={{ ...modalCard, maxWidth: 320, textAlign: "center", color: T.dim }}>Cargando imagen…</div></div>;
  }

  const changeZoom = (val) => {
    const z = Number(val);
    setZoom(z);
    const s = baseScale * z;
    const w = natural.w * s, h = natural.h * s;
    setOffset((o) => ({ x: clamp(o.x, -(w - containerSize), 0), y: clamp(o.y, -(h - containerSize), 0) }));
  };

  const save = () => {
    const factor = outputSize / containerSize;
    const canvas = document.createElement("canvas");
    canvas.width = outputSize; canvas.height = outputSize;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(imgElRef.current, offset.x * factor, offset.y * factor, dispW * factor, dispH * factor);
    onSave(canvas.toDataURL("image/jpeg", 0.85));
  };

  return (
    <div style={overlayStyle} onClick={onCancel}>
      <div style={{ ...modalCard, maxWidth: 340, textAlign: "center" }} onClick={(e) => e.stopPropagation()} className="fadein">
        <div className="oswald" style={{ fontSize: 17, fontWeight: 600, marginBottom: 4 }}>Encuadrar foto</div>
        <div style={{ fontSize: 12, color: T.dim, marginBottom: 14 }}>Arrastra con el dedo para moverla</div>

        <div ref={attachContainer} style={{ width: containerSize, height: containerSize, borderRadius: "50%", overflow: "hidden", margin: "0 auto", position: "relative", background: T.surface3, border: `2px solid ${T.red}`, touchAction: "none", cursor: "grab", userSelect: "none" }}>
          <img src={src} alt="" draggable={false} style={{ position: "absolute", left: offset.x, top: offset.y, width: dispW, height: dispH, userSelect: "none", pointerEvents: "none" }} />
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 16, padding: "0 8px" }}>
          <ZoomIn size={16} color={T.dim} />
          <input type="range" min="1" max="3.5" step="0.01" value={zoom} onChange={(e) => changeZoom(e.target.value)} style={{ flex: 1, accentColor: T.red }} />
        </div>

        <div style={{ display: "flex", gap: 8, marginTop: 18 }}>
          <button onClick={onCancel} style={{ ...ghostBtn, flex: 1, justifyContent: "center" }}>Cancelar</button>
          <button onClick={save} style={{ ...bigBtn, flex: 1, justifyContent: "center", background: T.red, color: "#0A0A0A" }}><Check size={15} /> Guardar encuadre</button>
        </div>
      </div>
    </div>
  );
}

function EditableText({ value, onChange, onBlurCommit, className, style, placeholder }) {
  return (
    <input
      value={value}
      placeholder={placeholder}
      onChange={(e) => onChange(e.target.value)}
      onBlur={onBlurCommit}
      className={className}
      style={{ background: "transparent", border: "none", borderBottom: "1px dashed transparent", outline: "none", padding: 0, ...style }}
      onFocus={(e) => (e.target.style.borderBottom = `1px dashed ${T.dim}`)}
    />
  );
}

/* ==================================================================== */

/* Primera vez (o sin equipos): no hay equipo predeterminado, hay que crearlo. */
function FirstTeamScreen({ onCreate }) {
  const [name, setName] = useState("");
  const [subtitle, setSubtitle] = useState("");
  const [busy, setBusy] = useState(false);
  const ok = name.trim().length > 0 && !busy;
  const input = { width: "100%", background: T.surface2, border: `1px solid ${T.line}`, borderRadius: 8, color: T.text, padding: "10px 12px", fontSize: 15, boxSizing: "border-box" };
  return (
    <div style={{ background: T.bg, color: T.text, minHeight: "100dvh", display: "flex", alignItems: "center", justifyContent: "center", fontFamily: "Inter, sans-serif", padding: 20 }}>
      <form onSubmit={async (e) => { e.preventDefault(); if (!ok) return; setBusy(true); await onCreate(name.trim(), subtitle.trim()); }} style={{ width: "100%", maxWidth: 380, display: "grid", gap: 12 }}>
        <div className="oswald" style={{ fontSize: 24, fontWeight: 600, letterSpacing: 0.5 }}>Crea tu primer equipo</div>
        <div style={{ fontSize: 13, color: T.dim }}>Todavía no hay ningún equipo en este dispositivo. Ponle nombre para empezar; podrás añadir el escudo y la plantilla después.</div>
        <label style={{ fontSize: 12, color: T.dim }}>Nombre del equipo<input autoFocus value={name} maxLength={60} onChange={(e) => setName(e.target.value)} style={{ ...input, marginTop: 4 }} /></label>
        <label style={{ fontSize: 12, color: T.dim }}>Competición o categoría (opcional)<input value={subtitle} maxLength={60} onChange={(e) => setSubtitle(e.target.value)} style={{ ...input, marginTop: 4 }} /></label>
        <button type="submit" disabled={!ok} style={{ background: ok ? T.red : T.surface3, color: "#fff", border: "none", borderRadius: 8, padding: "12px 14px", fontSize: 15, fontWeight: 600, cursor: ok ? "pointer" : "default" }}>Crear equipo</button>
      </form>
    </div>
  );
}

const newTeam = (name) => ({ id: `team-${Date.now()}-${Math.floor(Math.random() * 1000)}`, name: name || "Nuevo equipo", subtitle: "", crest: null });

const isStandaloneApp = () => {
  try {
    return window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
  } catch (e) { return false; }
};

/* true en pantallas de movil (< 600 px). Se usa para compactar la pantalla de
   partido: en 390 px la cabecera ocupaba ~660 px y la primera tarjeta de
   jugador quedaba fuera de la pantalla. La tablet no cambia. */
function useIsNarrow(maxWidth = 600) {
  const query = `(max-width: ${maxWidth}px)`;
  const read = () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(query).matches;
  const [narrow, setNarrow] = useState(read);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return undefined;
    const mq = window.matchMedia(query);
    const onChange = () => setNarrow(mq.matches);
    onChange();
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [query]);
  return narrow;
}

export default function App() {
  const [view, setView] = useState("inicio");
  const [loading, setLoading] = useState(true);
  const [teams, setTeams] = useState([]);
  const [activeTeamId, setActiveTeamId] = useState(null);
  const [teamManagerOpen, setTeamManagerOpen] = useState(false);

  const [players, setPlayers] = useState([]);
  const [onCourt, setOnCourt] = useState([]);
  // Cada accion y cada segundo se anotan en la parte en la que ocurren:
  // { 1: { jugadorId: stats }, 2: { ... } }. El total del partido se calcula
  // sumando las partes, mas abajo.
  const [statsByHalf, setStatsByHalf] = useState({});
  // Foto del partido justo antes de pulsar "Empezar 2ª parte" (o prórroga), para
  // poder deshacerlo si se pulsó sin querer. Solo en memoria.
  const [halfUndo, setHalfUndo] = useState(null);
  // Tiempos muertos pedidos: { id, team: "for" | "against", half, remaining }.
  const [timeouts, setTimeouts] = useState([]);
  const [undoStack, setUndoStack] = useState([]); // registros que "Deshacer" puede quitar, del más antiguo al más reciente
  // Cada entrada y salida de la pista de cada jugador, ya cerrada: quién,
  // en qué parte, desde qué marca del reloj hasta cuál. Lo abierto ahora
  // mismo vive aparte, en `stintsRef` (ver más abajo).
  const [rotations, setRotations] = useState([]);
  const [running, setRunning] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [half, setHalf] = useState(1);
  const [halfLength, setHalfLength] = useState(20);
  const [rivalName, setRivalName] = useState("Rival");
  const [venue, setVenue] = useState("");
  const [matchStartTime, setMatchStartTime] = useState(null);
  const [rivalScore, setRivalScore] = useState(0);
  const [rivalCrest, setRivalCrest] = useState(null);
  // Faltas acumuladas de cada equipo, por parte (se resetean solas al
  // cambiar de parte porque se leen siempre con la parte actual como clave).
  // Las propias suman solas con cada "Falta cometida"; las del rival, con
  // cada "Falta recibida" (recibirla es que la cometió el rival). Las dos
  // también se pueden ajustar a mano.
  const [teamFouls, setTeamFouls] = useState({});
  const [rivalTeamFouls, setRivalTeamFouls] = useState({});
  const [statPlayer, setStatPlayer] = useState(null);
  const [lastEvent, setLastEvent] = useState(null);
  const [savedMatches, setSavedMatches] = useState([]);
  const [toast, setToast] = useState(null);
  const [confirmEnd, setConfirmEnd] = useState(false);
  const [confirmDeleteMatch, setConfirmDeleteMatch] = useState(null); // partido guardado a punto de borrarse
  const [reportMetaFor, setReportMetaFor] = useState(null); // partido guardado para el que se están pidiendo los datos del informe
  const [viewingReport, setViewingReport] = useState(null); // { html, title } del informe que se está mostrando
  const [editingGoal, setEditingGoal] = useState(null); // gol del partido en curso que se está corrigiendo
  const [editingAction, setEditingAction] = useState(null); // acción (entrada de la pila) que se está corrigiendo
  const [editingSavedGoal, setEditingSavedGoal] = useState(null); // { match, event } de un partido ya guardado, en el Historial
  const [pendingAction, setPendingAction] = useState(null); // { key, label } | null
  const [actionsPopoverOpen, setActionsPopoverOpen] = useState(false);
  const [cardsPopoverOpen, setCardsPopoverOpen] = useState(false);
  const [subPickerFor, setSubPickerFor] = useState(null); // bench player object awaiting a substitution choice
  const [goalkeeperSwapFor, setGoalkeeperSwapFor] = useState(null); // portero en pista esperando a quien lo releva
  const [keeperRedPrompt, setKeeperRedPrompt] = useState(false); // el portero en pista acaba de ser expulsado: hay que elegir quién para
  // A quién se ha elegido a propósito para el puesto de portero, con el
  // selector dedicado — manda sobre la detección automática (que solo mira
  // quién de plantilla es portero), porque si hay más de un portero en la
  // plantilla la automática podría no ser la persona que se acaba de elegir.
  // Null hasta el primer cambio de portero; se limpia solo si ese jugador
  // deja la pista.
  const [chosenGoalkeeperId, setChosenGoalkeeperId] = useState(null);
  const [goalWizard, setGoalWizard] = useState(null); // { type, authorId, authorName, phase, assistId, assistName, assistChosen, zone } — mid-flow goal registration
  // Cada roja (directa o por doble amarilla) añade una entrada aquí: 2
  // minutos de juego con uno menos, o hasta que el rival marque — lo que
  // pase antes. Simplificado a la parte en la que se pitó: si cambia la
  // parte antes de cumplirse, se da por resuelta (un caso raro de por sí).
  const [shortHandedRestrictions, setShortHandedRestrictions] = useState([]);
  // Lo mismo que arriba pero para expulsiones del RIVAL: nos deja jugar con
  // superioridad 2 minutos de juego o hasta que marquemos, lo que pase antes.
  const [rivalShortHandedRestrictions, setRivalShortHandedRestrictions] = useState([]);
  const [convocados, setConvocados] = useState(null); // null = not set yet (show everyone); array of player ids once chosen
  const [convocatoriaMode, setConvocatoriaMode] = useState(null); // 'nuevo' | 'editar' | null
  const [goalEvents, setGoalEvents] = useState([]); // additive historical log: every goal with author/phase/on-court snapshot
  const [lastGoalEvent, setLastGoalEvent] = useState(null); // { id, type, authorId } of the most recent goal, for "Deshacer"
  // Cada falta (cometida o recibida) y cada tarjeta, con el minuto exacto en
  // que se marcó — igual que los goles, para poder repasar después a qué
  // minuto pasó cada cosa.
  const [disciplineEvents, setDisciplineEvents] = useState([]);
  // Asistente de tres pasos para pérdidas, recuperaciones y tiros: acción →
  // jugador → zona del campo. { key, label, playerId, playerName } | null.
  const [zonedActionWizard, setZonedActionWizard] = useState(null);
  const [zonedEvents, setZonedEvents] = useState([]); // cada una con jugador, zona y minuto
  const [isFullscreen, setIsFullscreen] = useState(false);
  const narrow = useIsNarrow();
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [cropTarget, setCropTarget] = useState(null); // { kind: 'player'|'teamCrest'|'rivalCrest', id, src }
  const [pendingDrafts, setPendingDrafts] = useState(null); // { match?, training? } sesiones sin cerrar encontradas al abrir
  const [backupOpen, setBackupOpen] = useState(false);
  // Cuándo se hizo la última copia de seguridad (para el aviso de Inicio). No
  // viaja dentro de la propia copia: es una marca de ESTE dispositivo.
  const [lastBackupAt, setLastBackupAt] = useState(null);
  useEffect(() => {
    let alive = true;
    storage.get("lastBackupAt").then((r) => { if (alive && r && typeof r.value === "string") setLastBackupAt(r.value); }).catch(() => {});
    return () => { alive = false; };
  }, []);
  const markBackupDone = () => {
    const iso = new Date().toISOString();
    setLastBackupAt(iso);
    storage.set("lastBackupAt", iso).catch(() => {});
  };
  const [confirmRemovePlayer, setConfirmRemovePlayer] = useState(null); // jugador a punto de quitarse de la plantilla
  const [confirmRemoveTeam, setConfirmRemoveTeam] = useState(null); // equipo a punto de borrarse con todos sus datos
  const [installPrompt, setInstallPrompt] = useState(null);
  const [updateReady, setUpdateReady] = useState(false);
  const [standalone] = useState(isStandaloneApp);

  const [trainingRunning, setTrainingRunning] = useState(false);
  const [trainingSeconds, setTrainingSeconds] = useState(0);
  const [trainingActive, setTrainingActive] = useState([]);
  const [trainingStats, setTrainingStats] = useState({});
  const [savedTrainings, setSavedTrainings] = useState([]);
  const [confirmEndTraining, setConfirmEndTraining] = useState(false);
  const [historySubTab, setHistorySubTab] = useState("partidos");

  const toastTimer = useRef(null);

  // Totales del partido = suma de las partes. Una sola fuente de verdad, para
  // que el desglose y el total no puedan discrepar.
  const stats = useMemo(() => sumHalves(statsByHalf, players), [statsByHalf, players]);

  const activeTeam = teams.find((t) => t.id === activeTeamId) || { id: null, name: "Mi equipo", subtitle: "", crest: null };

  // Quién ocupa el puesto de portero en pista ahora mismo. Si ya se ha
  // elegido a propósito con el selector dedicado, es ese — manda sobre la
  // detección automática, para que un segundo portero de plantilla que siga
  // en pista por lo que sea no le "robe" el puesto a quien se acaba de
  // elegir. Solo cuando todavía no se ha tocado nada (arranque del partido)
  // se recurre a detectar automáticamente qué portero de plantilla hay en
  // pista. De aquí sale el "anclado" (no se puede sacar con un toque normal)
  // y a quién se apunta la parada automáticamente.
  const chosenKeeperOnCourt = chosenGoalkeeperId && onCourt.includes(chosenGoalkeeperId) ? chosenGoalkeeperId : null;
  const rosterGoalkeeperOnCourtId = onCourt.find((id) => { const p = players.find((pp) => pp.id === id); return p && p.isGK; }) || null;
  const keeperOnCourtId = chosenKeeperOnCourt || rosterGoalkeeperOnCourtId;
  // La etiqueta "portero-jugador" solo aparece cuando quien ocupa el puesto
  // no es portero de plantilla — da igual si llegó ahí por elección explícita
  // o (caso raro) porque es el único portero que queda en pista.
  const isActingKeeper = !!keeperOnCourtId && !(players.find((p) => p.id === keeperOnCourtId) || {}).isGK;

  const showToast = useCallback((msg) => {
    setToast(msg);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 1800);
  }, []);

  /* ---------------------------------------------------------------- */
  /* RELOJ                                                             */
  /*                                                                   */
  /* El tiempo no se cuenta sumando "un segundo por cada tic": los     */
  /* navegadores de tablet frenan o congelan los temporizadores cuando */
  /* la pantalla se apaga o se cambia de app, y así los minutos        */
  /* jugados salían cortos. Aquí cada actualización mira el reloj real */
  /* del sistema y reparte los segundos que hayan pasado de verdad,    */
  /* aunque hayan sido 40 de golpe al volver a la app.                 */
  /*                                                                   */
  /* Además, al vivir el contador en refs y no en las dependencias del */
  /* efecto, cambiar el quinteto ya no reinicia el intervalo — que era */
  /* lo que hacía perder hasta un segundo en cada sustitución.         */
  /* ---------------------------------------------------------------- */
  const runningRef = useRef(false);
  const onCourtRef = useRef([]);
  const secondsRef = useRef(0);
  const halfLenRef = useRef(20);
  const halfRef = useRef(1); // parte en curso: a ella se imputan segundos y acciones
  const anchorRef = useRef(null); // instante real del último reparto de tiempo

  const trainingRunningRef = useRef(false);
  const trainingActiveRef = useRef([]);
  const trainingAnchorRef = useRef(null);

  useEffect(() => { onCourtRef.current = onCourt; }, [onCourt]);
  useEffect(() => { secondsRef.current = seconds; }, [seconds]);
  useEffect(() => { halfLenRef.current = halfLength; }, [halfLength]);
  useEffect(() => { halfRef.current = half; }, [half]);
  useEffect(() => { runningRef.current = running; }, [running]);
  useEffect(() => { trainingActiveRef.current = trainingActive; }, [trainingActive]);
  useEffect(() => { trainingRunningRef.current = trainingRunning; }, [trainingRunning]);

  /* ---------------------------------------------------------------- */
  /* ROTACIONES                                                         */
  /*                                                                    */
  /* Cada vez que un jugador entra o sale de la pista se abre o cierra  */
  /* una "rotación": desde qué marca del reloj hasta cuál estuvo en     */
  /* pista de un tirón. Se guarda en tiempo restante (el mismo que se   */
  /* ve en el reloj grande), igual que ya se hace con los goles, para   */
  /* que quede fijado tal y como se vio en su momento.                  */
  /* ---------------------------------------------------------------- */
  const stintsRef = useRef(new Map()); // en pista ahora mismo: id -> { half, startRemaining }
  const rotationsRef = useRef([]); // espejo síncrono de `rotations`, para leerlo sin esperar al re-render

  // La prórroga dura 3 min por parte, no lo que dure una parte reglamentaria.
  const currentRemaining = () => Math.max(0, halfMinutesFor(halfRef.current, halfLenRef.current) * 60 - secondsRef.current);

  const openStint = (playerId, halfNum) => {
    stintsRef.current.set(playerId, { half: halfNum, startRemaining: currentRemaining() });
  };

  // Idempotente a propósito: si ya no hay una rotación abierta para este
  // jugador, no hace nada — así un reintento (p. ej. al reintentar guardar el
  // partido tras un fallo) nunca duplica ni corrompe el historial.
  const closeStint = (playerId) => {
    const st = stintsRef.current.get(playerId);
    if (!st) return;
    stintsRef.current.delete(playerId);
    const endRemaining = currentRemaining();
    const durationSeconds = Math.max(0, st.startRemaining - endRemaining);
    if (durationSeconds <= 0) return; // toque accidental en el mismo segundo: no deja rastro
    const player = players.find((p) => p.id === playerId);
    const next = [...rotationsRef.current, {
      id: `rot-${playerId}-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      playerId, playerName: player ? player.name : "?", playerNumber: player ? player.number : "?",
      half: st.half, startRemaining: st.startRemaining, endRemaining, durationSeconds,
    }];
    rotationsRef.current = next;
    setRotations(next);
  };

  // Punto de partida limpio: partido nuevo o cambio de media parte. Sustituye
  // el mapa de rotaciones abiertas por una nueva, una por cada jugador que
  // empieza en pista.
  const openStintsForCourt = (ids, halfNum) => {
    stintsRef.current = new Map();
    (ids || []).forEach((id) => openStint(id, halfNum));
  };

  // Reparte el tiempo transcurrido desde el último reparto entre el reloj del
  // partido y los jugadores que estaban en pista durante ese intervalo.
  const commitTime = useCallback(() => {
    const now = Date.now();
    if (!runningRef.current || anchorRef.current == null) { anchorRef.current = now; return; }
    const whole = Math.floor((now - anchorRef.current) / 1000);
    if (whole <= 0) return;
    anchorRef.current += whole * 1000; // conserva la fracción de segundo sobrante

    const total = Math.max(1, halfMinutesFor(halfRef.current, halfLenRef.current) * 60);
    const allowed = Math.max(0, Math.min(whole, total - secondsRef.current));

    if (allowed > 0) {
      secondsRef.current += allowed;
      setSeconds(secondsRef.current);
      const ids = onCourtRef.current;
      if (ids.length) {
        const h = halfRef.current;
        setStatsByHalf((prev) => {
          const halfMap = { ...(prev[h] || {}) };
          ids.forEach((id) => {
            const cur = halfMap[id] || emptyStats();
            halfMap[id] = { ...cur, seconds: cur.seconds + allowed };
          });
          return { ...prev, [h]: halfMap };
        });
      }
    }

    if (secondsRef.current >= total) {
      runningRef.current = false;
      anchorRef.current = null;
      setRunning(false);
      showToast("Fin de la parte");
    }
  }, [showToast]);

  // Único punto donde arranca o para el reloj: siempre liquida antes lo que
  // llevaba corrido, para que ni un segundo se quede sin asignar.
  const setClockRunning = useCallback((next) => {
    commitTime();
    runningRef.current = next;
    anchorRef.current = next ? Date.now() : null;
    setRunning(next);
  }, [commitTime]);

  const commitTrainingTime = useCallback(() => {
    const now = Date.now();
    if (!trainingRunningRef.current || trainingAnchorRef.current == null) { trainingAnchorRef.current = now; return; }
    const whole = Math.floor((now - trainingAnchorRef.current) / 1000);
    if (whole <= 0) return;
    trainingAnchorRef.current += whole * 1000;
    setTrainingSeconds((s) => s + whole);
    const ids = trainingActiveRef.current;
    if (ids.length) {
      setTrainingStats((prev) => {
        const next = { ...prev };
        ids.forEach((id) => {
          const cur = next[id] || { seconds: 0 };
          next[id] = { seconds: cur.seconds + whole };
        });
        return next;
      });
    }
  }, []);

  const setTrainingClockRunning = useCallback((next) => {
    commitTrainingTime();
    trainingRunningRef.current = next;
    trainingAnchorRef.current = next ? Date.now() : null;
    setTrainingRunning(next);
  }, [commitTrainingTime]);

  useEffect(() => {
    if (!running) return;
    const id = setInterval(commitTime, 500);
    return () => clearInterval(id);
  }, [running, commitTime]);

  useEffect(() => {
    if (!trainingRunning) return;
    const id = setInterval(commitTrainingTime, 500);
    return () => clearInterval(id);
  }, [trainingRunning, commitTrainingTime]);

  /* ---------------------------------------------------------------- */
  /* GUARDADO DEL PARTIDO EN CURSO                                     */
  /*                                                                   */
  /* Antes, si se recargaba la página o el navegador cerraba la pestaña*/
  /* para liberar memoria, se perdía el partido entero. Ahora hay una  */
  /* copia continua en el dispositivo: cada 5 s, y de inmediato cada   */
  /* vez que la app pasa a segundo plano o se cierra.                  */
  /* ---------------------------------------------------------------- */
  const matchInProgress =
    convocados !== null || seconds > 0 || rivalScore > 0 || goalEvents.length > 0;
  const trainingInProgress = trainingSeconds > 0;

  const draftRef = useRef({ match: null, training: null, teamId: null });
  draftRef.current = {
    teamId: activeTeamId,
    match: matchInProgress
      ? {
          v: DRAFT_VERSION, savedAt: new Date().toISOString(),
          seconds, half, halfLength, rivalName, rivalScore, rivalCrest, venue, matchStartTime,
          teamFouls, rivalTeamFouls, onCourt, convocados, goalEvents, disciplineEvents, zonedEvents, statsByHalf,
          rotations, openStints: [...stintsRef.current.entries()], chosenGoalkeeperId, shortHandedRestrictions,
          rivalShortHandedRestrictions, timeouts,
        }
      : null,
    training: trainingInProgress
      ? { v: DRAFT_VERSION, savedAt: new Date().toISOString(), trainingSeconds, trainingActive, trainingStats }
      : null,
  };

  // Se congela mientras se cambia de equipo o se cierra un partido: en esos
  // instantes el estado en pantalla y el equipo activo pueden no corresponderse,
  // y un guardado automatico ahi dejaria un borrador falso.
  const autosaveSuspended = useRef(false);

  const saveDraftNow = useCallback(async () => {
    if (autosaveSuspended.current) return;
    const { teamId, match, training } = draftRef.current;
    if (!teamId) return;
    try {
      if (match) await storage.set(matchDraftKey(teamId), JSON.stringify(match));
      if (training) await storage.set(trainingDraftKey(teamId), JSON.stringify(training));
    } catch (e) { /* sin espacio o almacenamiento bloqueado: se reintenta en 5 s */ }
  }, []);

  const clearMatchDraft = useCallback(async (teamId) => {
    try { await storage.del(matchDraftKey(teamId)); } catch (e) {}
  }, []);
  const clearTrainingDraft = useCallback(async (teamId) => {
    try { await storage.del(trainingDraftKey(teamId)); } catch (e) {}
  }, []);

  useEffect(() => {
    if (loading) return;
    const id = setInterval(() => { saveDraftNow(); }, 5000);
    return () => clearInterval(id);
  }, [loading, saveDraftNow]);

  // Al minimizar, bloquear la tablet o cerrar la app: cerrar el reloj y guardar
  // al instante. `pagehide` es el único evento fiable para esto en iOS.
  useEffect(() => {
    const onHide = () => {
      commitTime();
      commitTrainingTime();
      saveDraftNow();
    };
    const onVisibility = () => {
      commitTime();
      commitTrainingTime();
      if (document.visibilityState === "hidden") saveDraftNow();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onHide);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onHide);
    };
  }, [commitTime, commitTrainingTime, saveDraftNow]);

  /* ---- instalación y actualizaciones de la PWA ---- */
  const updateReadyRef = useRef(false);
  useEffect(() => { updateReadyRef.current = updateReady; }, [updateReady]);
  useEffect(() => {
    const onPrompt = (e) => { e.preventDefault(); setInstallPrompt(e); };
    const onUpdate = () => setUpdateReady(true);
    const onInstalled = () => { setInstallPrompt(null); showToast("App instalada — ya funciona sin conexión"); };
    if (window.__npaUpdateReady) setUpdateReady(true);
    window.addEventListener("beforeinstallprompt", onPrompt);
    window.addEventListener("npa:update-ready", onUpdate);
    window.addEventListener("appinstalled", onInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", onPrompt);
      window.removeEventListener("npa:update-ready", onUpdate);
      window.removeEventListener("appinstalled", onInstalled);
    };
  }, [showToast]);

  const doInstall = async () => {
    if (!installPrompt) return;
    installPrompt.prompt();
    try { await installPrompt.userChoice; } catch (e) {}
    setInstallPrompt(null);
  };

  // Solo se aplica desde Inicio y con el reloj parado: nunca en mitad de un partido.
  const applyUpdate = () => {
    if (running || trainingRunning) { showToast("Para el reloj antes de actualizar"); return; }
    saveDraftNow().finally(() => window.dispatchEvent(new CustomEvent("npa:apply-update")));
  };

  // La comprobación automática solo salta al volver a primer plano o cada
  // hora (ver main.jsx) -- una app instalada que se queda abierta puede
  // tardar en enterarse. Este botón fuerza la comprobación ahora mismo, sin
  // esperar a nada.
  const checkForUpdateNow = () => {
    window.dispatchEvent(new CustomEvent("npa:check-update"));
    showToast("Buscando actualización…");
    setTimeout(() => {
      if (!updateReadyRef.current) showToast(`Ya tienes la última versión (${__APP_VERSION__})`);
    }, 3000);
  };

  // Keep our fullscreen state in sync if the person exits via Esc / browser chrome.
  useEffect(() => {
    const handler = () => setIsFullscreen(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", handler);
    return () => document.removeEventListener("fullscreenchange", handler);
  }, []);

  const iosTipShown = useRef(false);
  const toggleFullscreen = async () => {
    // Instalada en la pantalla de inicio, la app ya se abre sin barra del
    // navegador. Este botón solo aporta algo mientras se use desde el navegador:
    // estira el diseño a toda la pantalla disponible.
    const turningOn = !isFullscreen;
    setIsFullscreen(turningOn);
    if (turningOn && !standalone && !iosTipShown.current && /iPad|iPhone/.test(navigator.userAgent || "")) {
      iosTipShown.current = true;
      showToast("Para quitar también la barra de Safari: Compartir → Añadir a pantalla de inicio");
    }
    try {
      if (!document.fullscreenElement) await document.documentElement.requestFullscreen();
      else if (document.exitFullscreen) await document.exitFullscreen();
    } catch (e) { /* no disponible en este navegador — el diseño ampliado sigue aplicándose */ }
  };

  const persistTeams = useCallback(async (list) => {
    try { await storage.set("teams", JSON.stringify(list)); } catch (e) {}
  }, []);

  const loadRosterFor = useCallback(async (teamId) => {
    let list = null;
    try {
      const r = await storage.get(`roster:${teamId}`);
      if (r && r.value) { const parsed = JSON.parse(r.value); if (Array.isArray(parsed) && parsed.length) list = parsed; }
    } catch (e) {}
    if (!list) list = defaultRoster();
    setPlayers(list);
    const startingFive = pickStartingFive(list.map((p) => p.id), list);
    setOnCourt(startingFive);
    onCourtRef.current = startingFive;
    setStatsByHalf({});
    // Escrito directo sobre los refs (no vía openStintsForCourt) porque esta
    // función va envuelta en useCallback con dependencias fijas: los refs son
    // estables pase lo que pase, una función capturada en un cierre viejo no.
    const fullRemaining = Math.max(0, halfLenRef.current * 60 - secondsRef.current);
    stintsRef.current = new Map(startingFive.map((id) => [id, { half: 1, startRemaining: fullRemaining }]));
    rotationsRef.current = [];
    setRotations([]);
    setChosenGoalkeeperId(null);
    setTrainingActive(list.map((p) => p.id));
    const ts = {}; list.forEach((p) => (ts[p.id] = { seconds: 0 }));
    setTrainingStats(ts);
    return list;
  }, []);

  const loadHistoryFor = useCallback(async (teamId) => {
    try {
      const list = await storage.list(`matches:${teamId}:`);
      if (!list || !list.keys) return setSavedMatches([]);
      const items = [];
      for (const key of list.keys) {
        try { const r = await storage.get(key); if (r && r.value) items.push(JSON.parse(r.value)); } catch (e) {}
      }
      items.sort((a, b) => new Date(b.date) - new Date(a.date));
      setSavedMatches(items);
    } catch (e) { setSavedMatches([]); }
  }, []);

  const deleteMatch = async (date) => {
    const movido = await aPapelera(storage, `matches:${activeTeamId}:${date}`).catch(() => false);
    setConfirmDeleteMatch(null);
    showToast(movido ? "Partido movido a la papelera" : "No se pudo borrar el partido");
    loadHistoryFor(activeTeamId);
  };

  // Guarda los datos de cabecera del informe (ciudad, pabellón, competición,
  // horas, observaciones, rival) en el propio partido guardado -- así, si se
  // vuelve a generar más adelante, no hay que volver a rellenarlos -- y
  // entonces lo muestra a pantalla completa dentro de la propia app. También
  // guarda el HTML completo ya generado (reportHtml/reportGeneratedAt) en el
  // partido: viaja tal cual dentro del export de "Copia de seguridad" ya
  // existente (buildBackup copia cada clave entera, sin filtrar campos), así
  // que Segundo Cerebro puede recogerlo la próxima vez que se sincronice sin
  // que aquí haga falta ningún export/endpoint nuevo.
  const generateReport = (patch) => {
    const updated = { ...reportMetaFor, ...patch };
    const html = buildMatchReportHtml(updated, activeTeam.name, players, activeTeam.crest);
    const fileName = `${sanitizeFileName(activeTeam.name) || "equipo"}_${dateLabelOf(updated.date)}_vs_${sanitizeFileName(updated.rivalName) || "rival"}_informe.pdf`;
    const reportGeneratedAt = new Date().toISOString();
    setViewingReport({ html, title: matchReportTitle(updated, activeTeam.name), fileName, matchData: { ...updated, reportGeneratedAt }, teamName: activeTeam.name });
    const toSave = { ...updated, reportHtml: html, reportGeneratedAt };
    storage.set(`matches:${activeTeamId}:${updated.date}`, JSON.stringify(toSave)).catch(() => {});
    loadHistoryFor(activeTeamId);
    setReportMetaFor(null);
  };

  const loadTrainingHistoryFor = useCallback(async (teamId) => {
    try {
      const list = await storage.list(`trainings:${teamId}:`);
      if (!list || !list.keys) return setSavedTrainings([]);
      const items = [];
      for (const key of list.keys) {
        try { const r = await storage.get(key); if (r && r.value) items.push(JSON.parse(r.value)); } catch (e) {}
      }
      items.sort((a, b) => new Date(b.date) - new Date(a.date));
      setSavedTrainings(items);
    } catch (e) { setSavedTrainings([]); }
  }, []);

  const checkDraftsFor = useCallback(async (teamId) => {
    const found = {};
    try { const r = await storage.get(matchDraftKey(teamId)); if (r && r.value) found.match = JSON.parse(r.value); } catch (e) {}
    try { const r = await storage.get(trainingDraftKey(teamId)); if (r && r.value) found.training = JSON.parse(r.value); } catch (e) {}
    setPendingDrafts(found.match || found.training ? found : null);
  }, []);

  // Loads whatever is already stored — never deletes or overwrites existing teams,
  // rosters, or history. A default team is only created the very first time this app is
  // ever opened with nothing saved yet (an empty "teams" list), never afterwards.
  const bootedRef = useRef(false);
  useEffect(() => {
    if (bootedRef.current) return; // React 18/19 monta dos veces en desarrollo
    bootedRef.current = true;
    (async () => {
      requestPersistence();

      let teamsList = null;
      try {
        const t = await storage.get("teams");
        if (t && t.value) { const parsed = JSON.parse(t.value); if (Array.isArray(parsed) && parsed.length) teamsList = parsed; }
      } catch (e) {}

      // Sin equipos guardados NO se crea ninguno: se muestra la pantalla «Crea tu primer equipo».
      if (!teamsList) { setTeams([]); setActiveTeamId(null); setLoading(false); return; }

      let activeId = null;
      try {
        const a = await storage.get("activeTeamId");
        if (a && a.value && teamsList.some((t) => t.id === a.value)) activeId = a.value;
      } catch (e) {}
      if (!activeId) activeId = teamsList[0].id;

      setTeams(teamsList);
      setActiveTeamId(activeId);
      try { await storage.set("activeTeamId", activeId); } catch (e) {}

      await loadRosterFor(activeId);
      await loadHistoryFor(activeId);
      await loadTrainingHistoryFor(activeId);
      await checkDraftsFor(activeId);
      setLoading(false);
    })();
  }, [persistTeams, loadRosterFor, loadHistoryFor, loadTrainingHistoryFor, checkDraftsFor]);

  /* ---- retomar o descartar una sesión sin cerrar ---- */
  const resumeMatchDraft = (d) => {
    setClockRunning(false);
    secondsRef.current = d.seconds || 0;
    setSeconds(d.seconds || 0);
    setHalf(d.half || 1);
    halfRef.current = d.half || 1;
    halfLenRef.current = d.halfLength || 20;
    setHalfLength(d.halfLength || 20);
    setRivalName(d.rivalName || "Rival");
    setRivalScore(d.rivalScore || 0);
    setRivalCrest(d.rivalCrest || null);
    setVenue(d.venue || "");
    setMatchStartTime(d.matchStartTime || null);
    setTeamFouls(d.teamFouls || {});
    setRivalTeamFouls(d.rivalTeamFouls || {});
    setConvocados(d.convocados || null);
    setGoalEvents(d.goalEvents || []);
    setDisciplineEvents(d.disciplineEvents || []);
    setZonedEvents(d.zonedEvents || []);
    setTimeouts(Array.isArray(d.timeouts) ? d.timeouts : []);
    setShortHandedRestrictions(d.shortHandedRestrictions || []);
    setRivalShortHandedRestrictions(d.rivalShortHandedRestrictions || []);
    setUndoStack([]);
    setLastGoalEvent(null);
    setLastEvent(null);

    // La plantilla puede haber cambiado desde entonces: se conserva lo que
    // encaje y se descarta lo que ya no existe, sin inventar jugadores.
    // `d.stats` es el formato antiguo (sin desglose): entra como 1ª parte.
    const savedHalves = d.statsByHalf || (d.stats ? { 1: d.stats } : {});
    const validIds = new Set(players.map((p) => p.id));
    const mergedHalves = {};
    Object.entries(savedHalves).forEach(([h, halfMap]) => {
      const clean = {};
      Object.entries(halfMap || {}).forEach(([id, s]) => {
        if (validIds.has(id)) clean[id] = { ...emptyStats(), ...s };
      });
      mergedHalves[h] = clean;
    });
    setStatsByHalf(mergedHalves);

    const oc = pickStartingFive((d.onCourt || []).filter((id) => validIds.has(id)), players);
    setOnCourt(oc);
    onCourtRef.current = oc;

    // Rotaciones ya cerradas, tal cual, y las que seguían abiertas cuando se
    // guardó el borrador — solo para quien de verdad sigue en pista ahora.
    const restoredStints = new Map();
    (d.openStints || []).forEach(([id, st]) => {
      if (oc.includes(id) && st && typeof st.startRemaining === "number") restoredStints.set(id, st);
    });
    stintsRef.current = restoredStints;
    rotationsRef.current = Array.isArray(d.rotations) ? d.rotations : [];
    setRotations(rotationsRef.current);
    // Solo se conserva si ese jugador sigue de verdad en pista al retomar.
    setChosenGoalkeeperId(d.chosenGoalkeeperId && oc.includes(d.chosenGoalkeeperId) ? d.chosenGoalkeeperId : null);

    setPendingDrafts((prev) => {
      const rest = prev && prev.training ? { training: prev.training } : null;
      return rest;
    });
    setView("partido");
    showToast("Partido retomado — el reloj sigue parado");
  };

  const discardMatchDraft = async () => {
    await clearMatchDraft(activeTeamId);
    setPendingDrafts((prev) => (prev && prev.training ? { training: prev.training } : null));
  };

  const resumeTrainingDraft = (d) => {
    setTrainingClockRunning(false);
    setTrainingSeconds(d.trainingSeconds || 0);
    const saved = d.trainingStats || {};
    const merged = {};
    players.forEach((p) => { merged[p.id] = { seconds: (saved[p.id] && saved[p.id].seconds) || 0 }; });
    setTrainingStats(merged);
    const active = (d.trainingActive || []).filter((id) => merged[id]);
    setTrainingActive(active);
    trainingActiveRef.current = active;
    setPendingDrafts((prev) => (prev && prev.match ? { match: prev.match } : null));
    setView("entrenamiento");
    showToast("Entrenamiento retomado — el reloj sigue parado");
  };

  const discardTrainingDraft = async () => {
    await clearTrainingDraft(activeTeamId);
    setPendingDrafts((prev) => (prev && prev.match ? { match: prev.match } : null));
  };

  const toggleTrainingActive = (id) => {
    commitTrainingTime();
    setTrainingActive((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };
  const setAllTrainingActive = (active) => {
    commitTrainingTime();
    setTrainingActive(active ? players.map((p) => p.id) : []);
  };

  const resetTraining = () => {
    setTrainingClockRunning(false);
    setTrainingSeconds(0);
    const ts = {}; players.forEach((p) => (ts[p.id] = { seconds: 0 })); setTrainingStats(ts);
    const all = players.map((p) => p.id);
    setTrainingActive(all);
    trainingActiveRef.current = all;
    clearTrainingDraft(activeTeamId);
  };

  const finishTraining = async () => {
    commitTrainingTime();
    autosaveSuspended.current = true;
    const record = {
      date: new Date().toISOString(),
      durationSeconds: trainingSeconds,
      players: players.map((p) => ({ name: p.name, number: p.number, position: p.position, seconds: (trainingStats[p.id] && trainingStats[p.id].seconds) || 0 })),
    };
    try {
      await storage.set(`trainings:${activeTeamId}:${record.date}`, JSON.stringify(record));
      showToast("Entrenamiento guardado en el historial");
    } catch (e) { showToast("No se pudo guardar el entrenamiento"); }
    await clearTrainingDraft(activeTeamId);
    setConfirmEndTraining(false); resetTraining(); loadTrainingHistoryFor(activeTeamId);
    setHistorySubTab("entrenamientos"); setView("historial");
    autosaveSuspended.current = false;
  };

  const persistRoster = useCallback(async (list) => {
    try { await storage.set(`roster:${activeTeamId}`, JSON.stringify(list)); } catch (e) {}
  }, [activeTeamId]);

  // De plantilla puede haber más de un portero (titular + suplente) — pero
  // en pista, a la vez, solo uno con la posición de portero. El portero
  // "extra" para 5x4 entra como jugador de campo (portero-jugador), no
  // ocupando también la posición de portero.
  const wouldDoubleGoalkeeper = (incomingId, excludeIds = []) => {
    const incoming = players.find((p) => p.id === incomingId);
    if (!incoming || incoming.position !== "POR") return false;
    return onCourt.some((id) => {
      if (id === incomingId || excludeIds.includes(id)) return false;
      const p = players.find((pp) => pp.id === id);
      return p && p.position === "POR";
    });
  };

  const toggleCourt = (id) => {
    commitTime(); // liquida el tiempo del quinteto anterior antes de cambiarlo
    if (onCourt.includes(id)) {
      closeStint(id);
      setOnCourt((prev) => prev.filter((x) => x !== id));
      return;
    }
    if (sentOffIds.has(id)) { showToast("Expulsado: no puede volver a jugar este partido"); return; }
    if (onCourt.length >= maxOnCourt) { showToast(`Ya hay ${maxOnCourt} en pista — saca a alguien primero`); return; }
    if (wouldDoubleGoalkeeper(id)) { showToast("Ya hay un portero en pista"); return; }
    openStint(id, halfRef.current);
    setOnCourt((prev) => [...prev, id]);
  };

  // Tapping a card: if we're mid-goal-registration waiting for the scorer, this tap picks
  // them; an armed quick action records on that player; an on-court player deselects
  // (always allowed); a bench player joins directly if there's room, or — if the pitch is
  // already full — opens the substitution picker to choose who comes off.
  const handlePlayerTap = (player) => {
    if (goalWizard && goalWizard.type === "for" && !goalWizard.authorId) {
      setGoalWizard({ ...goalWizard, authorId: player.id, authorName: player.name });
      return;
    }
    if (zonedActionWizard && !zonedActionWizard.playerId) {
      setZonedActionWizard({ ...zonedActionWizard, playerId: player.id, playerName: player.name });
      return;
    }
    if (pendingAction) { recordPendingAction(player.id, player.name); return; }
    if (onCourt.includes(player.id)) {
      // El portero (o quien esté jugando de portero) va anclado: un toque
      // normal no lo saca de pista como a cualquier otro — abre el selector
      // dedicado para elegir con quién se cambia, y precisamente ese
      // selector es el que marca al que entra como portero-jugador si hace
      // falta. Así no se puede sacar al portero por accidente.
      if (player.id === keeperOnCourtId) { setGoalkeeperSwapFor(player); return; }
      toggleCourt(player.id);
      return;
    }
    if (onCourt.length < maxOnCourt) { toggleCourt(player.id); return; }
    setSubPickerFor(player);
  };

  const doGoalkeeperSwap = (incomingId) => {
    if (!goalkeeperSwapFor) return;
    const outgoing = goalkeeperSwapFor;
    const incoming = players.find((p) => p.id === incomingId);
    if (!incoming) return;
    commitTime();
    closeStint(outgoing.id);
    openStint(incoming.id, halfRef.current);
    setOnCourt((prev) => prev.filter((id) => id !== outgoing.id).concat(incoming.id));
    // Siempre se guarda explícitamente a quién se acaba de elegir — aunque
    // sea portero de plantilla — para que mande sobre la detección
    // automática si hubiera más de un portero en pista.
    setChosenGoalkeeperId(incoming.id);
    showToast(incoming.isGK ? `${incoming.name} entra de portero` : `${incoming.name} entra de portero-jugador`);
    setGoalkeeperSwapFor(null);
    saveDraftNow();
  };

  // La sustitución normal también deja elegir sacar al portero — no hace
  // falta acordarse de tocar su tarjeta a propósito: si es a quien se saca,
  // esto se convierte en un cambio de portero (con la misma marca de
  // portero-jugador si quien entra no es portero de plantilla).
  const doSubstitution = (outgoingId) => {
    if (!subPickerFor) return;
    const incoming = subPickerFor;
    if (sentOffIds.has(incoming.id)) { showToast("Expulsado: no puede volver a jugar este partido"); setSubPickerFor(null); return; }
    if (outgoingId !== keeperOnCourtId && wouldDoubleGoalkeeper(incoming.id, [outgoingId])) {
      showToast("Ya hay un portero en pista");
      return;
    }
    commitTime();
    closeStint(outgoingId);
    openStint(incoming.id, halfRef.current);
    setOnCourt((prev) => prev.filter((id) => id !== outgoingId).concat(incoming.id));
    if (outgoingId === keeperOnCourtId) {
      setChosenGoalkeeperId(incoming.id);
      showToast(incoming.isGK ? `${incoming.name} entra de portero` : `${incoming.name} entra de portero-jugador`);
    } else {
      showToast(`${incoming.name} entra por sustitución`);
    }
    setSubPickerFor(null);
    saveDraftNow();
  };

  // `targetHalf` permite deshacer en la parte donde se anotó la acción, aunque
  // mientras tanto se haya empezado la siguiente.
  // `bump` deja registro con minuto exacto de las faltas y tarjetas, igual
  // que ya hacían los goles — de ahí sale la sección "Faltas y tarjetas" del
  // resumen y del historial. El resto de acciones (tiros, pérdidas...) solo
  // suman al contador, sin generar ese registro.
  const bump = (playerId, key, delta = 1, targetHalf = null, zone = null) => {
    const h = targetHalf || halfRef.current;
    setStatsByHalf((prev) => {
      const halfMap = { ...(prev[h] || {}) };
      const cur = halfMap[playerId] || emptyStats();
      halfMap[playerId] = { ...cur, [key]: Math.max(0, (cur[key] || 0) + delta) };
      return { ...prev, [h]: halfMap };
    });
    // Las faltas cometidas también suman (o restan, al deshacer) al marcador
    // de faltas acumuladas del equipo de esa parte, aparte de las que se
    // ajusten a mano desde la cabecera.
    if (key === "fouls") {
      setTeamFouls((prev) => ({ ...prev, [h]: Math.max(0, (prev[h] || 0) + delta) }));
    }
    // Una falta recibida es una falta que cometió el rival -- suma a su
    // marcador de faltas acumuladas, no al nuestro.
    if (key === "foulsReceived") {
      setRivalTeamFouls((prev) => ({ ...prev, [h]: Math.max(0, (prev[h] || 0) + delta) }));
    }
    if (delta <= 0) return;
    let discId = null;
    if (DISCIPLINE_KEYS.has(key)) {
      const player = players.find((p) => p.id === playerId);
      const remainingNow = Math.max(0, halfMinutesFor(h, halfLenRef.current) * 60 - secondsRef.current);
      const ev = {
        id: `disc-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        playerId, playerName: player ? player.name : "?", playerNumber: player ? player.number : "?",
        type: key, half: h, remaining: remainingNow, zone,
      };
      discId = ev.id;
      setDisciplineEvents((prev) => [...prev, ev]);

      // Regla del fútbol sala: la segunda amarilla del mismo jugador en el
      // partido equivale a una roja -- se anota sola. Se dispara después de
      // que esta llamada termine (setLastEvent incluido) para que "Deshacer"
      // quite primero la roja automática y, si se pulsa otra vez, la amarilla.
      if (key === "yellow") {
        const priorYellows = Object.values(statsByHalf).reduce((s, hm) => s + ((hm[playerId] && hm[playerId].yellow) || 0), 0);
        if (priorYellows + 1 === 2) {
          showToast(`${player ? player.name : "Jugador"} — segunda amarilla = roja, expulsado`);
          setTimeout(() => bump(playerId, "red", 1, h), 0);
        }
      }

      // Roja (directa o por doble amarilla): el jugador queda expulsado el
      // resto del partido. Si estaba en pista, sale ya mismo y el equipo
      // juega con uno menos 2 minutos de juego o hasta que el rival marque
      // (lo que pase antes) -- pero si la roja es a alguien del banquillo,
      // no hay inferioridad: se sigue en 5 contra 5, ese jugador solo pierde
      // la opción de volver a jugar el resto del partido.
      if (key === "red") {
        if (onCourtRef.current.includes(playerId)) {
          // Si el expulsado era quien estaba de portero, la pista se queda sin
          // portero: se pregunta enseguida quién se pone (o se mete al suplente).
          if (playerId === keeperOnCourtId) setKeeperRedPrompt(true);
          closeStint(playerId);
          setOnCourt((prev) => prev.filter((x) => x !== playerId));
          setShortHandedRestrictions((prev) => [...prev, { id: ev.id, half: h, startRemaining: remainingNow }]);
        }
      }
    }
    setLastEvent({ playerId, key, half: h, discId });
    // Goles y asistencias entran en la pila por su propio flujo (el del gol).
    if (key !== "goals" && key !== "assists") pushUndo({ kind: "action", playerId, key, half: h, discId });
  };

  // Deshacer en varios pasos: cada pulsación quita el registro anterior (gol,
  // tarjeta, falta, tiro, pérdida, tiempo muerto...), del más reciente al más
  // antiguo. La pila vive en memoria: tras recargar la app empieza vacía.
  const pushUndo = (entry) => setUndoStack((prev) => [...prev.slice(-49), entry]);

  // El gol guarda su propio autor, así que deshacerlo resta el gol a quien
  // tocaba aunque por medio haya pasado cualquier otra cosa. Si el gol se
  // editó después, se usa el autor actual y no el de cuando se anotó.
  const undoLast = () => {
    const entry = undoStack[undoStack.length - 1];
    if (!entry) return;
    setUndoStack((prev) => prev.slice(0, -1));
    setLastEvent(null);
    setLastGoalEvent(null);
    if (entry.kind === "goal") {
      const ev = goalEvents.find((e) => e.id === entry.id) || entry;
      setGoalEvents((prev) => prev.filter((e) => e.id !== entry.id));
      if (ev.type === "for" && ev.authorId) {
        bump(ev.authorId, "goals", -1, ev.half);
        if (ev.assistId) bump(ev.assistId, "assists", -1, ev.half);
      } else if (ev.type === "against") setRivalScore((v) => Math.max(0, v - 1));
      showToast("Gol deshecho");
      return;
    }
    if (entry.kind === "timeout") {
      setTimeouts((prev) => prev.filter((t) => t.id !== entry.id));
      showToast("Tiempo muerto deshecho");
      return;
    }
    if (entry.kind === "rivalExp") {
      setRivalShortHandedRestrictions((prev) => prev.filter((r) => r.id !== entry.id));
      showToast("Expulsión del rival cancelada");
      return;
    }
    // Sin esto la acción cancelada seguía saliendo en las zonas, el CSV y el Excel.
    if (entry.zoneId) setZonedEvents((prev) => prev.filter((e) => e.id !== entry.zoneId));
    if (entry.discId) {
      setDisciplineEvents((prev) => prev.filter((e) => e.id !== entry.discId));
      // Una roja deshecha tambien deja de servirse: la inferioridad nace con el
      // mismo id que el evento de disciplina.
      setShortHandedRestrictions((prev) => prev.filter((r) => r.id !== entry.discId));
    }
    bump(entry.playerId, entry.key, -1, entry.half);
    showToast("Acción deshecha");
  };

  const savePlayerEdit = (id, patch) => {
    setPlayers((prev) => {
      const next = prev.map((p) => (p.id === id ? { ...p, ...patch } : p));
      persistRoster(next);
      return next;
    });
  };

  const handleNewFile = async (id, file) => {
    if (!file) return;
    try { setCropTarget({ kind: "player", id, src: await fileToDataUrl(file) }); }
    catch (e) { showToast("No se pudo cargar la foto"); }
  };
  const handleReframe = (id, currentPhoto) => setCropTarget({ kind: "player", id, src: currentPhoto });

  const handleTeamCrestFile = async (teamId, file) => {
    if (!file) return;
    try { setCropTarget({ kind: "teamCrest", id: teamId, src: await fileToDataUrl(file) }); }
    catch (e) { showToast("No se pudo cargar el escudo"); }
  };
  const handleTeamCrestReframe = (teamId, crest) => { if (crest) setCropTarget({ kind: "teamCrest", id: teamId, src: crest }); };
  const handleTeamCrestRemove = (teamId) => {
    const next = teams.map((t) => (t.id === teamId ? { ...t, crest: null } : t));
    setTeams(next); persistTeams(next);
  };

  const handleRivalCrestFile = async (file) => {
    if (!file) return;
    try { setCropTarget({ kind: "rivalCrest", id: null, src: await fileToDataUrl(file) }); }
    catch (e) { showToast("No se pudo cargar el escudo"); }
  };
  const handleRivalCrestReframe = () => { if (rivalCrest) setCropTarget({ kind: "rivalCrest", id: null, src: rivalCrest }); };

  // Goal registration — GOL → AUTOR → FASE → ASISTENCIA (o "sin asistencia")
  // → ZONA de finalización → registro automático. GOL RIVAL → FASE
  // (obligatoria) → registro automático, sin asistencia ni zona (esa zona
  // solo tiene sentido para los tiros propios, y es la que luego se ve en
  // el campograma de "Tiros" del informe). En cualquier caso, los 5
  // jugadores en pista se capturan en el instante exacto del gol desde la
  // fuente única de verdad (`onCourt`) — nunca se recalculan después, así
  // el historial no se desincroniza con sustituciones posteriores.
  const armGoal = () => { setActionsPopoverOpen(false); setPendingAction(null); setGoalWizard({ type: "for", authorId: null, authorName: null }); };
  const armRivalGoal = () => { setPendingAction(null); setGoalWizard({ type: "against", authorId: null, authorName: null }); };
  // Autogol del rival: gol a favor que no es de ningún jugador nuestro. Se
  // registra directo (sin autor, asistencia ni zona de finalización).
  const registerRivalOwnGoal = () => finalizeGoalEvent({ type: "for", authorId: null, authorName: null, assistId: null, assistName: null, phase: "En propia", zone: null, ownGoal: true });
  const cancelGoalWizard = () => setGoalWizard(null);

  // El "−" del marcador rival quita el ultimo gol rival de verdad (su evento),
  // no solo el numero: si no, el marcador y el resumen/fases/informe se
  // contradicen. Sin eventos (borrador antiguo) solo baja el contador.
  const removeRivalGoal = () => {
    const lastIdx = goalEvents.map((e) => e.type).lastIndexOf("against");
    if (lastIdx === -1) { setRivalScore((v) => Math.max(0, v - 1)); return; }
    const removed = goalEvents[lastIdx];
    setGoalEvents((prev) => prev.filter((e) => e.id !== removed.id));
    setRivalScore((v) => Math.max(0, v - 1));
    if (lastGoalEvent && lastGoalEvent.id === removed.id) { setLastGoalEvent(null); setLastEvent(null); }
    setUndoStack((prev) => prev.filter((e) => e.id !== removed.id));
    showToast("Gol rival quitado");
    saveDraftNow();
  };

  const finalizeGoalEvent = (wizard) => {
    const onCourtSnapshot = players
      .filter((p) => onCourt.includes(p.id))
      .map((p) => ({ id: p.id, name: p.name, number: p.number }));
    const remainingAtGoal = Math.max(0, halfMinutesFor(half, halfLength) * 60 - seconds); // exactamente lo que marca el reloj ahora
    const isFor = wizard.type === "for";
    const event = {
      id: `g${Date.now()}`,
      type: wizard.type,
      authorId: isFor ? wizard.authorId : null,
      authorName: isFor ? wizard.authorName : null,
      ownGoal: isFor && !!wizard.ownGoal, // autogol del rival: suma a favor sin autor nuestro
      assistId: isFor ? (wizard.assistId || null) : null,
      assistName: isFor ? (wizard.assistName || null) : null,
      phase: wizard.phase,
      zone: isFor ? (wizard.zone || null) : null,
      half,
      remaining: remainingAtGoal,
      onCourt: onCourtSnapshot,
    };
    setGoalEvents((prev) => [...prev, event]);
    setLastGoalEvent({ id: event.id, type: event.type, authorId: event.authorId, assistId: event.assistId });
    pushUndo({ kind: "goal", id: event.id, type: event.type, authorId: event.authorId, assistId: event.assistId, half: event.half });

    if (isFor) {
      if (wizard.authorId) bump(wizard.authorId, "goals", 1);
      if (wizard.assistId) bump(wizard.assistId, "assists", 1);
      showToast(wizard.ownGoal ? "Autogol del rival — a favor" : `Gol de ${wizard.authorName}${wizard.assistId ? ` — asist. ${wizard.assistName}` : ""} — ${wizard.phase}`);
      // Marcar nosotros resuelve la expulsión del rival más antigua que
      // siga sirviéndose -- la superioridad dura 2 minutos de juego o hasta
      // que marquemos, lo que pase antes.
      setRivalShortHandedRestrictions((prev) => {
        const idx = prev.findIndex((r) => r.half === half && (r.startRemaining - remaining) < 120);
        if (idx === -1) return prev;
        return prev.filter((_, i) => i !== idx);
      });
    } else {
      setRivalScore((v) => v + 1);
      showToast(`Gol rival — ${wizard.phase}`);
      // El gol del rival resuelve la roja más antigua que siga sirviéndose
      // -- es justo la otra condición (además de los 2 minutos) que
      // devuelve al equipo a jugar con los de siempre.
      setShortHandedRestrictions((prev) => {
        const idx = prev.findIndex((r) => r.half === half && (r.startRemaining - remaining) < 120);
        if (idx === -1) return prev;
        return prev.filter((_, i) => i !== idx);
      });
    }
    setGoalWizard(null);
    saveDraftNow();
  };

  // Fase elegida: si es gol rival ya está todo, se registra directamente.
  // Si es propio, todavía faltan la asistencia y la zona de finalización.
  const choosePhase = (phaseKey) => {
    if (!goalWizard) return;
    if (goalWizard.type === "against") { finalizeGoalEvent({ ...goalWizard, phase: phaseKey }); return; }
    setGoalWizard({ ...goalWizard, phase: phaseKey });
  };

  // assistId/assistName llegan null cuando se pulsa "Sin asistencia".
  const chooseAssist = (assistId, assistName) => {
    if (!goalWizard) return;
    setGoalWizard({ ...goalWizard, assistId: assistId || null, assistName: assistName || null, assistChosen: true });
  };

  const finalizeGoalZone = (zoneKey) => {
    if (!goalWizard) return;
    finalizeGoalEvent({ ...goalWizard, zone: zoneKey });
  };

  // «Editar» de la franja Último: corrige jugador y zona sin perder el minuto.
  const saveActionEdit = ({ playerId, zone }) => {
    const entry = editingAction;
    setEditingAction(null);
    const player = players.find((p) => p.id === playerId);
    if (!entry || !player) return;
    setStatsByHalf((prev) => moveStat(prev, entry.half, entry.playerId, playerId, entry.key));
    const patch = (id) => (e) => (e.id === id ? { ...e, playerId, playerName: player.name, playerNumber: player.number, zone: zone || e.zone } : e);
    if (entry.discId) setDisciplineEvents((prev) => prev.map(patch(entry.discId)));
    if (entry.zoneId) setZonedEvents((prev) => prev.map(patch(entry.zoneId)));
    setUndoStack((prev) => prev.map((e) => (e === entry ? { ...e, playerId } : e)));
    showToast("Registro corregido");
    saveDraftNow();
  };

  // Corrige un gol ya registrado: quién marcó y de qué fase. Si cambia el
  // autor, se le resta el gol a quien tenía antes y se le suma a quien
  // corresponde ahora, en la misma parte en la que se marcó — no en la parte
  // actual, que podría ser otra si el gol es de antes.
  const saveGoalEdit = (patch) => {
    if (!editingGoal) return;
    const ev = editingGoal;
    const newHalf = patch.half !== undefined ? patch.half : ev.half;
    const newAuthorId = patch.authorId !== undefined ? patch.authorId : ev.authorId;
    if (ev.type === "for" && (newAuthorId !== ev.authorId || newHalf !== ev.half)) {
      if (ev.authorId) bump(ev.authorId, "goals", -1, ev.half);
      if (newAuthorId) bump(newAuthorId, "goals", 1, newHalf);
    }
    setGoalEvents((prev) => prev.map((e) => (e.id === ev.id ? { ...e, ...patch } : e)));
    setEditingGoal(null);
    showToast("Gol editado");
    saveDraftNow();
  };

  // Lo mismo que saveGoalEdit, pero para un gol de un partido que ya está
  // guardado en el Historial: en vez de bump() sobre el estado en vivo,
  // ajusta directamente los goles del jugador en las filas guardadas (total
  // y la parte en que se marcó) y persiste el partido entero.
  const saveSavedGoalEdit = async (patch) => {
    if (!editingSavedGoal) return;
    const { match, event } = editingSavedGoal;
    const rosterMatch = (row, playerId) => {
      if (row.id) return row.id === playerId;
      const rp = players.find((p) => p.id === playerId);
      return rp ? row.name === rp.name && String(row.number) === String(rp.number) : false;
    };
    const adjustGoals = (rows, playerId, delta) => rows.map((p) => (rosterMatch(p, playerId) ? { ...p, goals: Math.max(0, (p.goals || 0) + delta) } : p));
    let matchPlayers = match.players;
    let halvesArr = Array.isArray(match.halves) ? match.halves : [];
    const newHalf = patch.half !== undefined ? patch.half : event.half;
    const newAuthorId = patch.authorId !== undefined ? patch.authorId : event.authorId;
    if (event.type === "for" && (newAuthorId !== event.authorId || newHalf !== event.half)) {
      if (event.authorId) {
        matchPlayers = adjustGoals(matchPlayers, event.authorId, -1);
        halvesArr = halvesArr.map((h) => (h.half === event.half ? { ...h, players: adjustGoals(h.players, event.authorId, -1) } : h));
      }
      if (newAuthorId) {
        matchPlayers = adjustGoals(matchPlayers, newAuthorId, 1);
        halvesArr = halvesArr.map((h) => (h.half === newHalf ? { ...h, players: adjustGoals(h.players, newAuthorId, 1) } : h));
      }
    }
    const goalEvents = (match.goalEvents || []).map((e) => (e.id === event.id ? { ...e, ...patch } : e));
    const updated = { ...match, players: matchPlayers, halves: halvesArr, goalEvents };
    try { await storage.set(`matches:${activeTeamId}:${updated.date}`, JSON.stringify(updated)); } catch (e) {}
    setEditingSavedGoal(null);
    showToast("Gol editado");
    loadHistoryFor(activeTeamId);
  };

  // Tiempo muerto (1 minuto): para el reloj y se anota con parte y minuto.
  // Reglamento de la competición: uno por equipo en cada parte. En la prórroga
  // (partes 3+) no se limita porque no hay una norma confirmada.
  const registerTimeout = (team) => {
    const h = halfRef.current;
    if (h <= 2 && timeouts.some((t) => t.team === team && t.half === h)) {
      showToast(`${team === "for" ? "Nuestro" : "El rival"} ya usó el tiempo muerto de esta parte`);
      return;
    }
    setClockRunning(false);
    const remainingNow = Math.max(0, halfMinutesFor(h, halfLenRef.current) * 60 - secondsRef.current);
    const ev = { id: `to-${Date.now()}`, team, half: h, remaining: remainingNow };
    const usedNow = timeouts.filter((t) => t.team === team && t.half === h).length + 1;
    setTimeouts((prev) => [...prev, ev]);
    setLastGoalEvent(null);
    setLastEvent({ timeoutId: ev.id });
    pushUndo({ kind: "timeout", id: ev.id });
    showToast(`Tiempo muerto ${team === "for" ? "nuestro" : "del rival"} · ${usedNow}º en esta parte — reloj parado`);
    saveDraftNow();
  };

  // Corrección manual del reloj (± 1", 5", 10", 30" o 1'), para cuadrarlo con
  // el marcador del pabellón. deltaRemaining > 0 sube el tiempo que se ve (le
  // quita tiempo jugado a la parte); < 0 lo baja. Lo que cambia el tiempo de
  // la parte cambia igual los minutos de quien está en pista: si el reloj
  // corrió de más, ellos también sumaron de más.
  const adjustClock = (deltaRemaining) => {
    commitTime();
    const total = Math.max(1, halfMinutesFor(halfRef.current, halfLenRef.current) * 60);
    const target = Math.min(total, Math.max(0, secondsRef.current - deltaRemaining));
    const applied = target - secondsRef.current; // + = más tiempo jugado
    if (!applied) { showToast(deltaRemaining > 0 ? "El reloj ya está al inicio de la parte" : "El reloj ya está al final de la parte"); return; }
    secondsRef.current = target;
    setSeconds(target);
    if (runningRef.current) anchorRef.current = Date.now();
    const ids = onCourtRef.current;
    const h = halfRef.current;
    if (ids.length) {
      setStatsByHalf((prev) => {
        const halfMap = { ...(prev[h] || {}) };
        ids.forEach((id) => {
          const cur = halfMap[id] || emptyStats();
          halfMap[id] = { ...cur, seconds: Math.max(0, (cur.seconds || 0) + applied) };
        });
        return { ...prev, [h]: halfMap };
      });
    }
    // Una rotación abierta no puede empezar «después» de la marca actual.
    const nowRemaining = Math.max(0, total - target);
    stintsRef.current.forEach((st) => { if (st.startRemaining < nowRemaining) st.startRemaining = nowRemaining; });
    const abs = Math.abs(applied);
    const txt = abs >= 60 ? `${Math.floor(abs / 60)}'${abs % 60 ? ` ${abs % 60}"` : ""}` : `${abs}"`;
    showToast(`Reloj corregido ${applied < 0 ? "+" : "−"}${txt} · quedan ${fmtClock(nowRemaining)}`);
    saveDraftNow();
  };

  const armStatAction = (key, label) => {
    setActionsPopoverOpen(false);
    if (GK_KEYS.has(key)) {
      if (!keeperOnCourtId) { showToast("No hay portero en pista"); return; }
      const gk = players.find((p) => p.id === keeperOnCourtId);
      bump(keeperOnCourtId, key, 1);
      setLastGoalEvent(null);
      showToast(`${GK_ACTION_LABEL[key]} — ${gk ? gk.name : ""}`);
      return;
    }
    // Pérdidas, recuperaciones y tiros piden también jugador y zona, con un
    // asistente propio — el resto sigue el camino simple de siempre (tocar
    // un jugador y listo).
    if (ZONED_KEYS.has(key)) { setZonedActionWizard({ key, label, playerId: null, playerName: null }); return; }
    setPendingAction({ key, label });
  };
  const armCardAction = (key, label) => { setCardsPopoverOpen(false); setPendingAction({ key, label }); };

  // Expulsión de un jugador del RIVAL: no llevamos su plantilla, así que no
  // hay jugador que tocar -- se anota directa, igual que "gol rival", y nos
  // deja jugar con superioridad 2 minutos de juego o hasta que marquemos.
  const armRivalExpulsion = () => {
    const h = halfRef.current;
    const remainingNow = Math.max(0, halfMinutesFor(h, halfLenRef.current) * 60 - secondsRef.current);
    const id = `rexp-${Date.now()}`;
    setRivalShortHandedRestrictions((prev) => [...prev, { id, half: h, startRemaining: remainingNow }]);
    setLastGoalEvent(null);
    setLastEvent({ rivalExpId: id });
    pushUndo({ kind: "rivalExp", id });
    showToast("Expulsión del rival — jugáis con superioridad 2 min o hasta marcar");
  };
  const cancelPendingAction = () => setPendingAction(null);
  const recordPendingAction = (playerId, playerName) => {
    if (!pendingAction) return;
    bump(playerId, pendingAction.key, 1);
    setLastGoalEvent(null);
    showToast(`${pendingAction.label} — ${playerName}`);
    setPendingAction(null);
  };
  const cancelZonedWizard = () => setZonedActionWizard(null);

  const finalizeZonedAction = (zoneKey) => {
    if (!zonedActionWizard || !zonedActionWizard.playerId) return;
    const { key, label, playerId, playerName } = zonedActionWizard;
    bump(playerId, key, 1, null, zoneKey);
    setLastGoalEvent(null);
    // Las faltas ya quedan registradas (con zona y minuto) en disciplineEvents
    // via bump -- no hace falta duplicarlas aquí también, o saldrían dos
    // veces en el resumen y en el Excel.
    if (!DISCIPLINE_KEYS.has(key)) {
      const player = players.find((p) => p.id === playerId);
      const remainingNow = Math.max(0, halfMinutesFor(half, halfLength) * 60 - seconds);
      const ev = {
        id: `zone-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        playerId, playerName,
        playerNumber: player ? player.number : "?",
        key, zone: zoneKey, half, remaining: remainingNow,
      };
      setZonedEvents((prev) => [...prev, ev]);
      // bump ya apiló la acción: se le apunta su evento de zona para poder cancelarlo o corregirlo.
      setUndoStack((prev) => prev.map((e, i) => (i === prev.length - 1 ? { ...e, zoneId: ev.id } : e)));
    }
    showToast(`${label} — ${playerName} · ${PITCH_ZONE_LABEL[zoneKey]}`);
    setZonedActionWizard(null);
    saveDraftNow();
  };
  const handleRivalCrestRemove = () => setRivalCrest(null);

  const handleCropSave = (dataUrl) => {
    if (!cropTarget) return;
    if (cropTarget.kind === "teamCrest") {
      const next = teams.map((t) => (t.id === cropTarget.id ? { ...t, crest: dataUrl } : t));
      setTeams(next); persistTeams(next);
    } else if (cropTarget.kind === "rivalCrest") {
      setRivalCrest(dataUrl);
    } else {
      savePlayerEdit(cropTarget.id, { photo: dataUrl });
    }
    setCropTarget(null);
  };

  const addPlayer = () => {
    setPlayers((prev) => {
      const nextNum = prev.length ? Math.max(...prev.map((p) => p.number)) + 1 : 1;
      const np = { id: `p${Date.now()}`, name: "Nuevo jugador", number: nextNum, position: "ALA", isGK: false, photo: null };
      const next = [...prev, np];
      setTrainingStats((s) => ({ ...s, [np.id]: { seconds: 0 } }));
      persistRoster(next);
      return next;
    });
  };

  // Alta desde la convocatoria: nombre, dorsal y posicion, sin foto. Entra en la
  // plantilla (queda guardado para los proximos partidos) y devuelve el jugador
  // para que la convocatoria lo marque como convocado al momento.
  const addPlayerQuick = ({ name, number, position }) => {
    const np = { id: `p${Date.now()}`, name, number, position, isGK: position === "POR", photo: null };
    const next = [...players, np];
    setPlayers(next);
    setTrainingStats((s) => ({ ...s, [np.id]: { seconds: 0 } }));
    persistRoster(next);
    return np;
  };

  // Importar jugadores desde un .json (Plantilla): la lista ya viene unida con
  // la actual (rosterImport.js), aquí solo se guarda.
  const importRoster = (list, summary) => {
    setPlayers(list);
    setTrainingStats((s) => { const n = { ...s }; list.forEach((p) => { if (!n[p.id]) n[p.id] = { seconds: 0 }; }); return n; });
    persistRoster(list);
    const ids = new Set(list.map((p) => p.id));
    if (!matchInProgress) {
      // Sin partido empezado, el quinteto de salida se rehace con la plantilla nueva.
      const five = pickStartingFive(list.map((p) => p.id), list);
      setOnCourt(five); onCourtRef.current = five;
      openStintsForCourt(five, 1);
      setChosenGoalkeeperId(null);
    } else {
      setOnCourt((prev) => prev.filter((id) => ids.has(id)));
    }
    setTrainingActive((prev) => prev.filter((id) => ids.has(id)));
    showToast(`Plantilla importada · ${summary.added} nuevo${summary.added === 1 ? "" : "s"}, ${summary.updated} actualizado${summary.updated === 1 ? "" : "s"}`);
  };

  // Quitar a alguien de la plantilla pide confirmacion: en el partido en curso
  // sus estadisticas dejan de contar al guardar (los partidos ya guardados no
  // se tocan, llevan sus propios nombres y datos).
  const askRemovePlayer = (id) => setConfirmRemovePlayer(players.find((p) => p.id === id) || null);

  const removePlayer = (id) => {
    setConfirmRemovePlayer(null);
    stintsRef.current.delete(id);
    setPlayers((prev) => { const next = prev.filter((p) => p.id !== id); persistRoster(next); return next; });
    setOnCourt((prev) => prev.filter((x) => x !== id));
    setTrainingActive((prev) => prev.filter((x) => x !== id));
    setChosenGoalkeeperId((prev) => (prev === id ? null : prev));
  };

  // Goles de jugadores + autogoles del rival (suman a favor sin ser de nadie nuestro).
  const teamGoals = players.reduce((sum, p) => sum + ((stats[p.id] && stats[p.id].goals) || 0), 0)
    + goalEvents.filter((e) => e.type === "for" && e.ownGoal).length;

  const resetMatch = () => {
    setClockRunning(false);
    secondsRef.current = 0;
    setSeconds(0); setHalf(1); halfRef.current = 1; setRivalScore(0); setTeamFouls({}); setRivalTeamFouls({});
    setRivalName("Rival"); setRivalCrest(null); setVenue(""); setMatchStartTime(null);
    setStatsByHalf({});
    rotationsRef.current = []; setRotations([]);
    setChosenGoalkeeperId(null);
    const startingFive = pickStartingFive(players.map((p) => p.id), players);
    setOnCourt(startingFive); onCourtRef.current = startingFive;
    openStintsForCourt(startingFive, 1);
    setLastEvent(null);
    setGoalWizard(null); setGoalEvents([]); setLastGoalEvent(null); setDisciplineEvents([]); setZonedEvents([]); setZonedActionWizard(null); setHalfUndo(null); setKeeperRedPrompt(false); setTimeouts([]); setUndoStack([]);
    setShortHandedRestrictions([]);
    setRivalShortHandedRestrictions([]);
    setConvocados(null);
    clearMatchDraft(activeTeamId);
  };

  // "Nuevo partido" opens the Convocatoria step first instead of jumping straight in.
  const startNewMatch = () => { setConvocatoriaMode("nuevo"); };

  // Dos caminos bien distintos, que antes eran uno solo y por eso editar la
  // convocatoria a mitad de partido borraba minutos, goles y tarjetas:
  //  · "nuevo"  → arranca de cero.
  //  · "editar" → solo cambia la lista de convocados; no toca nada de lo jugado.
  const confirmConvocatoria = (selectedIds, mode) => {
    if (mode === "editar") {
      commitTime();
      const removed = onCourt.filter((id) => !selectedIds.includes(id));
      removed.forEach((id) => closeStint(id));
      if (removed.includes(chosenGoalkeeperId)) setChosenGoalkeeperId(null);
      setConvocados(selectedIds);
      setOnCourt((prev) => {
        const kept = prev.filter((id) => selectedIds.includes(id));
        if (kept.length !== prev.length) showToast("Se quitó de la pista a quien ya no está convocado");
        return kept;
      });
      setConvocatoriaMode(null);
      saveDraftNow();
      return;
    }

    setClockRunning(false);
    secondsRef.current = 0;
    setSeconds(0); setHalf(1); halfRef.current = 1; setRivalScore(0); setTeamFouls({}); setRivalTeamFouls({});
    setRivalName("Rival"); setRivalCrest(null); setVenue(""); setMatchStartTime(null);
    setStatsByHalf({});
    rotationsRef.current = []; setRotations([]);
    setChosenGoalkeeperId(null);
    setConvocados(selectedIds);
    const startingFive = pickStartingFive(selectedIds, players);
    setOnCourt(startingFive); onCourtRef.current = startingFive;
    openStintsForCourt(startingFive, 1);
    setLastEvent(null);
    setGoalWizard(null); setGoalEvents([]); setLastGoalEvent(null); setDisciplineEvents([]); setZonedEvents([]); setZonedActionWizard(null); setHalfUndo(null); setKeeperRedPrompt(false); setTimeouts([]); setUndoStack([]);
    setShortHandedRestrictions([]);
    setRivalShortHandedRestrictions([]);
    setConvocatoriaMode(null);
    setView("partido");
  };

  // Avisos antes de guardar (marcador frente a goles, goles sin fase, autor fuera de pista...). Solo avisan.
  const finishChecks = confirmEnd
    ? matchChecks({ goalEvents, teamGoals, rivalScore, players, convocados, stats, statsByHalf, teamFouls })
    : [];

  const finishMatch = async () => {
    commitTime();
    onCourtRef.current.forEach((id) => closeStint(id)); // cierra las rotaciones que seguían en pista
    autosaveSuspended.current = true;
    const convocadosList = convocados
      ? players.filter((p) => convocados.includes(p.id)).map((p) => ({ id: p.id, name: p.name, number: p.number }))
      : players.map((p) => ({ id: p.id, name: p.name, number: p.number }));
    // `id` se guarda desde ahora para poder cruzar con la plantilla actual y
    // sacarle la foto al informe — los partidos guardados antes de esto no
    // lo tienen, y el informe entonces cae en buscar por nombre y dorsal.
    const rowsFrom = (statsMap) => players.map((p) => ({
      id: p.id, name: p.name, number: p.number, position: p.position, isGK: p.isGK,
      ...emptyStats(), ...((statsMap || {})[p.id] || {}),
    }));
    const record = {
      date: new Date().toISOString(), rivalName, teamGoals, rivalScore, teamFouls, rivalTeamFouls, halfLength, venue, startTime: matchStartTime,
      // Igual que la hora de inicio, la de fin se anota sola al finalizar —
      // así, al pedir los datos del informe, ya sale rellena.
      endTime: new Date().toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" }),
      players: rowsFrom(stats), // total del partido
      // Desglose por parte, en el orden en que se jugaron.
      halves: halvesPresent(statsByHalf, goalEvents).map((h) => ({ half: h, players: rowsFrom(statsByHalf[h]) })),
      goalEvents, // additive: full history of who scored, from what phase, with the exact 5 on court at that moment
      disciplineEvents, // additive: cada falta y tarjeta, con el minuto exacto en que se marcó
      zonedEvents, // additive: cada pérdida, recuperación y tiro, con jugador, zona y minuto
      convocados: convocadosList, // additive: who was called up for this match
      rotations: rotationsRef.current, // additive: cada entrada y salida de la pista de cada jugador
      timeouts, // additive: tiempos muertos pedidos (equipo, parte y minuto)
    };
    let saved = false;
    try {
      await storage.set(`matches:${activeTeamId}:${record.date}`, JSON.stringify(record));
      saved = true;
      showToast("Partido guardado — exportando Excel…");
    } catch (e) { showToast("No se pudo guardar el partido"); }
    // El borrador solo se borra si el partido quedó guardado de verdad; si el
    // guardado falla, la copia sigue ahí para poder recuperarlo.
    if (saved) await clearMatchDraft(activeTeamId);
    try { await exportSingleMatchToExcel(record, activeTeam.name); } catch (e) {}
    // El informe en PDF ya NO se abre solo: se genera a propósito con el
    // botón "Crear informe" del partido, aquí en el Historial adonde se
    // llega justo después de finalizar.
    setConfirmEnd(false);
    if (saved) resetMatch();
    loadHistoryFor(activeTeamId); setHistorySubTab("partidos"); setView("historial");
    autosaveSuspended.current = false;
  };

  const startNextHalf = () => {
    const prevRotations = rotationsRef.current;
    const prevStints = new Map(stintsRef.current);
    setClockRunning(false); // liquida el tiempo pendiente en la parte que acaba
    const prevSeconds = secondsRef.current; // ya liquidado arriba: es el minuto exacto en que estaba la parte
    onCourtRef.current.forEach((id) => closeStint(id)); // cierra la rotación de quien sigue en pista al cambiar de parte
    secondsRef.current = 0;
    setSeconds(0);
    const prevHalf = halfRef.current;
    const next = prevHalf + 1;
    halfRef.current = next; // a partir de aqui todo se anota en la parte nueva
    setHalf(next);
    onCourtRef.current.forEach((id) => openStint(id, next)); // y le abre una nueva, ya en la parte que empieza
    setHalfUndo({
      prevHalf, prevSeconds, prevRotations, prevStints,
      rotLenAfter: rotationsRef.current.length, onCourtAfter: [...onCourtRef.current],
      goalLen: goalEvents.length, discLen: disciplineEvents.length, zonedLen: zonedEvents.length,
    });
    saveDraftNow();
  };

  // Solo se puede deshacer mientras en la parte nueva no se haya anotado nada
  // (ni goles, faltas, acciones, cambios...): así volver atrás no borra nada
  // que alguien haya registrado a propósito. Los minutos que haya corrido el
  // reloj en la parte nueva sí se descartan: es justo lo que se quiere deshacer.
  const halfUndoValid = (() => {
    const u = halfUndo;
    if (!u || half !== u.prevHalf + 1) return false;
    if (goalEvents.length !== u.goalLen || disciplineEvents.length !== u.discLen || zonedEvents.length !== u.zonedLen) return false;
    if ((teamFouls[half] || 0) > 0 || (rivalTeamFouls[half] || 0) > 0) return false;
    if (rotations.length !== u.rotLenAfter) return false;
    if (onCourt.length !== u.onCourtAfter.length || onCourt.some((id) => !u.onCourtAfter.includes(id))) return false;
    const halfMap = statsByHalf[half] || {};
    return Object.values(halfMap).every((st) => STAT_KEYS.every((k) => k === "seconds" || !st[k]));
  })();

  const undoNextHalf = () => {
    const u = halfUndo;
    if (!u || !halfUndoValid) { showToast("Ya se anotó algo en esta parte: no se puede deshacer sin perderlo"); return; }
    setClockRunning(false); // el reloj queda parado: se reanuda a mano
    const dropHalf = halfRef.current;
    setStatsByHalf((prev) => { const n = { ...prev }; delete n[dropHalf]; return n; });
    rotationsRef.current = u.prevRotations; setRotations(u.prevRotations);
    stintsRef.current = new Map(u.prevStints); // los de la pista siguen con la misma tanda que llevaban
    secondsRef.current = u.prevSeconds; setSeconds(u.prevSeconds);
    halfRef.current = u.prevHalf; setHalf(u.prevHalf);
    setHalfUndo(null);
    showToast(`Vuelves a la ${halfLabel(u.prevHalf).toLowerCase()} · quedan ${fmtClock(Math.max(0, halfMinutesFor(u.prevHalf, halfLength) * 60 - u.prevSeconds))}`);
    saveDraftNow();
  };

  /* ---- multi-team actions ---- */
  const switchTeam = async (id) => {
    if (id === activeTeamId) { setTeamManagerOpen(false); setView("inicio"); return; }
    commitTime(); commitTrainingTime();
    await saveDraftNow(); // el partido del equipo actual no se pierde al cambiar
    autosaveSuspended.current = true;
    setClockRunning(false);
    setTrainingClockRunning(false);
    secondsRef.current = 0;
    setSeconds(0); setHalf(1); halfRef.current = 1; setRivalScore(0); setTeamFouls({}); setRivalTeamFouls({});
    setRivalName("Rival"); setRivalCrest(null); setVenue(""); setMatchStartTime(null);
    setLastEvent(null); setLastGoalEvent(null); setGoalEvents([]); setConvocados(null);
    setDisciplineEvents([]); setZonedEvents([]); setZonedActionWizard(null); setHalfUndo(null); setKeeperRedPrompt(false); setTimeouts([]); setUndoStack([]);
    setChosenGoalkeeperId(null);
    setShortHandedRestrictions([]);
    setRivalShortHandedRestrictions([]);
    setTrainingSeconds(0);
    setLoading(true);
    setActiveTeamId(id);
    try { await storage.set("activeTeamId", id); } catch (e) {}
    await loadRosterFor(id);
    await loadHistoryFor(id);
    await loadTrainingHistoryFor(id);
    await checkDraftsFor(id);
    setLoading(false);
    setTeamManagerOpen(false);
    setView("inicio");
    autosaveSuspended.current = false;
  };

  const createFirstTeam = async (name, subtitle) => {
    const t = { ...newTeam(name), subtitle: subtitle || "" };
    try { await storage.set(`roster:${t.id}`, JSON.stringify(defaultRoster())); } catch (e) {}
    await persistTeams([t]);
    setTeams([t]); setActiveTeamId(t.id);
    try { await storage.set("activeTeamId", t.id); } catch (e) {}
    await loadRosterFor(t.id); await loadHistoryFor(t.id); await loadTrainingHistoryFor(t.id); await checkDraftsFor(t.id);
  };

  const addTeamAction = async () => {
    const t = newTeam("Nuevo equipo");
    const next = [...teams, t];
    setTeams(next); persistTeams(next);
    try { await storage.set(`roster:${t.id}`, JSON.stringify(defaultRoster())); } catch (e) {}
  };

  const editTeamField = (id, patch) => setTeams((prev) => prev.map((t) => (t.id === id ? { ...t, ...patch } : t)));
  const commitTeams = () => persistTeams(teams);

  const askRemoveTeam = (id) => {
    if (teams.length <= 1) { showToast("Debe quedar al menos un equipo"); return; }
    setConfirmRemoveTeam(teams.find((t) => t.id === id) || null);
  };

  // Borra TODO lo del equipo, no solo su entrada en la lista: si no, la
  // plantilla (con fotos), los partidos y los entrenos se quedaban en el
  // dispositivo y viajaban en cada copia de seguridad sin forma de quitarlos.
  const purgeTeamData = async (id) => {
    for (const prefix of [`matches:${id}:`, `trainings:${id}:`, `playernote:${id}:`]) {
      const found = await storage.list(prefix);
      for (const key of (found && found.keys) || []) await storage.del(key);
    }
    for (const key of [`roster:${id}`, `seasonnote:${id}`, matchDraftKey(id), trainingDraftKey(id)]) await storage.del(key);
  };

  const removeTeamAction = async (id) => {
    setConfirmRemoveTeam(null);
    if (teams.length <= 1) { showToast("Debe quedar al menos un equipo"); return; }
    const next = teams.filter((t) => t.id !== id);
    setTeams(next); persistTeams(next);
    // Primero se cambia de equipo (eso guarda el borrador del actual) y solo
    // despues se purga, para que ese guardado no recree lo que se acaba de borrar.
    if (id === activeTeamId) await switchTeam(next[0].id);
    await purgeTeamData(id);
    showToast("Equipo borrado");
  };

  const statP = statPlayer ? players.find((p) => p.id === statPlayer) : null;
  const totalHalfSeconds = Math.max(1, halfMinutesFor(half, halfLength) * 60);
  const remaining = Math.max(0, totalHalfSeconds - seconds);
  const halfProgress = remaining / totalHalfSeconds;
  const durationLocked = running || seconds > 0 || half > 1;
  const onCourtCount = onCourt.length;

  // Mientras haya una roja "sirviéndose", 1 en pista menos por cada una
  // activa (mínimo 3, para no bloquear con GK + 2). Se resuelve sola al
  // pasar los 2 minutos de juego o, antes, con doGoalConceded.
  const activeShortHanded = shortHandedRestrictions.filter((r) => r.half === half && (r.startRemaining - remaining) < 120);
  const maxOnCourt = Math.max(3, 5 - activeShortHanded.length);
  const sentOffIds = new Set(players.filter((p) => (stats[p.id] && stats[p.id].red) > 0).map((p) => p.id));
  // Igual que arriba pero al revés: expulsiones del rival, que nos dejan a
  // nosotros con superioridad -- no toca el máximo en pista (eso es cosa
  // suya), solo se enseña como aviso con su propio mini-crono.
  const activeRivalShortHanded = rivalShortHandedRestrictions.filter((r) => r.half === half && (r.startRemaining - remaining) < 120);
  const restrictionTimeLeft = (r) => Math.max(0, 120 - (r.startRemaining - remaining));
  const currentTeamFouls = accumulatedFouls(teamFouls, half);
  const currentRivalTeamFouls = accumulatedFouls(rivalTeamFouls, half);

  const sortedPlayers = [...players].sort((a, b) => {
    const aOn = onCourt.includes(a.id), bOn = onCourt.includes(b.id);
    if (aOn !== bOn) return aOn ? -1 : 1;
    // El portero va anclado el primero entre quienes están en pista.
    const aGK = a.id === keeperOnCourtId, bGK = b.id === keeperOnCourtId;
    if (aGK !== bGK) return aGK ? -1 : 1;
    return a.number - b.number;
  });

  if (loading) {
    return <div style={{ background: T.bg, color: T.dim, minHeight: "100dvh", display: "flex", alignItems: "center", justifyContent: "center", fontFamily: "Inter, sans-serif" }}>Cargando…</div>;
  }

  if (teams.length === 0) return <FirstTeamScreen onCreate={createFirstTeam} />;

  return (
    <div style={{
      background: T.bg, color: T.text, fontFamily: "'Inter', sans-serif",
      paddingBottom: `calc(70px + env(safe-area-inset-bottom, 0px))`,
      paddingTop: "env(safe-area-inset-top, 0px)",
      ...(isFullscreen
        ? { position: "fixed", inset: 0, zIndex: 9999, overflowY: "auto", minHeight: "100dvh" }
        : { position: "relative", minHeight: "100dvh" }),
    }}>
      {view !== "inicio" && (
        <>
          {/* HEADER */}
          <div style={{ background: T.surface, borderBottom: `1px solid ${T.line}`, padding: narrow ? "8px 12px 10px" : "14px 16px" }}>
            {view === "entrenamiento" ? (
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 14 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 10, cursor: "pointer" }} onClick={() => setView("inicio")}>
                  <CrestAvatar crest={activeTeam.crest} size={40} onPick={(f) => handleTeamCrestFile(activeTeamId, f)} onReframe={() => handleTeamCrestReframe(activeTeamId, activeTeam.crest)} onRemove={() => handleTeamCrestRemove(activeTeamId)} />
                  <div>
                    <div className="oswald" style={{ fontSize: 15, fontWeight: 600, letterSpacing: 0.5 }}>{activeTeam.name}</div>
                    <div style={{ fontSize: 9, color: T.dim, letterSpacing: 1 }}>{activeTeam.subtitle}</div>
                  </div>
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                  <div style={{ width: 10, height: 10, borderRadius: "50%", background: trainingRunning ? T.red : T.dim }} />
                  <div className="oswald" style={{ fontSize: 32, fontWeight: 700 }}>{fmtClock(trainingSeconds)}</div>
                  <div style={{ fontSize: 11, color: T.dim }}>{trainingRunning ? "en marcha" : "parado"}</div>
                </div>

                <div style={{ display: "flex", gap: 8 }}>
                  <button onClick={() => setTrainingClockRunning(!trainingRunning)} style={{ ...bigBtn, background: trainingRunning ? T.negative : T.red, color: "#0A0A0A", fontSize: 19, fontWeight: 700, padding: "18px 30px", borderRadius: 14, gap: 10 }}>
                    {trainingRunning ? <Pause size={26} /> : <Play size={26} />} {trainingRunning ? "Pausar" : "Iniciar"}
                  </button>
                  <button onClick={resetTraining} style={ghostBtn} title="Reiniciar sesión"><RotateCcw size={14} /> Reiniciar</button>
                </div>
              </div>
            ) : (
            <>
            {!isFullscreen && (
            <div style={{ display: "flex", alignItems: "center", gap: 16, marginBottom: 10, flexWrap: "wrap", fontSize: 11, color: T.dim }}>
              <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
                <Clock3 size={12} />
                {matchStartTime ? `Inicio: ${matchStartTime}` : "Inicio: pendiente de empezar"}
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
                <MapPin size={12} />
                <input value={venue} onChange={(e) => setVenue(e.target.value)} placeholder="Pabellón" style={{ background: "transparent", border: "none", borderBottom: `1px dashed ${T.line}`, color: T.text, fontSize: 12, outline: "none", width: 140 }} />
              </div>
            </div>
            )}
            <div style={{ display: "flex", alignItems: narrow ? "center" : "flex-start", justifyContent: narrow ? "space-around" : "space-between", flexWrap: "wrap", gap: narrow ? 8 : 14 }}>
              {/* En movil el nombre del equipo ya sale sobre su escudo en el marcador: se ahorra una fila. */}
              {!narrow && (
              <div style={{ display: "flex", alignItems: "center", gap: 10, cursor: "pointer" }} onClick={() => setView("inicio")}>
                <CrestAvatar crest={activeTeam.crest} size={40} onPick={(f) => handleTeamCrestFile(activeTeamId, f)} onReframe={() => handleTeamCrestReframe(activeTeamId, activeTeam.crest)} onRemove={() => handleTeamCrestRemove(activeTeamId)} />
                <div>
                  <div className="oswald" style={{ fontSize: 15, fontWeight: 600, letterSpacing: 0.5 }}>{activeTeam.name}</div>
                  <div style={{ fontSize: 9, color: T.dim, letterSpacing: 1 }}>{activeTeam.subtitle}</div>
                </div>
              </div>
              )}

              {/* score — two symmetric columns so both crests sit at the exact same height */}
              <div style={{ display: "flex", alignItems: "flex-start", gap: 14, ...(narrow ? { flex: "1 1 100%", justifyContent: "center" } : {}) }}>
                <ScoreColumn
                  labelNode={<div style={{ fontSize: 9, color: T.dim, height: 12, overflow: "hidden", whiteSpace: "nowrap", textAlign: "center", textOverflow: "ellipsis" }}>{activeTeam.name || "Equipo"}</div>}
                  crest={<CrestAvatar crest={activeTeam.crest} size={32} onPick={(f) => handleTeamCrestFile(activeTeamId, f)} onReframe={() => handleTeamCrestReframe(activeTeamId, activeTeam.crest)} onRemove={() => handleTeamCrestRemove(activeTeamId)} />}
                  score={<div className="oswald" style={{ fontSize: 26, fontWeight: 700, color: T.red, textAlign: "center" }}>{teamGoals}</div>}
                />
                <div style={{ width: 20, display: "flex", flexDirection: "column", alignItems: "center" }}>
                  <div style={{ height: 12 }} />
                  <div style={{ height: 32, display: "flex", alignItems: "center", justifyContent: "center" }}><span style={{ fontSize: 16, color: T.dim }}>—</span></div>
                </div>
                <ScoreColumn
                  labelNode={<input value={rivalName} onChange={(e) => setRivalName(e.target.value)} style={{ background: "transparent", border: "none", color: T.dim, fontSize: 11, width: 70, height: 12, textAlign: "center", outline: "none" }} />}
                  crest={<CrestAvatar crest={rivalCrest} size={32} onPick={handleRivalCrestFile} onReframe={handleRivalCrestReframe} onRemove={handleRivalCrestRemove} />}
                  score={
                    <div className="oswald" style={{ fontSize: 26, fontWeight: 700, color: T.negative, display: "flex", alignItems: "center", justifyContent: "center", gap: 5 }}>
                      <button onClick={removeRivalGoal} style={iconBtnSm} title="Quitar el último gol rival"><Minus size={11} /></button>
                      {rivalScore}
                      <button onClick={armRivalGoal} style={{ ...iconBtnSm, background: T.negative, color: "#0A0A0A" }} title="Registrar gol rival"><Plus size={11} /></button>
                    </div>
                  }
                />
              </div>

              <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 6 }}>
                <ClockDial seconds={remaining} progress={halfProgress} running={running} half={half} size={narrow ? 76 : 96} />
                {(activeShortHanded.length > 0 || activeRivalShortHanded.length > 0) && (
                  <div style={{ display: "flex", gap: 4, flexWrap: "wrap", justifyContent: "center" }}>
                    {activeShortHanded.map((r) => (
                      <span key={r.id} className="oswald" style={{ background: T.negative, color: "#fff", borderRadius: 7, padding: "2px 7px", fontSize: 11, fontWeight: 700 }} title="Tiempo que queda de nuestra inferioridad">
                        🟥 {fmtClock(restrictionTimeLeft(r))}
                      </span>
                    ))}
                    {activeRivalShortHanded.map((r) => (
                      <span key={r.id} className="oswald" style={{ background: "#2E9BD6", color: "#fff", borderRadius: 7, padding: "2px 7px", fontSize: 11, fontWeight: 700 }} title="Tiempo que queda de superioridad por expulsión del rival">
                        🟦 {fmtClock(restrictionTimeLeft(r))}
                      </span>
                    ))}
                  </div>
                )}
              </div>

              <button onClick={() => { const next = !running; setClockRunning(next); if (next && !matchStartTime) setMatchStartTime(new Date().toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" })); }} style={{ ...bigBtn, background: running ? T.negative : T.red, color: "#0A0A0A", fontSize: narrow ? 20 : 24, fontWeight: 700, padding: narrow ? "18px 26px" : "24px 40px", borderRadius: 16, gap: 12 }}>
                {running ? <Pause size={narrow ? 24 : 32} /> : <Play size={narrow ? 24 : 32} />} {running ? "Pausar" : "Iniciar"}
              </button>
            </div>
            </>
            )}

            {view !== "entrenamiento" && (
            <div style={{ display: "flex", gap: 10, marginTop: 12, alignItems: "center", flexWrap: "wrap" }}>
              {/* Solo 2 partes reglamentarias. La prórroga (2 partes fijas de 3 min,
                  solo para partidos de eliminatoria) se activa cuando se agota el
                  tiempo de la 2ª parte y no se ha pulsado Finalizar partido — en
                  liga, con empate, se finaliza directamente sin tocar este botón. */}
              {half === 1 && (
                <button onClick={startNextHalf} style={ghostBtn}><ChevronRight size={14} /> Empezar 2ª parte</button>
              )}
              {half >= 2 && half < MAX_HALVES && remaining <= 0 && (
                <button onClick={startNextHalf} style={{ ...ghostBtn, borderColor: T.red, color: T.red }}><ChevronRight size={14} /> Empezar {halfLabel(half + 1)} (3 min)</button>
              )}
              {halfUndoValid && (
                <button onClick={undoNextHalf} style={{ ...ghostBtn, borderColor: T.amber, color: T.amber, fontWeight: 700 }} title="Vuelve a la parte anterior, al minuto en que estaba al pulsar el botón">
                  <Undo2 size={14} /> Deshacer: volver a la {halfLabel(halfUndo.prevHalf)} ({fmtClock(Math.max(0, halfMinutesFor(halfUndo.prevHalf, halfLength) * 60 - halfUndo.prevSeconds))})
                </button>
              )}
              {view === "partido" && ["for", "against"].map((team) => {
                const n = timeouts.filter((t) => t.team === team && t.half === half).length;
                const used = half <= 2 && n >= 1;
                return (
                  <button key={team} onClick={() => registerTimeout(team)} title={used ? "Ya usado en esta parte" : "Tiempo muerto: para el reloj y lo anota"} style={{ ...ghostBtn, ...(used ? { opacity: 0.5, textDecoration: "line-through" } : {}) }}>
                    ⏱ T.M. {team === "for" ? "nuestro" : "rival"}{half > 2 && n > 0 ? ` · ${n}` : ""}{used ? " · usado" : ""}
                  </button>
                );
              })}
              {view === "partido" && <ClockAdjust onAdjust={adjustClock} />}
              {view === "partido" && (
                <button onClick={armRivalExpulsion} style={{ ...ghostBtn, borderColor: T.negative, color: T.negative }}><AlertTriangle size={13} /> Expulsión rival</button>
              )}
              {!narrow && <div style={{ width: 1, height: 26, background: T.line }} />}
              <div style={{ display: "flex", gap: 8, flex: narrow ? "1 1 100%" : 1, minWidth: narrow ? 0 : 280 }}>
                <FoulsChip label="Faltas" value={currentTeamFouls} onInc={() => setTeamFouls((v) => ({ ...v, [half]: (v[half] || 0) + 1 }))} onDec={() => setTeamFouls((v) => ({ ...v, [half]: Math.max(0, (v[half] || 0) - 1) }))} />
                <FoulsChip label="Rival" value={currentRivalTeamFouls} onInc={() => setRivalTeamFouls((v) => ({ ...v, [half]: (v[half] || 0) + 1 }))} onDec={() => setRivalTeamFouls((v) => ({ ...v, [half]: Math.max(0, (v[half] || 0) - 1) }))} />
              </div>
              {half <= 2 ? (
                // Cambiar la duración con el partido empezado recalcula el reloj
                // y descuadra las rotaciones y goles ya anotados con la anterior:
                // solo se puede fijar antes de arrancar la 1ª parte.
                <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, color: T.dim }} title={durationLocked ? "La duración solo se puede cambiar antes de empezar el partido" : undefined}>
                  Duración
                  <input
                    type="number" min={1} max={60} value={halfLength} disabled={durationLocked}
                    onChange={(e) => { if (e.target.value === "") return; setHalfLength(clamp(Math.round(Number(e.target.value)) || 1, 1, 60)); }}
                    style={{ width: 52, background: T.surface2, border: `1px solid ${T.line}`, borderRadius: 6, color: T.text, padding: "3px 5px", fontSize: 14, opacity: durationLocked ? 0.5 : 1 }}
                  />
                  min
                </div>
              ) : (
                <div style={{ fontSize: 11, color: T.dim }}>Prórroga: 3 min fijos</div>
              )}
            </div>
            )}
          </div>

          {/* TABS */}
          <div style={{ display: "flex", alignItems: "center", gap: 4, padding: "10px 16px 0", background: T.bg, flexWrap: "wrap" }}>
            <TabBtn active={view === "inicio"} onClick={() => setView("inicio")} icon={Home} label="Inicio" />
            <TabBtn active={view === "partido"} onClick={() => setView("partido")} icon={ClipboardList} label="Partido" />
            <TabBtn active={view === "entrenamiento"} onClick={() => setView("entrenamiento")} icon={Dumbbell} label="Entrenamiento" />
            <TabBtn active={view === "plantilla"} onClick={() => setView("plantilla")} icon={Shirt} label="Plantilla" />
            <TabBtn active={view === "historial"} onClick={() => setView("historial")} icon={History} label="Historial" />
            <div style={{ flex: 1 }} />
            <button onClick={toggleFullscreen} style={{ ...ghostBtn, marginBottom: 8 }} title={isFullscreen ? "Volver a la vista normal" : "Ampliar y aprovechar todo el espacio"}>
              {isFullscreen ? <Minimize2 size={14} /> : <Maximize2 size={14} />} {isFullscreen ? "Vista normal" : "Ampliar vista"}
            </button>
          </div>
        </>
      )}

      <div style={{ padding: view === "inicio" ? 0 : 16 }}>
        {view === "inicio" && (
          <HomeView
            team={activeTeam}
            onPickCrest={(f) => handleTeamCrestFile(activeTeamId, f)}
            onReframeCrest={() => handleTeamCrestReframe(activeTeamId, activeTeam.crest)}
            onRemoveCrest={() => handleTeamCrestRemove(activeTeamId)}
            matches={savedMatches}
            trainings={savedTrainings}
            onNewMatch={startNewMatch}
            onNewTraining={() => { resetTraining(); setView("entrenamiento"); }}
            onGoRoster={() => setView("plantilla")}
            onGoHistory={() => setView("historial")}
            onExport={() => exportClubDataToExcel(savedMatches, savedTrainings, activeTeam.name)}
            onExportGlobal={() => exportGlobalReportToExcel(savedMatches, activeTeam.name)}
            playerCount={players.length}
            onOpenTeams={() => setTeamManagerOpen(true)}
            teamCount={teams.length}
            canInstall={!!installPrompt}
            onInstall={doInstall}
            standalone={standalone}
            updateReady={updateReady}
            onApplyUpdate={applyUpdate}
            onCheckUpdate={checkForUpdateNow}
            matchInProgress={matchInProgress}
            onResumeMatch={() => setView("partido")}
            onOpenBackup={() => setBackupOpen(true)}
            lastBackupAt={lastBackupAt}
            onForceUpdate={() => window.dispatchEvent(new CustomEvent("npa:force-update"))}
          />
        )}

        {view === "partido" && (
          <div className="fadein" style={{ paddingBottom: 90 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 14, flexWrap: "wrap", gap: 8 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <Users size={16} color={T.red} />
                <span className="oswald" style={{ fontSize: 15, fontWeight: 600 }}>En pista: {onCourtCount}/{maxOnCourt}</span>
                {convocados && <span style={{ fontSize: 11, color: T.dim }}>· Convocados: {convocados.length}</span>}
                {sentOffIds.size > 0 && <span style={{ fontSize: 11, color: T.negative }}>· {sentOffIds.size} expulsado{sentOffIds.size === 1 ? "" : "s"}</span>}
              </div>
              <button onClick={() => setConvocatoriaMode(convocados ? "editar" : "nuevo")} style={ghostBtn}><ClipboardList size={13} /> {convocados ? "Editar convocatoria" : "Hacer convocatoria"}</button>
            </div>

            {activeShortHanded.length > 0 && (
              <div style={{ background: "rgba(139,38,53,0.18)", border: `1.5px solid ${T.negative}`, borderRadius: 12, padding: "8px 14px", marginBottom: 14, fontSize: 12, color: T.text }}>
                🟥 Jugando con {maxOnCourt} en pista — {activeShortHanded.length > 1 ? `${activeShortHanded.length} rojas sirviéndose` : "roja sirviéndose"} (2 min de juego o hasta gol del rival)
              </div>
            )}

            {activeRivalShortHanded.length > 0 && (
              <div style={{ background: "rgba(46,155,214,0.18)", border: "1.5px solid #2E9BD6", borderRadius: 12, padding: "8px 14px", marginBottom: 14, fontSize: 12, color: T.text }}>
                🟦 Superioridad por expulsión del rival — {activeRivalShortHanded.length > 1 ? `${activeRivalShortHanded.length} sirviéndose` : "sirviéndose"} (2 min de juego o hasta que marquéis)
              </div>
            )}

            {pendingAction && (
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", background: "rgba(230,57,70,0.18)", border: `1.5px solid ${T.red}`, borderRadius: 12, padding: "10px 14px", marginBottom: 14 }}>
                <span style={{ fontSize: 13, fontWeight: 600, color: T.text }}>Anotando: {pendingAction.label} — toca un jugador</span>
                <button onClick={cancelPendingAction} style={iconBtnSm}><X size={14} /></button>
              </div>
            )}

            {goalWizard && goalWizard.type === "for" && !goalWizard.authorId && (
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", background: "rgba(230,57,70,0.18)", border: `1.5px solid ${T.red}`, borderRadius: 12, padding: "10px 14px", marginBottom: 14 }}>
                <span style={{ fontSize: 13, fontWeight: 600, color: T.text }}>⚽ ¿Quién marcó? — toca un jugador</span>
                <button onClick={registerRivalOwnGoal} style={{ ...ghostBtn, padding: "6px 10px", fontSize: 11, marginLeft: "auto", marginRight: 8, flexShrink: 0 }} title="Gol a favor que mete el propio rival en su puerta: no es de ningún jugador nuestro">Autogol del rival</button>
                <button onClick={cancelGoalWizard} style={iconBtnSm}><X size={14} /></button>
              </div>
            )}

            {zonedActionWizard && !zonedActionWizard.playerId && (
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", background: "rgba(230,57,70,0.18)", border: `1.5px solid ${T.red}`, borderRadius: 12, padding: "10px 14px", marginBottom: 14 }}>
                <span style={{ fontSize: 13, fontWeight: 600, color: T.text }}>{zonedActionWizard.label} — toca un jugador</span>
                <button onClick={cancelZonedWizard} style={iconBtnSm}><X size={14} /></button>
              </div>
            )}

            <div style={{ display: "grid", gridTemplateColumns: narrow ? "repeat(2, minmax(0, 1fr))" : "repeat(auto-fill, minmax(210px, 1fr))", gap: narrow ? 8 : 10 }}>
              {sortedPlayers.filter((p) => (!convocados || convocados.includes(p.id)) && !sentOffIds.has(p.id)).map((p) => {
                const isOn = onCourt.includes(p.id);
                // El acumulado de la parte SIGUE sumando por debajo cada
                // segundo (statsByHalf), porque de ahí salen el resumen, el
                // historial y las exportaciones — eso no cambia. Lo que
                // cambia es lo que se ENSEÑA: mientras el jugador está en
                // pista no interesa verlo subir solo; se muestra congelado en
                // lo que ya llevaba ANTES de esta tanda, y salta de golpe a
                // incluirla en cuanto sale (exactamente en la sustitución).
                const halfSecondsLive = (statsByHalf[half] && statsByHalf[half][p.id] && statsByHalf[half][p.id].seconds) || 0;
                const stint = stintsRef.current.get(p.id);
                const stintSeconds = isOn && stint && stint.half === half ? Math.max(0, stint.startRemaining - remaining) : 0;
                const accumulatedSeconds = isOn ? Math.max(0, halfSecondsLive - stintSeconds) : halfSecondsLive;
                const isKeeperCard = isOn && p.id === keeperOnCourtId;
                return (
                  <PlayerCard
                    key={p.id} player={p} stats={stats[p.id] || emptyStats()} onCourt={isOn}
                    accumulatedSeconds={accumulatedSeconds} stintSeconds={stintSeconds}
                    isKeeperCard={isKeeperCard} isActingKeeper={isKeeperCard && isActingKeeper} compact={narrow}
                    armed={!!pendingAction || !!(goalWizard && goalWizard.type === "for" && !goalWizard.authorId) || !!(zonedActionWizard && !zonedActionWizard.playerId)}
                    onTap={() => handlePlayerTap(p)}
                    onOpenStats={() => setStatPlayer(p.id)}
                  />
                );
              })}
            </div>
          </div>
        )}

        {updateReady && (view === "plantilla" || view === "historial") && <UpdateBanner onApply={applyUpdate} />}

        {view === "plantilla" && (
          <RosterEditor players={players} onImport={importRoster} replaceLocked={matchInProgress} onAdd={addPlayer} onRemove={askRemovePlayer} onSave={savePlayerEdit} onNewFile={handleNewFile} onReframe={handleReframe} />
        )}

        {view === "entrenamiento" && (
          <div className="fadein">
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 14, flexWrap: "wrap", gap: 8 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <Dumbbell size={16} color={T.red} />
                <span className="oswald" style={{ fontSize: 15, fontWeight: 600 }}>Activos: {trainingActive.length}/{players.length}</span>
              </div>
              <div style={{ display: "flex", gap: 8 }}>
                <button onClick={() => setAllTrainingActive(true)} style={ghostBtn}><CheckCheck size={13} /> Activar todos</button>
                <button onClick={() => setAllTrainingActive(false)} style={ghostBtn}>Parar todos</button>
              </div>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(200px,1fr))", gap: 10 }}>
              {players.map((p) => {
                const isActive = trainingActive.includes(p.id);
                const secs = (trainingStats[p.id] && trainingStats[p.id].seconds) || 0;
                return <TrainingPlayerCard key={p.id} player={p} seconds={secs} active={isActive} onToggle={() => toggleTrainingActive(p.id)} />;
              })}
            </div>
          </div>
        )}

        {view === "historial" && (
          <HistoryView
            matches={savedMatches} trainings={savedTrainings} teamId={activeTeamId} teamName={activeTeam.name} teamCrest={activeTeam.crest}
            rosterPlayers={players}
            subTab={historySubTab} onSubTabChange={setHistorySubTab}
            onExport={() => exportClubDataToExcel(savedMatches, savedTrainings, activeTeam.name)}
            onExportGlobal={() => exportGlobalReportToExcel(savedMatches, activeTeam.name)}
            onDeleteMatch={setConfirmDeleteMatch}
            onRestoreMatch={() => loadHistoryFor(activeTeamId)}
            onCreateReport={setReportMetaFor}
            onEditGoal={(match, event) => setEditingSavedGoal({ match, event })}
          />
        )}
      </div>

      {statP && (
        <StatDrawer
          player={statP} stats={stats[statP.id] || emptyStats()}
          canSave={statP.isGK || statP.id === keeperOnCourtId}
          onClose={() => setStatPlayer(null)} onBump={(key, d) => bump(statP.id, key, d)}
        />
      )}

      {cropTarget && <PhotoCropEditor src={cropTarget.src} onCancel={() => setCropTarget(null)} onSave={handleCropSave} />}

      {actionsPopoverOpen && (
        <ActionsPopover onPick={armStatAction} onClose={() => setActionsPopoverOpen(false)} keeperName={(players.find((p) => p.id === keeperOnCourtId) || {}).name} />
      )}

      {cardsPopoverOpen && (
        <CardsPopover onPick={armCardAction} onClose={() => setCardsPopoverOpen(false)} />
      )}

      {goalWizard && (goalWizard.type === "against" || goalWizard.authorId) && !goalWizard.phase && (
        <GoalPhasePopover
          goalWizard={goalWizard}
          onPick={choosePhase}
          onClose={cancelGoalWizard}
        />
      )}

      {goalWizard && goalWizard.type === "for" && goalWizard.phase && !goalWizard.assistChosen && (
        <AssistPopover
          goalWizard={goalWizard}
          players={players.filter((p) => onCourt.includes(p.id) && p.id !== goalWizard.authorId)}
          onPick={chooseAssist}
          onClose={cancelGoalWizard}
        />
      )}

      {goalWizard && goalWizard.type === "for" && goalWizard.assistChosen && (
        <PitchZonePicker wizard={{ label: "Gol", playerName: goalWizard.authorName }} onPick={finalizeGoalZone} onClose={cancelGoalWizard} />
      )}

      {zonedActionWizard && zonedActionWizard.playerId && (
        <PitchZonePicker wizard={zonedActionWizard} onPick={finalizeZonedAction} onClose={cancelZonedWizard} />
      )}

      {convocatoriaMode && (
        <ConvocatoriaModal
          players={players}
          initialSelected={convocados}
          mode={convocatoriaMode}
          onConfirm={(ids) => confirmConvocatoria(ids, convocatoriaMode)}
          onAddPlayer={addPlayerQuick}
          onClose={() => setConvocatoriaMode(null)}
        />
      )}

      {backupOpen && (
        <BackupModal
          onExported={markBackupDone}
          onClose={() => setBackupOpen(false)}
          showToast={showToast}
          clockBusy={running || trainingRunning}
          matchInProgress={matchInProgress}
          onBeforeExport={() => { commitTime(); commitTrainingTime(); return saveDraftNow(); }}
        />
      )}

      {pendingDrafts && (
        <DraftRecoveryModal
          drafts={pendingDrafts}
          teamName={activeTeam.name}
          onResumeMatch={resumeMatchDraft}
          onDiscardMatch={discardMatchDraft}
          onResumeTraining={resumeTrainingDraft}
          onDiscardTraining={discardTrainingDraft}
        />
      )}

      {subPickerFor && (
        <SubstitutionPicker
          incoming={subPickerFor}
          // El portero aparece en la lista igual que cualquier otro — se
          // puede cambiar tocando su propia tarjeta en pista (selector
          // dedicado) o, como aquí, eligiéndolo directamente al meter a
          // otro jugador. Va marcado aparte para que se note qué es.
          onCourtPlayers={players.filter((p) => onCourt.includes(p.id))}
          keeperOnCourtId={keeperOnCourtId}
          stats={stats}
          onPick={doSubstitution}
          onClose={() => setSubPickerFor(null)}
        />
      )}

      {goalkeeperSwapFor && (
        <GoalkeeperSwapModal
          outgoing={goalkeeperSwapFor}
          benchPlayers={players.filter((p) => !onCourt.includes(p.id) && !sentOffIds.has(p.id) && (!convocados || convocados.includes(p.id)))}
          stats={stats}
          onPick={doGoalkeeperSwap}
          onClose={() => setGoalkeeperSwapFor(null)}
        />
      )}

      {keeperRedPrompt && (
        <div style={overlayStyle} onClick={() => setKeeperRedPrompt(false)}>
          <div style={{ ...modalCard, maxWidth: 460 }} onClick={(e) => e.stopPropagation()} className="fadein">
            <div className="oswald" style={{ fontSize: 17, fontWeight: 600, marginBottom: 4 }}>🟥 Portero expulsado</div>
            <div style={{ fontSize: 12, color: T.dim, lineHeight: 1.5, marginBottom: 12 }}>
              Es una expulsión normal: jugáis con uno menos 2 minutos de juego o hasta que os marquen, y el expulsado no puede volver a jugar este partido.
              Podéis meter al portero suplente (sale un jugador de pista) o poner de portero a uno de los que siguen en pista.
            </div>
            {(() => {
              const benchKeepers = players.filter((p) => (p.isGK || p.position === "POR") && !onCourt.includes(p.id) && !sentOffIds.has(p.id) && (!convocados || convocados.includes(p.id)));
              return (
                <>
                  <div style={{ fontSize: 11, fontWeight: 600, color: T.dim, textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 6 }}>Meter al portero suplente</div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 12 }}>
                    {benchKeepers.length === 0 && <div style={{ fontSize: 12, color: T.dim }}>No hay otro portero convocado en el banquillo.</div>}
                    {benchKeepers.map((p) => (
                      <button key={p.id} onClick={() => { setKeeperRedPrompt(false); setSubPickerFor(p); }} style={{ display: "flex", alignItems: "center", gap: 10, background: "rgba(44,95,168,0.18)", border: `1.5px solid ${T.gk}`, borderRadius: 10, padding: "9px 12px", cursor: "pointer", textAlign: "left" }}>
                        <Avatar player={p} size={30} />
                        <span style={{ fontSize: 14, fontWeight: 600, flex: 1, color: T.text }}>{p.name} entra de portero — elegir quién sale</span>
                        <span className="oswald" style={{ fontSize: 16, fontWeight: 700, color: T.red }}>{p.number}</span>
                      </button>
                    ))}
                  </div>
                  <div style={{ fontSize: 11, fontWeight: 600, color: T.dim, textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 6 }}>O poner de portero a uno de pista</div>
                </>
              );
            })()}
            <div style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 12 }}>
              {players.filter((p) => onCourt.includes(p.id)).map((p) => (
                <button key={p.id} onClick={() => { setChosenGoalkeeperId(p.id); setKeeperRedPrompt(false); showToast(`${p.name} se pone de portero-jugador`); saveDraftNow(); }} style={{ display: "flex", alignItems: "center", gap: 10, background: T.surface2, border: `1.5px solid ${T.line}`, borderRadius: 10, padding: "9px 12px", cursor: "pointer", textAlign: "left" }}>
                  <Avatar player={p} size={30} />
                  <span style={{ fontSize: 14, fontWeight: 600, flex: 1, color: T.text }}>{p.name}</span>
                  <span className="oswald" style={{ fontSize: 16, fontWeight: 700, color: T.red }}>{p.number}</span>
                </button>
              ))}
            </div>
            <button onClick={() => setKeeperRedPrompt(false)} style={{ ...ghostBtn, width: "100%", justifyContent: "center" }}>Más tarde</button>
          </div>
        </div>
      )}

      {summaryOpen && (
        <SummaryModal
          players={sortedPlayers} stats={stats} statsByHalf={statsByHalf} goalEvents={goalEvents} disciplineEvents={disciplineEvents} zonedEvents={zonedEvents}
          rotations={rotations} openStints={[...stintsRef.current.entries()]} currentRemaining={remaining}
          onClose={() => setSummaryOpen(false)}
          onEditGoal={setEditingGoal}
        />
      )}

      {editingGoal && (
        <GoalEditModal
          event={editingGoal} players={sortedPlayers} onSave={saveGoalEdit} onClose={() => setEditingGoal(null)}
          presentHalves={matchHalvesPresent({ goalEvents, disciplineEvents, zonedEvents })} halfLength={halfLength}
        />
      )}

      {editingSavedGoal && (
        <GoalEditModal
          event={editingSavedGoal.event} players={players} onSave={saveSavedGoalEdit} onClose={() => setEditingSavedGoal(null)}
          presentHalves={matchHalvesPresent(editingSavedGoal.match)} halfLength={editingSavedGoal.match.halfLength}
        />
      )}

      {teamManagerOpen && (
        <TeamManagerModal
          teams={teams} activeTeamId={activeTeamId}
          onSelect={switchTeam}
          onFieldChange={editTeamField}
          onFieldBlur={commitTeams}
          onPickCrest={handleTeamCrestFile}
          onReframeCrest={handleTeamCrestReframe}
          onRemoveCrest={handleTeamCrestRemove}
          onAdd={addTeamAction}
          onRemove={askRemoveTeam}
          onClose={() => setTeamManagerOpen(false)}
        />
      )}

      {confirmRemoveTeam && (
        <div style={{ ...overlayStyle, alignItems: "center", zIndex: 96 }} onClick={() => setConfirmRemoveTeam(null)}>
          <div style={{ ...modalCard, maxWidth: 340, borderRadius: 16 }} onClick={(e) => e.stopPropagation()}>
            <div className="oswald" style={{ fontSize: 18, fontWeight: 600, marginBottom: 8 }}>¿Borrar el equipo «{confirmRemoveTeam.name}»?</div>
            <div style={{ fontSize: 13, color: T.dim, marginBottom: 18 }}>
              Se borrarán su plantilla con las fotos, todos sus partidos y entrenos guardados y cualquier partido a medias.
              <strong style={{ color: T.negative }}> No se puede deshacer.</strong> Si dudas, crea antes una copia de seguridad.
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <button onClick={() => setConfirmRemoveTeam(null)} style={{ ...ghostBtn, flex: 1, justifyContent: "center" }}>Cancelar</button>
              <button onClick={() => removeTeamAction(confirmRemoveTeam.id)} style={{ ...bigBtn, flex: 1, justifyContent: "center", background: T.negative, color: T.white }}><Trash2 size={15} /> Borrar</button>
            </div>
          </div>
        </div>
      )}

      {confirmRemovePlayer && (
        <div style={{ ...overlayStyle, alignItems: "center", zIndex: 96 }} onClick={() => setConfirmRemovePlayer(null)}>
          <div style={{ ...modalCard, maxWidth: 340, borderRadius: 16 }} onClick={(e) => e.stopPropagation()}>
            <div className="oswald" style={{ fontSize: 18, fontWeight: 600, marginBottom: 8 }}>¿Quitar a {confirmRemovePlayer.name} de la plantilla?</div>
            <div style={{ fontSize: 13, color: T.dim, marginBottom: 18 }}>
              Los partidos ya guardados conservan sus datos.
              {matchInProgress && <> <strong style={{ color: T.amber }}>Si hay un partido en marcha, sus estadísticas de ese partido no se guardarán.</strong></>}
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <button onClick={() => setConfirmRemovePlayer(null)} style={{ ...ghostBtn, flex: 1, justifyContent: "center" }}>Cancelar</button>
              <button onClick={() => removePlayer(confirmRemovePlayer.id)} style={{ ...bigBtn, flex: 1, justifyContent: "center", background: T.negative, color: T.white }}><Trash2 size={15} /> Quitar</button>
            </div>
          </div>
        </div>
      )}

      {view === "partido" && (
        <QuickActionBar
          hasLastEvent={undoStack.length > 0}
          onGoal={armGoal}
          onOpenActions={() => setActionsPopoverOpen(true)}
          onOpenCards={() => setCardsPopoverOpen(true)}
          onOpenSummary={() => setSummaryOpen(true)}
          onUndo={undoLast}
          onFinish={() => setConfirmEnd(true)}
          compact={narrow}
          last={(() => {
            // Solo justo después de marcar: al cancelar, editar o cerrar desaparece.
            if (!lastEvent && !lastGoalEvent) return null;
            const entry = undoStack[undoStack.length - 1];
            const info = describeRecord(entry, {
              goalEvents, disciplineEvents, zonedEvents, timeouts, players,
              actionLabels: { ...ZONED_LABEL, ...DISCIPLINE_LABEL, ...GK_ACTION_LABEL }, zoneLabels: PITCH_ZONE_LABEL,
            });
            if (!info) return null;
            const close = () => { setLastEvent(null); setLastGoalEvent(null); };
            return {
              ...info,
              onClose: close,
              onCancel: undoLast,
              onEdit: () => {
                close();
                if (entry.kind === "goal") setEditingGoal(goalEvents.find((e) => e.id === entry.id));
                else setEditingAction(entry);
              },
            };
          })()}
        />
      )}

      {editingAction && (
        <ActionEditModal
          info={describeRecord(editingAction, { disciplineEvents, zonedEvents, players, actionLabels: { ...ZONED_LABEL, ...DISCIPLINE_LABEL, ...GK_ACTION_LABEL }, zoneLabels: PITCH_ZONE_LABEL })}
          playerId={editingAction.playerId}
          players={sortedPlayers.filter((p) => !convocados || convocados.includes(p.id))}
          onSave={saveActionEdit} onClose={() => setEditingAction(null)}
        />
      )}

      {view === "entrenamiento" && (
        <button onClick={() => setConfirmEndTraining(true)} style={{ position: "fixed", bottom: `calc(20px + env(safe-area-inset-bottom, 0px))`, right: 20, zIndex: 80, ...bigBtn, background: T.white, color: T.bg, boxShadow: "0 8px 24px rgba(0,0,0,0.5)", padding: "13px 20px" }}>
          <Save size={17} /> Finalizar entrenamiento
        </button>
      )}

      {confirmEnd && (
        <div style={overlayStyle} onClick={() => setConfirmEnd(false)}>
          <div style={{ ...modalCard, maxWidth: 340 }} onClick={(e) => e.stopPropagation()}>
            <div className="oswald" style={{ fontSize: 18, fontWeight: 600, marginBottom: 8 }}>¿Finalizar partido?</div>
            <div style={{ fontSize: 13, color: T.dim, marginBottom: 18 }}>Se guardará el resultado y las estadísticas de cada jugador en el historial de {activeTeam.name}. El marcador y los minutos se reiniciarán.</div>
            {finishChecks.length > 0 && (
              <div role="status" style={{ background: T.surface2, border: `1px solid ${T.line}`, borderRadius: 10, padding: "8px 10px", marginBottom: 14, display: "flex", flexDirection: "column", gap: 6 }}>
                <div style={{ fontSize: 11, fontWeight: 700, color: T.amber, textTransform: "uppercase", letterSpacing: 0.4 }}>Conviene revisar</div>
                {finishChecks.map((c, i) => <div key={i} style={{ fontSize: 12, color: c.level === "warn" ? T.text : T.dim, lineHeight: 1.4 }}>{c.level === "warn" ? "⚠ " : "· "}{c.text}</div>)}
                <div style={{ fontSize: 11, color: T.dim }}>Son avisos: puedes guardar igualmente.</div>
              </div>
            )}
            <div style={{ display: "flex", gap: 8 }}>
              <button onClick={() => setConfirmEnd(false)} style={{ ...ghostBtn, flex: 1, justifyContent: "center" }}>Cancelar</button>
              <button onClick={finishMatch} style={{ ...bigBtn, flex: 1, justifyContent: "center", background: T.red, color: "#0A0A0A" }}>Guardar y finalizar</button>
            </div>
          </div>
        </div>
      )}

      {confirmDeleteMatch && (
        <div style={overlayStyle} onClick={() => setConfirmDeleteMatch(null)}>
          <div style={{ ...modalCard, maxWidth: 340 }} onClick={(e) => e.stopPropagation()}>
            <div className="oswald" style={{ fontSize: 18, fontWeight: 600, marginBottom: 8 }}>¿Borrar este partido?</div>
            <div style={{ fontSize: 13, color: T.dim, marginBottom: 18 }}>
              {confirmDeleteMatch.rivalName || "Rival"} · {new Date(confirmDeleteMatch.date).toLocaleDateString("es-ES", { day: "2-digit", month: "long", year: "numeric" })}.
              Se borrará del historial de {activeTeam.name}, junto con sus estadísticas y goles. Podrás recuperarlo desde la Papelera, al final de la lista de partidos.
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <button onClick={() => setConfirmDeleteMatch(null)} style={{ ...ghostBtn, flex: 1, justifyContent: "center" }}>Cancelar</button>
              <button onClick={() => deleteMatch(confirmDeleteMatch.date)} style={{ ...bigBtn, flex: 1, justifyContent: "center", background: T.negative, color: T.white }}><Trash2 size={15} /> Borrar</button>
            </div>
          </div>
        </div>
      )}

      {reportMetaFor && (
        <ReportMetaModal match={reportMetaFor} onClose={() => setReportMetaFor(null)} onGenerate={generateReport} />
      )}

      {viewingReport && (
        <MatchReportView html={viewingReport.html} title={viewingReport.title} fileName={viewingReport.fileName} matchData={viewingReport.matchData} teamName={viewingReport.teamName} onExportError={() => showToast("No se pudo exportar el PDF — prueba con Imprimir")} onClose={() => setViewingReport(null)} />
      )}

      {confirmEndTraining && (
        <div style={overlayStyle} onClick={() => setConfirmEndTraining(false)}>
          <div style={{ ...modalCard, maxWidth: 340 }} onClick={(e) => e.stopPropagation()}>
            <div className="oswald" style={{ fontSize: 18, fontWeight: 600, marginBottom: 8 }}>¿Finalizar entrenamiento?</div>
            <div style={{ fontSize: 13, color: T.dim, marginBottom: 18 }}>Se guardará el tiempo de actividad de cada jugador en el historial de {activeTeam.name}. La sesión se reiniciará.</div>
            <div style={{ display: "flex", gap: 8 }}>
              <button onClick={() => setConfirmEndTraining(false)} style={{ ...ghostBtn, flex: 1, justifyContent: "center" }}>Cancelar</button>
              <button onClick={finishTraining} style={{ ...bigBtn, flex: 1, justifyContent: "center", background: T.red, color: "#0A0A0A" }}>Guardar y finalizar</button>
            </div>
          </div>
        </div>
      )}

      {toast && (
        // Arriba, no abajo: pegado al suelo se montaba encima de la barra de
        // Gol/Resumen/Acciones/Deshacer, justo lo que hay que volver a tocar
        // nada más marcar algo -- muy incómodo en mitad de un partido.
        <div style={{ position: "fixed", top: `calc(14px + env(safe-area-inset-top, 0px))`, left: "50%", transform: "translateX(-50%)", background: T.surface3, border: `1px solid ${T.line}`, color: T.text, padding: "10px 16px", borderRadius: 10, fontSize: 13, boxShadow: "0 8px 24px rgba(0,0,0,0.4)", zIndex: 100, maxWidth: "90vw", textAlign: "center" }}>
          {toast}
        </div>
      )}
    </div>
  );
}

/* SUBCOMPONENTS ---------------------------------------------------- */

/* Copia de seguridad: pasar los datos a otra tablet o recuperarlos.
   Importar es destructivo, asi que nunca se aplica nada sin ver antes qué trae
   la copia y elegir explícitamente cómo entra. */
function BackupModal({ onClose, showToast, clockBusy, matchInProgress, onBeforeExport, onExported }) {
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState(null); // copia leída, esperando confirmación
  const [error, setError] = useState(null);
  const fileRef = useRef(null);

  const exportar = async () => {
    setBusy(true); setError(null);
    try {
      if (onBeforeExport) await onBeforeExport();
      const backup = await buildBackup();
      const resumen = summarizeBackup(backup);
      if (!resumen.equipos.length) { setError("No hay nada que copiar todavía."); return; }
      const res = await shareOrDownload(JSON.stringify(backup), backupFileName());
      if (res === "cancelado") return;
      if (onExported) onExported();
      showToast(res === "compartido" ? "Copia compartida" : "Copia guardada en Descargas");
    } catch (e) {
      setError("No se pudo crear la copia: " + (e && e.message ? e.message : "error desconocido"));
    } finally { setBusy(false); }
  };

  const elegirArchivo = async (file) => {
    if (!file) return;
    setError(null);
    try {
      const backup = await readBackupFile(file);
      setPending({ backup, resumen: summarizeBackup(backup) });
    } catch (e) { setError(e.message); }
  };

  const importar = async (mode) => {
    if (!pending) return;
    setBusy(true); setError(null);
    try {
      await applyBackup(pending.backup, mode);
      showToast("Copia importada — recargando…");
      // Recargar es lo más limpio: la app vuelve a leer todo desde cero y no
      // queda nada del estado anterior en pantalla.
      setTimeout(() => window.location.reload(), 600);
    } catch (e) {
      setError("No se pudo importar: " + (e && e.message ? e.message : "error desconocido"));
      setBusy(false);
    }
  };

  const fecha = (iso) => { try { return new Date(iso).toLocaleString("es-ES", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }); } catch (e) { return ""; } };

  return (
    <div style={{ ...overlayStyle, alignItems: "center" }} onClick={busy ? undefined : onClose}>
      <div style={{ ...modalCard, maxWidth: 480, borderRadius: 16, maxHeight: "86vh", overflowY: "auto" }} onClick={(e) => e.stopPropagation()} className="fadein">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
          <div className="oswald" style={{ fontSize: 18, fontWeight: 600 }}>Copia de seguridad</div>
          <button onClick={onClose} style={iconBtnSm}><X size={16} /></button>
        </div>
        <div style={{ fontSize: 12, color: T.dim, lineHeight: 1.5, marginBottom: 16 }}>
          Los datos viven solo en este dispositivo. Una copia sirve para pasárselos a otra persona
          y para no perderlos si el dispositivo se rompe.
        </div>

        {error && (
          <div style={{ background: "rgba(139,38,53,0.25)", border: `1px solid ${T.negative}`, borderRadius: 10, padding: "10px 12px", fontSize: 12, marginBottom: 12, display: "flex", gap: 8, alignItems: "flex-start" }}>
            <AlertTriangle size={14} color={T.negative} style={{ flexShrink: 0, marginTop: 1 }} />
            <span>{error}</span>
          </div>
        )}

        {!pending && (
          <>
            <div style={{ background: T.surface2, border: `1px solid ${T.line}`, borderRadius: 12, padding: 14, marginBottom: 10 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 4 }}>
                <Share2 size={15} color={T.red} />
                <span className="oswald" style={{ fontSize: 15, fontWeight: 600 }}>Crear copia</span>
              </div>
              <div style={{ fontSize: 12, color: T.dim, lineHeight: 1.5, marginBottom: 12 }}>
                Genera un archivo con todo: equipos, plantillas, fotos, partidos y entrenos.
                {matchInProgress && <><br /><strong style={{ color: T.amber }}>El partido en curso no entra en la copia</strong> — termínalo antes si quieres incluirlo.</>}
              </div>
              <button onClick={exportar} disabled={busy} style={{ ...bigBtn, background: T.red, color: "#0A0A0A", opacity: busy ? 0.6 : 1, cursor: busy ? "default" : "pointer" }}>
                <Share2 size={15} /> {busy ? "Preparando…" : "Crear y compartir copia"}
              </button>
            </div>

            <div style={{ background: T.surface2, border: `1px solid ${T.line}`, borderRadius: 12, padding: 14 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 4 }}>
                <Upload size={15} color={T.text} />
                <span className="oswald" style={{ fontSize: 15, fontWeight: 600 }}>Importar copia</span>
              </div>
              <div style={{ fontSize: 12, color: T.dim, lineHeight: 1.5, marginBottom: 12 }}>
                {clockBusy
                  ? "Para el reloj antes de importar: al cargar una copia se recarga la app."
                  : "Elige el archivo que te hayan pasado. Antes de aplicar nada verás qué contiene."}
              </div>
              <button onClick={() => fileRef.current && fileRef.current.click()} disabled={busy || clockBusy} style={{ ...ghostBtn, borderColor: clockBusy ? T.line : T.text, opacity: busy || clockBusy ? 0.5 : 1, cursor: busy || clockBusy ? "default" : "pointer" }}>
                <Upload size={14} /> Elegir archivo de copia
              </button>
              <input ref={fileRef} type="file" accept="application/json,.json" style={{ display: "none" }}
                onChange={(e) => { elegirArchivo(e.target.files && e.target.files[0]); e.target.value = ""; }} />
            </div>
          </>
        )}

        {pending && (
          <div>
            <div style={{ background: T.surface2, border: `1.5px solid ${T.red}`, borderRadius: 12, padding: 14, marginBottom: 12 }}>
              <div style={{ fontSize: 10, color: T.dim, textTransform: "uppercase", letterSpacing: 0.5 }}>
                Copia del {fecha(pending.resumen.creada)} · {fmtBytes(pending.resumen.bytes)}
              </div>
              <div className="oswald" style={{ fontSize: 16, fontWeight: 600, margin: "6px 0 4px" }}>
                {pending.resumen.equipos.length} equipo{pending.resumen.equipos.length === 1 ? "" : "s"} · {pending.resumen.jugadores} jugadores
              </div>
              <div style={{ fontSize: 12, color: T.dim }}>
                {pending.resumen.partidos} partido{pending.resumen.partidos === 1 ? "" : "s"} · {pending.resumen.entrenos} entreno{pending.resumen.entrenos === 1 ? "" : "s"}
              </div>
              <div style={{ fontSize: 11, color: T.dim, marginTop: 8 }}>
                {pending.resumen.equipos.map((t) => t.name).join(" · ")}
              </div>
            </div>

            <div style={{ fontSize: 12, color: T.text, fontWeight: 600, marginBottom: 8 }}>¿Cómo quieres importarla?</div>

            <button onClick={() => importar("anadir")} disabled={busy} style={{ width: "100%", textAlign: "left", background: T.surface2, border: `1.5px solid ${T.line}`, borderRadius: 12, padding: 14, cursor: busy ? "default" : "pointer", color: T.text, marginBottom: 8 }}>
              <div className="oswald" style={{ fontSize: 15, fontWeight: 600, marginBottom: 4 }}>Añadir estos equipos</div>
              <div style={{ fontSize: 11, color: T.dim, lineHeight: 1.5 }}>
                Los equipos que ya tengas y no vengan en la copia no se tocan. Si un equipo ya estaba,
                su plantilla pasa a ser la de la copia y sus partidos se suman a los que hubiera.
              </div>
            </button>

            <button onClick={() => importar("reemplazar")} disabled={busy} style={{ width: "100%", textAlign: "left", background: "rgba(139,38,53,0.18)", border: `1.5px solid ${T.negative}`, borderRadius: 12, padding: 14, cursor: busy ? "default" : "pointer", color: T.text, marginBottom: 12 }}>
              <div className="oswald" style={{ fontSize: 15, fontWeight: 600, marginBottom: 4, display: "flex", alignItems: "center", gap: 6 }}>
                <AlertTriangle size={14} color={T.negative} /> Reemplazar todo
              </div>
              <div style={{ fontSize: 11, color: T.dim, lineHeight: 1.5 }}>
                Borra lo que haya ahora en este dispositivo y la deja igual que la que hizo la copia.
                Es lo que se quiere en un dispositivo nuevo. <strong style={{ color: T.negative }}>No se puede deshacer.</strong>
              </div>
            </button>

            <button onClick={() => { setPending(null); setError(null); }} disabled={busy} style={{ ...ghostBtn, width: "100%", justifyContent: "center" }}>
              Cancelar
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/* Aviso al abrir la app si quedó un partido o un entreno sin cerrar. */
function DraftRecoveryModal({ drafts, teamName, onResumeMatch, onDiscardMatch, onResumeTraining, onDiscardTraining }) {
  const when = (iso) => {
    try {
      const d = new Date(iso);
      return d.toLocaleString("es-ES", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
    } catch (e) { return ""; }
  };
  const m = drafts.match;
  const t = drafts.training;
  return (
    <div style={{ ...overlayStyle, alignItems: "center", zIndex: 95 }}>
      <div style={{ ...modalCard, maxWidth: 440, borderRadius: 16 }} className="fadein">
        <div className="oswald" style={{ fontSize: 19, fontWeight: 600, marginBottom: 4 }}>Hay algo sin terminar</div>
        <div style={{ fontSize: 12, color: T.dim, marginBottom: 16 }}>
          La app guarda sola lo que va pasando, así que esto sigue aquí aunque se cerrara el navegador o se apagara el dispositivo.
        </div>

        {m && (
          <div style={{ background: T.surface2, border: `1.5px solid ${T.red}`, borderRadius: 12, padding: 14, marginBottom: 10 }}>
            <div style={{ fontSize: 10, color: T.dim, textTransform: "uppercase", letterSpacing: 0.5 }}>Partido · guardado {when(m.savedAt)}</div>
            <div className="oswald" style={{ fontSize: 17, fontWeight: 600, margin: "4px 0 2px" }}>
              {teamName || ""} {Object.values(m.stats || {}).reduce((s, x) => s + (x.goals || 0), 0)} — {m.rivalScore || 0} {m.rivalName || ""}
            </div>
            <div style={{ fontSize: 11, color: T.dim, marginBottom: 12 }}>
              {halfLabel(m.half)} · {fmtClock(Math.max(0, halfMinutesFor(m.half, m.halfLength || 20) * 60 - (m.seconds || 0)))} por jugar
              {(m.goalEvents || []).length ? ` · ${m.goalEvents.length} gol${m.goalEvents.length === 1 ? "" : "es"} registrado${m.goalEvents.length === 1 ? "" : "s"}` : ""}
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <button onClick={onDiscardMatch} style={{ ...ghostBtn, flex: 1, justifyContent: "center" }}><Trash2 size={13} /> Descartar</button>
              <button onClick={() => onResumeMatch(m)} style={{ ...bigBtn, flex: 2, justifyContent: "center", background: T.red, color: "#0A0A0A" }}><Play size={15} /> Retomar partido</button>
            </div>
          </div>
        )}

        {t && (
          <div style={{ background: T.surface2, border: `1.5px solid ${T.line}`, borderRadius: 12, padding: 14 }}>
            <div style={{ fontSize: 10, color: T.dim, textTransform: "uppercase", letterSpacing: 0.5 }}>Entrenamiento · guardado {when(t.savedAt)}</div>
            <div className="oswald" style={{ fontSize: 17, fontWeight: 600, margin: "4px 0 12px" }}>Duración: {fmtMin(t.trainingSeconds || 0)}</div>
            <div style={{ display: "flex", gap: 8 }}>
              <button onClick={onDiscardTraining} style={{ ...ghostBtn, flex: 1, justifyContent: "center" }}><Trash2 size={13} /> Descartar</button>
              <button onClick={() => onResumeTraining(t)} style={{ ...bigBtn, flex: 2, justifyContent: "center", background: T.white, color: T.bg }}><Play size={15} /> Retomar entreno</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/* Bottom quick-action bar for the Partido tab: tap an action, then tap a player to record it. */
/* Corregir jugador y zona de una acción recién marcada. */
function ActionEditModal({ info, playerId, players, onSave, onClose }) {
  const [player, setPlayer] = useState(playerId);
  const [zone, setZone] = useState(info.zone || "");
  const field = { display: "block", width: "100%", marginTop: 4, background: T.surface2, border: `1px solid ${T.line}`, borderRadius: 8, color: T.text, padding: "8px 10px", minHeight: 44, fontSize: 14 };
  const label = { display: "block", marginBottom: 12, fontSize: 12, color: T.dim };
  return (
    <div style={overlayStyle} onClick={onClose}>
      <div style={{ ...modalCard, maxWidth: 360 }} onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Editar registro">
        <div className="oswald" style={{ fontSize: 18, fontWeight: 600, marginBottom: 4 }}>Editar registro</div>
        <div style={{ fontSize: 12, color: T.dim, marginBottom: 14 }}>{info.text}</div>
        <label style={label}>Jugador
          <select value={player} onChange={(e) => setPlayer(e.target.value)} style={field}>
            {players.map((p) => <option key={p.id} value={p.id}>{p.number} · {p.name}</option>)}
          </select>
        </label>
        {info.zone && (
          <label style={label}>Zona
            <select value={zone} onChange={(e) => setZone(e.target.value)} style={field}>
              {PITCH_ZONES_FINE.map((z) => <option key={z.key} value={z.key}>{PITCH_ZONE_LABEL[z.key]}</option>)}
            </select>
          </label>
        )}
        <div style={{ display: "flex", gap: 8 }}>
          <button onClick={onClose} style={{ ...ghostBtn, flex: 1, justifyContent: "center" }}>Cerrar</button>
          <button onClick={() => onSave({ playerId: player, zone })} style={{ ...ghostBtn, flex: 1, justifyContent: "center", background: T.red, borderColor: T.red, color: "#fff", fontWeight: 700 }}>Guardar</button>
        </div>
      </div>
    </div>
  );
}

function QuickActionBar({ hasLastEvent, onGoal, onOpenActions, onOpenCards, onOpenSummary, onUndo, onFinish, last = null, compact = false }) {
  // En movil los 6 controles caben en UNA fila (antes saltaban a dos y la barra
  // fija se comia ~175 px de una pantalla de 844).
  return (
    <div style={{ position: "fixed", bottom: 0, left: 0, right: 0, zIndex: 80, background: T.surface, borderTop: `1px solid ${T.line}`, padding: `${compact ? 6 : 10}px ${compact ? 8 : 14}px calc(${compact ? 6 : 10}px + env(safe-area-inset-bottom, 0px))`, boxShadow: "0 -8px 24px rgba(0,0,0,0.35)" }}>
      {last && (
        <div role="status" style={{ display: "flex", alignItems: "center", gap: 8, maxWidth: 700, margin: "0 auto 8px", background: T.surface2, border: `1px solid ${T.line}`, borderRadius: 10, padding: "4px 4px 4px 12px" }}>
          <div style={{ flex: 1, minWidth: 0, fontSize: 13, fontWeight: 600, lineHeight: 1.3 }}>✓ {last.text}</div>
          {last.editable && <button onClick={last.onEdit} style={{ ...ghostBtn, minHeight: 40, flexShrink: 0 }}>Editar</button>}
          <button onClick={last.onCancel} style={{ ...ghostBtn, minHeight: 40, flexShrink: 0, borderColor: T.red, color: T.red, fontWeight: 700 }}>Cancelar</button>
          <button onClick={last.onClose} aria-label="Cerrar aviso" style={{ ...iconBtnSm, flexShrink: 0 }}><X size={14} /></button>
        </div>
      )}
      <div style={{ display: "flex", alignItems: "center", justifyContent: compact ? "space-between" : "center", gap: compact ? 2 : 20, maxWidth: 700, margin: "0 auto", flexWrap: compact ? "nowrap" : "wrap" }}>
        <QuickActionButton compact={compact} icon={() => <span style={{ fontSize: 20 }}>⚽</span>} label="Gol" onClick={onGoal} accent={T.red} />
        <QuickActionButton compact={compact} icon={ClipboardList} label="Resumen" onClick={onOpenSummary} />
        <QuickActionButton compact={compact} icon={Footprints} label="Acciones" onClick={onOpenActions} />
        <QuickActionButton compact={compact} icon={(p) => <Square {...p} />} label="Tarjeta" onClick={onOpenCards} accent={T.amber} />
        <QuickActionButton compact={compact} icon={Undo2} label="Deshacer" onClick={onUndo} disabled={!hasLastEvent} />
        <button onClick={onFinish} style={{ ...bigBtn, background: T.white, color: T.bg, padding: compact ? "12px 11px" : "12px 18px", marginLeft: compact ? 2 : 8, fontSize: compact ? 12 : 13, flexShrink: 0 }}>
          <Save size={16} /> Finalizar
        </button>
      </div>
    </div>
  );
}

function QuickActionButton({ icon: Icon, label, onClick, accent, disabled, compact = false }) {
  return (
    <button onClick={onClick} disabled={disabled} style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 3, background: "none", border: "none", cursor: disabled ? "default" : "pointer", opacity: disabled ? 0.4 : 1, padding: compact ? "2px 1px" : "4px 6px", minWidth: 0 }}>
      <div style={{ width: 46, height: 46, borderRadius: "50%", background: T.surface3, display: "flex", alignItems: "center", justifyContent: "center", border: `1.5px solid ${accent || T.line}` }}>
        <Icon size={20} color={accent || T.text} />
      </div>
      <span style={{ fontSize: 9, color: T.dim, fontWeight: 600 }}>{label}</span>
    </button>
  );
}

function ActionsPopover({ onPick, onClose, keeperName }) {
  return (
    <div style={overlayStyle} onClick={onClose}>
      <div style={{ ...modalCard, maxWidth: 360 }} onClick={(e) => e.stopPropagation()} className="fadein">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
          <div className="oswald" style={{ fontSize: 17, fontWeight: 600 }}>¿Qué acción?</div>
          <button onClick={onClose} style={iconBtnSm}><X size={16} /></button>
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
          {QUICK_STAT_ACTIONS.map((a) => {
            const Icon = a.icon;
            return (
              <button key={a.key} onClick={() => onPick(a.key, a.label)} style={{ display: "flex", alignItems: "center", gap: 8, background: T.surface2, border: `1px solid ${T.line}`, borderRadius: 10, padding: "10px 12px", cursor: "pointer", color: T.text }}>
                <Icon size={16} color={a.color || T.red} /><span style={{ fontSize: 13 }}>{a.label}</span>
              </button>
            );
          })}
        </div>
        <div style={{ fontSize: 11, fontWeight: 700, color: T.dim, textTransform: "uppercase", letterSpacing: 0.5, margin: "14px 0 8px" }}>
          Portero{keeperName ? ` · ${keeperName}` : " · no hay portero en pista"}
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
          {GK_ACTIONS.map((a) => {
            const Icon = a.icon;
            return (
              <button key={a.key} disabled={!keeperName} onClick={() => onPick(a.key, a.label)} style={{ display: "flex", alignItems: "center", gap: 8, background: T.surface2, border: `1px solid ${T.line}`, borderRadius: 10, padding: "10px 12px", cursor: keeperName ? "pointer" : "not-allowed", opacity: keeperName ? 1 : 0.45, color: T.text, textAlign: "left" }}>
                <Icon size={16} color={a.color} /><span style={{ fontSize: 13 }}>{a.label}</span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/* Corrección del reloj: se abre con un botón para no tocarlo sin querer.
 * Cada botón sube (+) o baja (−) el tiempo que se ve en el reloj. */
const CLOCK_STEPS = [[1, "0:01"], [5, "0:05"], [10, "0:10"], [30, "0:30"], [60, "1:00"]];
function ClockAdjust({ onAdjust }) {
  const [open, setOpen] = useState(false);
  const step = { ...ghostBtn, minHeight: 40, minWidth: 52, justifyContent: "center", padding: "6px 8px", fontVariantNumeric: "tabular-nums", fontWeight: 700 };
  return (
    <>
      <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} title="Corregir el reloj para cuadrarlo con el del pabellón" style={{ ...ghostBtn, ...(open ? { borderColor: T.red, color: T.red } : {}) }}>
        <TimerReset size={13} aria-hidden="true" /> Corregir reloj
      </button>
      {open && (
        <div role="group" aria-label="Corregir el reloj" style={{ flexBasis: "100%", display: "flex", flexDirection: "column", gap: 6, background: T.surface2, border: `1px solid ${T.line}`, borderRadius: 12, padding: 8 }}>
          {[[-1, "Bajar", Minus, T.negative], [1, "Subir", Plus, T.red]].map(([sign, label, Icon, color]) => (
            <div key={sign} style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <span style={{ fontSize: 11, color: T.dim, width: 40 }}>{label}</span>
              {CLOCK_STEPS.map(([secs, txt]) => (
                <button key={secs} type="button" onClick={() => onAdjust(sign * secs)} aria-label={`${label} el reloj ${txt}`} style={{ ...step, color }}>
                  <Icon size={11} aria-hidden="true" />{txt}
                </button>
              ))}
            </div>
          ))}
        </div>
      )}
    </>
  );
}

function CardsPopover({ onPick, onClose }) {
  return (
    <div style={overlayStyle} onClick={onClose}>
      <div style={{ ...modalCard, maxWidth: 320 }} onClick={(e) => e.stopPropagation()} className="fadein">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
          <div className="oswald" style={{ fontSize: 17, fontWeight: 600 }}>¿Qué tarjeta?</div>
          <button onClick={onClose} style={iconBtnSm}><X size={16} /></button>
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
          {CARD_ACTIONS.map((a) => {
            const Icon = a.icon;
            return (
              <button key={a.key} onClick={() => onPick(a.key, a.label)} style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 8, background: T.surface2, border: `1.5px solid ${a.color}`, borderRadius: 12, padding: "18px 12px", cursor: "pointer", color: T.text }}>
                <Icon size={28} color={a.color} /><span style={{ fontSize: 13, fontWeight: 600 }}>{a.label}</span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function GoalPhasePopover({ goalWizard, onPick, onClose }) {
  const isFor = goalWizard.type === "for";
  return (
    <div style={overlayStyle} onClick={onClose}>
      <div style={{ ...modalCard, maxWidth: 460 }} onClick={(e) => e.stopPropagation()} className="fadein">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
          <div>
            <div style={{ fontSize: 11, color: T.dim }}>{isFor ? `Gol de ${goalWizard.authorName}` : "Gol rival"}</div>
            <div className="oswald" style={{ fontSize: 17, fontWeight: 600 }}>¿De qué fase viene el gol?</div>
          </div>
          <button onClick={onClose} style={iconBtnSm}><X size={16} /></button>
        </div>
        <div style={{ fontSize: 11, color: T.dim, margin: "8px 0 12px" }}>Obligatorio elegir una para completar el registro.</div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
          {GOAL_PHASES.map((ph) => (
            <button key={ph.key} onClick={() => onPick(ph.key)} style={{ background: "transparent", border: `1.5px solid ${ph.color}`, color: ph.color, borderRadius: 10, padding: "12px 10px", fontSize: 13, fontWeight: 700, cursor: "pointer" }}>
              {ph.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

// Tras la fase, se pregunta quién dio la asistencia — con un botón dedicado
// para "Sin asistencia" porque muchos goles no la llevan, y no debe hacer
// falta un jugador de relleno para poder seguir.
function AssistPopover({ goalWizard, players, onPick, onClose }) {
  return (
    <div style={overlayStyle} onClick={onClose}>
      <div style={{ ...modalCard, maxWidth: 460 }} onClick={(e) => e.stopPropagation()} className="fadein">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
          <div>
            <div style={{ fontSize: 11, color: T.dim }}>Gol de {goalWizard.authorName}</div>
            <div className="oswald" style={{ fontSize: 17, fontWeight: 600 }}>¿Quién dio la asistencia?</div>
          </div>
          <button onClick={onClose} style={iconBtnSm}><X size={16} /></button>
        </div>

        <div style={{ display: "flex", gap: 8, margin: "10px 0 12px" }}>
          {/* Una asistencia es el pase de OTRO compañero: si el autor generó la
              jugada él solo (robo, rebote propio...), es "Sin asistencia". Antes
              había un botón "Autoasistencia" que le sumaba una asistencia al
              propio goleador. */}
          <button onClick={() => onPick(null, null)} style={{ ...ghostBtn, flex: 1, justifyContent: "center" }}>Sin asistencia</button>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 260, overflowY: "auto" }}>
          {players.map((p) => (
            <button key={p.id} onClick={() => onPick(p.id, p.name)} style={{ display: "flex", alignItems: "center", gap: 10, background: T.surface2, border: `1.5px solid ${T.line}`, borderRadius: 10, padding: "7px 10px", cursor: "pointer", textAlign: "left" }}>
              <Avatar player={p} size={30} />
              <span style={{ fontSize: 13, fontWeight: 600, flex: 1, color: T.text }}>{p.name}</span>
              <span className="oswald" style={{ fontSize: 16, fontWeight: 700, color: T.dim }}>{p.number}</span>
            </button>
          ))}
          {!players.length && <div style={{ fontSize: 12, color: T.dim, textAlign: "center", padding: "8px 0" }}>No hay más compañeros en pista.</div>}
        </div>
      </div>
    </div>
  );
}

/* Campo visual para marcar la zona de una pérdida, recuperación o tiro:
   la portería propia siempre abajo, la rival arriba — como se ve el campo
   de pie en la banda. Dieciocho zonas (6 filas x 3 carriles, ~6,7 m de lado):
   más fino que las 9 de antes, y cada celda sigue siendo de unos 87x63 px en el
   móvil, suficiente para tocar con el dedo sin apuntar en mitad de un partido. */
function PitchZonePicker({ wizard, onPick, onClose }) {
  const W = 300, H = 420, pad = 20;
  const ROWS = 6;
  const courtW = W - pad * 2, courtH = H - pad * 2;
  const colW = courtW / 3, rowH = courtH / ROWS;
  const xFor = (col) => pad + col * colW;
  const yFor = (courtRow) => pad + courtRow * rowH;

  return (
    <div style={overlayStyle} onClick={onClose}>
      <div style={{ ...modalCard, maxWidth: 360, maxHeight: "94vh", overflowY: "auto" }} onClick={(e) => e.stopPropagation()} className="fadein">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
          <div>
            <div style={{ fontSize: 11, color: T.dim }}>{wizard.label} de {wizard.playerName}</div>
            <div className="oswald" style={{ fontSize: 17, fontWeight: 600 }}>¿En qué zona del campo?</div>
          </div>
          <button onClick={onClose} style={iconBtnSm}><X size={16} /></button>
        </div>
        <div style={{ fontSize: 11, color: T.dim, margin: "6px 0 12px" }}>Vuestra portería abajo, la rival arriba.</div>

        {/* maxHeight: en una pantalla baja el campo se escala (manteniendo la
            proporción) en vez de obligar a hacer scroll para llegar a las filas de abajo. */}
        <svg viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", height: "auto", maxHeight: "calc(94vh - 130px)", display: "block", touchAction: "manipulation" }}>
          <rect x={pad} y={pad} width={courtW} height={courtH} fill="none" stroke={T.line} strokeWidth="2" rx="4" />
          <line x1={pad} y1={H / 2} x2={W - pad} y2={H / 2} stroke={T.line} strokeWidth="2" />
          <circle cx={W / 2} cy={H / 2} r="26" fill="none" stroke={T.line} strokeWidth="2" />
          <path d={`M ${pad + 50} ${H - pad} A 40 40 0 0 1 ${W - pad - 50} ${H - pad}`} fill="none" stroke={T.line} strokeWidth="2" />
          <path d={`M ${pad + 50} ${pad} A 40 40 0 0 0 ${W - pad - 50} ${pad}`} fill="none" stroke={T.line} strokeWidth="2" />
          <rect x={W / 2 - 16} y={H - pad - 3} width="32" height="6" fill={T.dim} />
          <rect x={W / 2 - 16} y={pad - 3} width="32" height="6" fill={T.dim} />

          {PITCH_ZONES_FINE.map((z) => {
            const courtRow = ROWS - 1 - z.row; // fila 0 (junto a vuestra portería) se dibuja abajo, fila 5 arriba
            const x = xFor(z.col), y = yFor(courtRow);
            const lines = z.label.split("\n");
            return (
              <g key={z.key} className="tap-target" onClick={() => onPick(z.key)} style={{ cursor: "pointer" }}>
                <title>{PITCH_ZONE_LABEL[z.key]}</title>
                <rect x={x + 2} y={y + 2} width={colW - 4} height={rowH - 4} rx="8" fill="rgba(230,57,70,0.10)" stroke={T.red} strokeWidth="1.2" strokeDasharray="3 3" />
                <text x={x + colW / 2} y={y + rowH / 2} textAnchor="middle" dominantBaseline="middle" fill={T.text} fontSize="9" fontWeight="700" style={{ pointerEvents: "none" }}>
                  {lines.map((line, i) => (
                    <tspan key={i} x={x + colW / 2} dy={i === 0 ? -6 : 12}>{line}</tspan>
                  ))}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}

function ConvocatoriaModal({ players, initialSelected, mode, onConfirm, onClose, onAddPlayer }) {
  const [selected, setSelected] = useState(() => new Set(initialSelected || players.map((p) => p.id)));
  // Alta rápida: un jugador que falta en la plantilla (fichaje de última hora,
  // alguien de otro equipo que completa la convocatoria...) se crea aquí mismo,
  // solo con nombre y dorsal; la foto, si se quiere, se pone luego en Plantilla.
  const nextNumber = () => players.reduce((m, p) => Math.max(m, Number(p.number) || 0), 0) + 1;
  const [newName, setNewName] = useState("");
  const [newNumber, setNewNumber] = useState("");
  const [newPos, setNewPos] = useState("ALA");
  const [addError, setAddError] = useState(null);
  const nameRef = useRef(null);
  const listRef = useRef(null);
  const addNew = () => {
    const number = newNumber === "" ? nextNumber() : Math.round(Number(newNumber));
    if (!Number.isFinite(number) || number < 0 || number > 99) { setAddError("El dorsal debe ser un número entre 0 y 99."); return; }
    if (players.some((p) => Number(p.number) === number)) { setAddError(`El dorsal ${number} ya lo lleva otro jugador.`); return; }
    const created = onAddPlayer({ name: newName.trim() || `Jugador ${number}`, number, position: newPos });
    setSelected((prev) => new Set(prev).add(created.id));
    setNewName(""); setNewNumber(""); setAddError(null);
    if (nameRef.current) nameRef.current.focus();
    setTimeout(() => { if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight; }, 0);
  };
  const toggle = (id) => setSelected((prev) => { const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const selectAll = () => setSelected(new Set(players.map((p) => p.id)));
  const selectNone = () => setSelected(new Set());
  const editing = mode === "editar";

  return (
    <div style={overlayStyle} onClick={onClose}>
      <div style={{ ...modalCard, maxWidth: 480, maxHeight: "82vh", display: "flex", flexDirection: "column" }} onClick={(e) => e.stopPropagation()} className="fadein">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
          <div className="oswald" style={{ fontSize: 18, fontWeight: 600 }}>{editing ? "Editar convocatoria" : "Convocatoria"}</div>
          <button onClick={onClose} style={iconBtnSm}><X size={16} /></button>
        </div>
        <div style={{ fontSize: 12, color: T.dim, margin: "6px 0 10px" }}>
          {editing
            ? "Cambia quién está convocado. Los minutos, goles y tarjetas del partido no se tocan."
            : "Elige qué jugadores de la plantilla están convocados para este partido."}
        </div>

        <div style={{ display: "flex", gap: 8, marginBottom: 10 }}>
          <button onClick={selectAll} style={{ ...ghostBtn, fontSize: 11, padding: "6px 10px" }}><CheckCheck size={12} /> Todos</button>
          <button onClick={selectNone} style={{ ...ghostBtn, fontSize: 11, padding: "6px 10px" }}>Ninguno</button>
          <div style={{ flex: 1 }} />
          <span style={{ fontSize: 11, color: T.dim, alignSelf: "center" }}>{selected.size} convocados</span>
        </div>

        {onAddPlayer && (
          <div style={{ background: T.surface2, border: `1px dashed ${T.line}`, borderRadius: 10, padding: 8, marginBottom: 10 }}>
            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <input
                ref={nameRef} value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="Nombre del jugador"
                onKeyDown={(e) => { if (e.key === "Enter") addNew(); }}
                style={{ flex: 1, minWidth: 0, background: T.surface, border: `1px solid ${T.line}`, borderRadius: 8, color: T.text, padding: "8px 10px" }}
              />
              <input
                type="number" inputMode="numeric" value={newNumber} onChange={(e) => setNewNumber(e.target.value)} placeholder={String(nextNumber())}
                onKeyDown={(e) => { if (e.key === "Enter") addNew(); }}
                style={{ width: 58, background: T.surface, border: `1px solid ${T.line}`, borderRadius: 8, color: T.red, padding: "8px 4px", textAlign: "center", fontWeight: 700 }}
              />
              <select value={newPos} onChange={(e) => setNewPos(e.target.value)} style={{ background: T.surface, border: `1px solid ${T.line}`, borderRadius: 8, color: T.text, padding: "8px 4px" }}>
                {POSITIONS.map((pos) => <option key={pos} value={pos}>{pos}</option>)}
              </select>
              <button onClick={addNew} style={{ ...bigBtn, background: T.red, color: "#0A0A0A", padding: "9px 12px", flexShrink: 0 }}><Plus size={15} /> Añadir</button>
            </div>
            {addError && <div style={{ fontSize: 11, color: T.negative, marginTop: 6 }}>{addError}</div>}
          </div>
        )}

        <div ref={listRef} style={{ overflowY: "auto", display: "flex", flexDirection: "column", gap: 6, flex: 1 }}>
          {players.map((p) => {
            const isIn = selected.has(p.id);
            return (
              <button key={p.id} onClick={() => toggle(p.id)} style={{ display: "flex", alignItems: "center", gap: 10, background: isIn ? "rgba(230,57,70,0.15)" : T.surface2, border: `1.5px solid ${isIn ? T.red : T.line}`, borderRadius: 10, padding: "8px 10px", cursor: "pointer", textAlign: "left" }}>
                <Avatar player={p} size={36} />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13, fontWeight: 600, color: T.text, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p.name}</div>
                  <div style={{ fontSize: 10, color: T.dim }}>{p.position}</div>
                </div>
                <div className="oswald" style={{ fontSize: 24, fontWeight: 700, color: isIn ? T.red : T.dim, flexShrink: 0 }}>{p.number}</div>
                <div style={{ width: 22, height: 22, borderRadius: 6, border: `2px solid ${isIn ? T.red : T.line}`, background: isIn ? T.red : "transparent", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                  {isIn && <Check size={14} color="#0A0A0A" />}
                </div>
              </button>
            );
          })}
        </div>

        <button onClick={() => onConfirm(Array.from(selected))} disabled={!selected.size} style={{ ...bigBtn, justifyContent: "center", background: selected.size ? T.red : T.surface3, color: selected.size ? "#0A0A0A" : T.dim, marginTop: 14, opacity: selected.size ? 1 : 0.6, cursor: selected.size ? "pointer" : "default" }}>
          {editing ? "Guardar convocatoria" : "Confirmar convocatoria y empezar"}
        </button>
      </div>
    </div>
  );
}

function SubstitutionPicker({ incoming, onCourtPlayers, keeperOnCourtId, stats, onPick, onClose }) {
  return (
    <div style={overlayStyle} onClick={onClose}>
      <div style={{ ...modalCard, maxWidth: 420 }} onClick={(e) => e.stopPropagation()} className="fadein">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <Avatar player={incoming} size={40} />
            <div>
              <div style={{ fontSize: 11, color: T.dim }}>Entra</div>
              <div className="oswald" style={{ fontSize: 18, fontWeight: 600 }}>{incoming.name}</div>
            </div>
            <div className="oswald" style={{ fontSize: 28, fontWeight: 700, color: T.red }}>{incoming.number}</div>
          </div>
          <button onClick={onClose} style={iconBtnSm}><X size={16} /></button>
        </div>
        <div style={{ fontSize: 12, color: T.dim, margin: "10px 0 12px" }}>La pista está completa. Elige a quién sustituye:</div>

        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {onCourtPlayers.map((p) => {
            const isKeeper = p.id === keeperOnCourtId;
            return (
              <button key={p.id} onClick={() => onPick(p.id)} style={{ display: "flex", alignItems: "center", gap: 10, background: isKeeper ? "rgba(44,95,168,0.18)" : T.surface2, border: `1px solid ${isKeeper ? T.gk : T.line}`, borderRadius: 10, padding: "8px 10px", cursor: "pointer", textAlign: "left" }}>
                <Avatar player={p} size={36} />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13, fontWeight: 600, color: T.text, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p.name}</div>
                  <div style={{ fontSize: 10, color: isKeeper ? "#8FC3EE" : T.dim, fontWeight: isKeeper ? 700 : 400 }}>{isKeeper ? "PORTERO" : p.position}</div>
                </div>
                <div className="oswald" style={{ fontSize: 22, fontWeight: 700, color: isKeeper ? T.gk : T.red, flexShrink: 0 }}>{p.number}</div>
                <div className="oswald" style={{ fontSize: 14, fontWeight: 600, color: T.dim, flexShrink: 0 }}>{fmtMin((stats[p.id] && stats[p.id].seconds) || 0)}</div>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/* El portero va anclado: para cambiarlo se toca su propia tarjeta en pista,
   que abre este selector — a diferencia de una sustitución normal, aquí se
   elige a quién ENTRA de entre el banquillo (a quién saca ya se sabe: al
   portero que se ha tocado). Si quien entra no es portero de plantilla,
   queda marcado como portero-jugador en cuanto se confirma. */
function GoalkeeperSwapModal({ outgoing, benchPlayers, stats, onPick, onClose }) {
  const keepers = benchPlayers.filter((p) => p.isGK);
  const outfield = benchPlayers.filter((p) => !p.isGK);
  const Row = ({ p }) => (
    <button key={p.id} onClick={() => onPick(p.id)} style={{ display: "flex", alignItems: "center", gap: 10, background: T.surface2, border: `1px solid ${T.line}`, borderRadius: 10, padding: "8px 10px", cursor: "pointer", textAlign: "left", width: "100%" }}>
      <Avatar player={p} size={36} />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 13, fontWeight: 600, color: T.text, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p.name}</div>
        <div style={{ fontSize: 10, color: T.dim }}>{p.isGK ? "Portero" : POS_LABEL[p.position] || p.position}</div>
      </div>
      <div className="oswald" style={{ fontSize: 22, fontWeight: 700, color: T.gk, flexShrink: 0 }}>{p.number}</div>
      <div className="oswald" style={{ fontSize: 14, fontWeight: 600, color: T.dim, flexShrink: 0 }}>{fmtMin((stats[p.id] && stats[p.id].seconds) || 0)}</div>
    </button>
  );
  return (
    <div style={overlayStyle} onClick={onClose}>
      <div style={{ ...modalCard, maxWidth: 420 }} onClick={(e) => e.stopPropagation()} className="fadein">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <Avatar player={outgoing} size={40} />
            <div>
              <div style={{ fontSize: 11, color: T.dim }}>Sale</div>
              <div className="oswald" style={{ fontSize: 18, fontWeight: 600 }}>{outgoing.name}</div>
            </div>
            <div className="oswald" style={{ fontSize: 28, fontWeight: 700, color: T.gk }}>{outgoing.number}</div>
          </div>
          <button onClick={onClose} style={iconBtnSm}><X size={16} /></button>
        </div>
        <div style={{ fontSize: 12, color: T.dim, margin: "10px 0 12px" }}>¿Quién entra de portero? Si eliges a un jugador de campo, queda marcado como portero-jugador.</div>

        {!benchPlayers.length && (
          <div style={{ padding: "10px 4px", color: T.dim, fontSize: 12 }}>No queda nadie libre en el banquillo.</div>
        )}

        {keepers.length > 0 && (
          <>
            <div style={{ fontSize: 10, fontWeight: 600, color: T.dim, textTransform: "uppercase", letterSpacing: 0.5, margin: "4px 0 6px" }}>Porteros</div>
            <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: outfield.length ? 14 : 0 }}>
              {keepers.map((p) => <Row key={p.id} p={p} />)}
            </div>
          </>
        )}

        {outfield.length > 0 && (
          <>
            <div style={{ fontSize: 10, fontWeight: 600, color: T.dim, textTransform: "uppercase", letterSpacing: 0.5, margin: "4px 0 6px" }}>Jugadores de campo</div>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {outfield.map((p) => <Row key={p.id} p={p} />)}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/* Tabla de estadísticas reutilizada por cada sección del resumen. */
function StatsTable({ players, statsMap }) {
  const rows = players.filter((p) => {
    const s = statsMap[p.id];
    return s && (s.seconds > 0 || s.goals || s.assists || s.shotsOn || s.shotsOff || s.shotsPost || s.turnovers || s.recoveries || s.fouls || s.foulsReceived || s.yellow || s.red || s.saves || s.gkOneVsOne || s.gkInterceptions || s.gkDistOk || s.gkDistBad);
  });
  if (!rows.length) {
    return <div style={{ padding: "10px 4px", color: T.dim, fontSize: 12 }}>Sin actividad registrada en esta parte.</div>;
  }
  const th = { padding: "4px 6px", position: "sticky", top: 0, background: T.surface };
  const td = { padding: "4px 6px" };
  return (
    <div style={{ overflowX: "auto" }}>
      <table style={{ width: "100%", fontSize: 12, borderCollapse: "collapse" }}>
        <thead>
          <tr style={{ color: T.dim, textAlign: "left" }}>
            <th style={th}>#</th><th style={th}>Jugador</th><th style={th}>Min</th>
            <th style={th}>G</th><th style={th}>A</th>
            <th style={th}>TP</th><th style={th}>TF</th><th style={th}>TPa</th>
            <th style={th}>Pér</th><th style={th}>Rec</th>
            <th style={th}>FC</th><th style={th}>FR</th><th style={th}>TA</th><th style={th}>TR</th><th style={th}>Par</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((p) => {
            const s = statsMap[p.id];
            return (
              <tr key={p.id} style={{ borderTop: `1px solid ${T.line}` }}>
                <td style={{ ...td, color: T.red, fontWeight: 600 }}>{p.number}</td>
                <td style={td}>{p.name}</td>
                <td style={td}>{fmtMin(s.seconds)}</td>
                <td style={td}>{s.goals}</td><td style={td}>{s.assists}</td>
                <td style={td}>{s.shotsOn}</td><td style={td}>{s.shotsOff}</td><td style={td}>{s.shotsPost || 0}</td>
                <td style={td}>{s.turnovers}</td><td style={td}>{s.recoveries}</td>
                <td style={td}>{s.fouls}</td><td style={td}>{s.foulsReceived || 0}</td><td style={td}>{s.yellow}</td><td style={td}>{s.red}</td><td style={td}>{s.saves}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// Sumatorio del equipo entero para esa sección (parte o total), resaltado y
// con brillo a propósito para que se distinga de un vistazo de la tabla
// jugador a jugador de justo encima.
const TEAM_TOTAL_ITEMS = [
  { key: "goals", label: "G" }, { key: "assists", label: "A" },
  { key: "shotsOn", label: "TP" }, { key: "shotsOff", label: "TF" }, { key: "shotsPost", label: "TPa" },
  { key: "turnovers", label: "Pér" }, { key: "recoveries", label: "Rec" },
  { key: "fouls", label: "FC" }, { key: "foulsReceived", label: "FR" },
  { key: "yellow", label: "TA" }, { key: "red", label: "TR" }, { key: "saves", label: "Par" },
];
function TeamTotalsStrip({ players, statsMap }) {
  const totals = {};
  TEAM_TOTAL_ITEMS.forEach((it) => { totals[it.key] = 0; });
  players.forEach((p) => {
    const s = statsMap[p.id];
    if (!s) return;
    TEAM_TOTAL_ITEMS.forEach((it) => { totals[it.key] += s[it.key] || 0; });
  });
  return (
    <div style={{
      display: "flex", flexWrap: "wrap", alignItems: "center", gap: 12, marginTop: 8, padding: "10px 14px",
      background: "linear-gradient(135deg, rgba(230,57,70,0.16), rgba(122,22,32,0.08))",
      border: `1.5px solid ${T.red}`, borderRadius: 10, boxShadow: "0 0 16px rgba(230,57,70,0.3)",
    }}>
      <span style={{ fontSize: 9, fontWeight: 800, color: T.red, textTransform: "uppercase", letterSpacing: 0.6 }}>Total equipo</span>
      {TEAM_TOTAL_ITEMS.map((it) => (
        <span key={it.key} style={{ display: "flex", alignItems: "baseline", gap: 4 }}>
          <span style={{ fontSize: 9, color: T.dim, fontWeight: 700 }}>{it.label}</span>
          <span className="oswald" style={{ fontSize: 15, fontWeight: 800, color: T.text }}>{totals[it.key]}</span>
        </span>
      ))}
    </div>
  );
}

function GoalLine({ ev, onEdit }) {
  return (
    <div style={{ background: T.surface2, border: `1px solid ${T.line}`, borderRadius: 8, padding: "6px 10px", fontSize: 11 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
        <div>
          <span style={{ fontWeight: 700, color: ev.type === "for" ? T.red : T.negative }}>
            {ev.type === "for" ? `⚽ ${ev.authorName || "Autogol del rival"}` : "⚽ Rival"}
          </span>
          {" · "}{ev.phase} · {fmtClock(ev.remaining !== undefined ? ev.remaining : ev.seconds)}
          {ev.assistName ? ` · 🅰 ${ev.assistName}` : ""}
        </div>
        {onEdit && (
          <button onClick={onEdit} title="Editar este gol" style={{ ...iconBtnSm, width: 20, height: 20, flexShrink: 0 }}>
            <Settings size={11} />
          </button>
        )}
      </div>
      <div style={{ color: T.dim, marginTop: 2 }}>Quinteto en pista: {(ev.onCourt || []).map((p) => `#${p.number} ${p.name}`).join(", ")}</div>
    </div>
  );
}

/* Editar un gol ya registrado: quién marcó (solo goles a favor), de qué
   fase vino y, ahora, también el minuto exacto (parte + tiempo restante) --
   el quinteto en pista queda tal y como se vio en su momento, eso no se
   toca, solo el autor, la fase y cuándo pasó. */
function GoalEditModal({ event, players, presentHalves, halfLength, onSave, onClose }) {
  const [authorId, setAuthorId] = useState(event.ownGoal ? "OWN" : (event.authorId || null)); // "OWN" = autogol del rival
  const [phase, setPhase] = useState(event.phase || null);
  const [half, setHalf] = useState(event.half || 1);
  const initialRemaining = event.remaining !== undefined ? event.remaining : (event.seconds || 0);
  const [mm, setMm] = useState(String(Math.floor(initialRemaining / 60)));
  const [ss, setSs] = useState(String(initialRemaining % 60).padStart(2, "0"));
  const isFor = event.type === "for";
  const halves = presentHalves && presentHalves.length ? presentHalves : [1, 2];
  const maxRemaining = halfMinutesFor(half, halfLength || 20) * 60;
  const remaining = Math.max(0, Math.min(maxRemaining, (Number(mm) || 0) * 60 + (Number(ss) || 0)));
  return (
    <div style={overlayStyle} onClick={onClose}>
      <div style={{ ...modalCard, maxWidth: 460 }} onClick={(e) => e.stopPropagation()} className="fadein">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
          <div className="oswald" style={{ fontSize: 17, fontWeight: 600 }}>Editar gol</div>
          <button onClick={onClose} style={iconBtnSm}><X size={16} /></button>
        </div>
        <div style={{ fontSize: 11, color: T.dim, margin: "6px 0 12px" }}>Se puede corregir quién marcó, de qué fase vino y el minuto exacto.</div>

        <div style={{ fontSize: 11, fontWeight: 600, color: T.dim, textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 6 }}>¿Cuándo?</div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 10 }}>
          {halves.map((h) => (
            <button key={h} onClick={() => setHalf(h)} style={{ background: half === h ? T.red : "transparent", border: `1.5px solid ${T.red}`, color: half === h ? "#0A0A0A" : T.red, borderRadius: 8, padding: "6px 10px", fontSize: 12, fontWeight: 700, cursor: "pointer" }}>
              {halfLabel(h)}
            </button>
          ))}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 16 }}>
          <input type="number" value={mm} onChange={(e) => setMm(e.target.value)} min={0} style={{ width: 54, background: T.surface2, border: `1px solid ${T.line}`, borderRadius: 6, color: T.text, padding: "6px 5px", fontSize: 15, textAlign: "center" }} />
          <span style={{ color: T.dim }}>:</span>
          <input type="number" value={ss} onChange={(e) => setSs(e.target.value)} min={0} max={59} style={{ width: 54, background: T.surface2, border: `1px solid ${T.line}`, borderRadius: 6, color: T.text, padding: "6px 5px", fontSize: 15, textAlign: "center" }} />
          <span style={{ fontSize: 11, color: T.dim }}>tiempo restante de esa parte</span>
        </div>

        {isFor && (
          <>
            <div style={{ fontSize: 11, fontWeight: 600, color: T.dim, textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 6 }}>¿Quién marcó?</div>
            <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 200, overflowY: "auto", marginBottom: 14 }}>
              <button onClick={() => setAuthorId("OWN")} style={{ display: "flex", alignItems: "center", gap: 10, background: authorId === "OWN" ? "rgba(230,57,70,0.18)" : T.surface2, border: `1.5px solid ${authorId === "OWN" ? T.red : T.line}`, borderRadius: 10, padding: "7px 10px", cursor: "pointer", textAlign: "left" }}>
                <span style={{ fontSize: 13, fontWeight: 600, flex: 1, color: T.text }}>Autogol del rival (no es de nadie nuestro)</span>
                {authorId === "OWN" && <Check size={14} color={T.red} />}
              </button>
              {players.map((p) => (
                <button key={p.id} onClick={() => setAuthorId(p.id)} style={{ display: "flex", alignItems: "center", gap: 10, background: authorId === p.id ? "rgba(230,57,70,0.18)" : T.surface2, border: `1.5px solid ${authorId === p.id ? T.red : T.line}`, borderRadius: 10, padding: "7px 10px", cursor: "pointer", textAlign: "left" }}>
                  <Avatar player={p} size={30} />
                  <span style={{ fontSize: 13, fontWeight: 600, flex: 1, color: T.text }}>{p.name}</span>
                  <span className="oswald" style={{ fontSize: 16, fontWeight: 700, color: authorId === p.id ? T.red : T.dim }}>{p.number}</span>
                  {authorId === p.id && <Check size={14} color={T.red} />}
                </button>
              ))}
            </div>
          </>
        )}

        <div style={{ fontSize: 11, fontWeight: 600, color: T.dim, textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 6 }}>¿De qué fase?</div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginBottom: 16 }}>
          {GOAL_PHASES.map((ph) => (
            <button key={ph.key} onClick={() => setPhase(ph.key)} style={{ background: phase === ph.key ? ph.color : "transparent", border: `1.5px solid ${ph.color}`, color: phase === ph.key ? "#0A0A0A" : ph.color, borderRadius: 10, padding: "10px 8px", fontSize: 12, fontWeight: 700, cursor: "pointer" }}>
              {ph.label}
            </button>
          ))}
        </div>

        <button
          disabled={(isFor && !authorId) || !phase}
          onClick={() => {
            const own = isFor && authorId === "OWN";
            const author = isFor && !own ? players.find((p) => p.id === authorId) : null;
            onSave({ authorId: isFor && !own ? authorId : null, authorName: isFor ? (own ? null : (author ? author.name : "")) : null, ownGoal: own, phase, half, remaining });
          }}
          style={{ ...bigBtn, justifyContent: "center", width: "100%", background: (isFor && !authorId) || !phase ? T.surface3 : T.red, color: (isFor && !authorId) || !phase ? T.dim : "#0A0A0A", cursor: (isFor && !authorId) || !phase ? "default" : "pointer" }}
        >
          Guardar cambios
        </button>
      </div>
    </div>
  );
}

const COMPETITION_SUGGESTIONS = ["Liga regular", "Copa", "Amistoso", "Play-off / Eliminatoria", "Torneo"];
const PITCH_MATERIAL_SUGGESTIONS = ["Parquet", "Cemento pulido", "PVC deportivo", "Terrazo"];

// Datos de cabecera del informe que no se registran durante el partido en
// vivo (ciudad, pabellón, material de la pista, competición, hora de fin,
// observaciones) más el rival "por si acaso" hay que corregirlo a toro
// pasado. Se guardan en el propio partido para no volver a pedirlos si se
// regenera el informe más adelante.
const reportFieldLabelStyle = { fontSize: 11, fontWeight: 600, color: T.dim, textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 4, display: "block" };
// Definido fuera del componente a propósito: si se define dentro, React lo
// trata como un tipo de componente nuevo en cada render (porque cambia la
// propia referencia de la función) y desmonta y vuelve a montar cada campo
// en cada pulsación -- eso es lo que hacía el tecleo nada fluido, con el
// foco saltando del input a cada letra.
function ReportField({ label, children }) {
  return <div style={{ marginBottom: 12 }}><label style={reportFieldLabelStyle}>{label}</label>{children}</div>;
}

function ReportMetaModal({ match, onGenerate, onClose }) {
  const [city, setCity] = useState(match.city || "");
  const [venue, setVenue] = useState(match.venue || "");
  const [pitchMaterial, setPitchMaterial] = useState(match.pitchMaterial || "");
  const [rivalName, setRivalName] = useState(match.rivalName || "");
  const [rivalCrest, setRivalCrest] = useState(match.rivalCrest || null);
  const [startTime, setStartTime] = useState(match.startTime || "");
  const [endTime, setEndTime] = useState(match.endTime || "");
  const [competition, setCompetition] = useState(match.competition || "");
  const [observations, setObservations] = useState(match.observations || "");

  const handleCrestFile = async (file) => {
    if (!file) return;
    try { setRivalCrest(await fileToDataUrl(file)); } catch (e) {}
  };

  const inputStyle = { width: "100%", background: T.surface2, border: `1px solid ${T.line}`, borderRadius: 8, color: T.text, padding: "8px 10px", fontSize: 13, boxSizing: "border-box" };

  return (
    <div style={overlayStyle} onClick={onClose}>
      <div style={{ ...modalCard, maxWidth: 480, maxHeight: "86vh", overflowY: "auto" }} onClick={(e) => e.stopPropagation()} className="fadein">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
          <div className="oswald" style={{ fontSize: 17, fontWeight: 600 }}>Crear informe</div>
          <button onClick={onClose} style={iconBtnSm}><X size={16} /></button>
        </div>
        <div style={{ fontSize: 11, color: T.dim, margin: "6px 0 14px" }}>
          Datos para la cabecera del informe — quedan guardados en este partido para la próxima vez.
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
          <ReportField label="Ciudad / lugar"><input value={city} onChange={(e) => setCity(e.target.value)} style={inputStyle} placeholder="p. ej. Noia" /></ReportField>
          <ReportField label="Pabellón"><input value={venue} onChange={(e) => setVenue(e.target.value)} style={inputStyle} /></ReportField>
        </div>

        <ReportField label="Material de la pista">
          <input value={pitchMaterial} onChange={(e) => setPitchMaterial(e.target.value)} style={inputStyle} list="pitch-material-suggestions" placeholder="p. ej. Parquet" />
          <datalist id="pitch-material-suggestions">{PITCH_MATERIAL_SUGGESTIONS.map((s) => <option key={s} value={s} />)}</datalist>
        </ReportField>

        <div style={{ display: "flex", gap: 10, alignItems: "flex-end", marginBottom: 12 }}>
          <CrestAvatar crest={rivalCrest} size={44} onPick={handleCrestFile} onReframe={() => {}} onRemove={() => setRivalCrest(null)} />
          <div style={{ flex: 1 }}>
            <label style={reportFieldLabelStyle}>Nombre del rival</label>
            <input value={rivalName} onChange={(e) => setRivalName(e.target.value)} style={inputStyle} />
          </div>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
          <ReportField label="Hora de inicio"><input value={startTime} onChange={(e) => setStartTime(e.target.value)} style={inputStyle} placeholder="18:30" /></ReportField>
          <ReportField label="Hora de fin"><input value={endTime} onChange={(e) => setEndTime(e.target.value)} style={inputStyle} placeholder="19:30" /></ReportField>
        </div>

        <ReportField label="Competición / naturaleza del partido">
          <input value={competition} onChange={(e) => setCompetition(e.target.value)} style={inputStyle} list="competition-suggestions" placeholder="p. ej. Liga regular" />
          <datalist id="competition-suggestions">{COMPETITION_SUGGESTIONS.map((s) => <option key={s} value={s} />)}</datalist>
        </ReportField>

        <ReportField label="Observaciones">
          <textarea value={observations} onChange={(e) => setObservations(e.target.value)} style={{ ...inputStyle, minHeight: 70, resize: "vertical", fontFamily: "inherit" }} />
        </ReportField>

        <button
          onClick={() => onGenerate({ city, venue, pitchMaterial, rivalName, rivalCrest, startTime, endTime, competition, observations })}
          style={{ ...bigBtn, justifyContent: "center", width: "100%", background: T.red, color: "#0A0A0A", marginTop: 6 }}
        >
          <ClipboardList size={15} /> Generar informe
        </button>
      </div>
    </div>
  );
}

// Cada falta (cometida o recibida) y cada tarjeta, con el minuto exacto en
// que se marcó — orden cronológico, parte a parte.
function DisciplineSection({ events }) {
  if (!events || !events.length) return null;
  const sorted = [...events].sort((a, b) => (a.half - b.half) || (b.remaining - a.remaining));
  return (
    <div style={{ marginTop: 22 }}>
      <SectionHeading title="Faltas y tarjetas" />
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        {sorted.map((ev) => (
          <div key={ev.id} style={{ background: T.surface2, border: `1px solid ${T.line}`, borderRadius: 8, padding: "6px 10px", fontSize: 11, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
            <span>
              <span style={{ fontWeight: 700, color: DISCIPLINE_COLOR[ev.type] || T.text }}>{DISCIPLINE_LABEL[ev.type] || ev.type}</span>
              {" · "}#{ev.playerNumber} {ev.playerName}
              {ev.zone ? ` · ${PITCH_ZONE_LABEL[ev.zone] || ev.zone}` : ""}
            </span>
            <span style={{ color: T.dim, flexShrink: 0 }}>{halfLabel(ev.half)} · {fmtClock(ev.remaining)}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

// Cada pérdida, recuperación y tiro, con jugador, zona del campo y minuto.
function ZonedEventsSection({ events }) {
  if (!events || !events.length) return null;
  const sorted = [...events].sort((a, b) => (a.half - b.half) || (b.remaining - a.remaining));
  return (
    <div style={{ marginTop: 22 }}>
      <SectionHeading title="Pérdidas, recuperaciones y tiros" />
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        {sorted.map((ev) => (
          <div key={ev.id} style={{ background: T.surface2, border: `1px solid ${T.line}`, borderRadius: 8, padding: "6px 10px", fontSize: 11, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
            <span>
              <span style={{ fontWeight: 700, color: ZONED_COLOR[ev.key] || T.text }}>{ZONED_LABEL[ev.key] || ev.key}</span>
              {" · "}#{ev.playerNumber} {ev.playerName} · {PITCH_ZONE_LABEL[ev.zone] || ev.zone}
            </span>
            <span style={{ color: T.dim, flexShrink: 0 }}>{halfLabel(ev.half)} · {fmtClock(ev.remaining)}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function SectionHeading({ title, right, accent }) {
  return (
    <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 10, marginBottom: 6, paddingBottom: 4, borderBottom: `1px solid ${accent || T.line}` }}>
      <span className="oswald" style={{ fontSize: 15, fontWeight: 600, color: accent || T.text, textTransform: "uppercase", letterSpacing: 0.5 }}>{title}</span>
      {right && <span className="oswald" style={{ fontSize: 15, fontWeight: 700, color: accent || T.dim }}>{right}</span>}
    </div>
  );
}

/* Cada entrada y salida de la pista, jugador a jugador: la rotación en sí
   (de qué marca a qué marca), el acumulado de cada parte y el acumulado
   total. Un jugador por fila, plegado por defecto — con 15-20 jugadores con
   minutos, mostrarlo todo abierto a la vez sería ilegible. */
function RotationsSection({ rotations }) {
  const grouped = groupRotations(rotations);
  const [openId, setOpenId] = useState(null);
  if (!grouped.length) return null;
  return (
    <div style={{ marginTop: 22 }}>
      <SectionHeading title="Rotaciones" />
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        {grouped.map((g) => {
          const isOpen = openId === g.playerId;
          return (
            <div key={g.playerId} style={{ background: T.surface2, border: `1px solid ${T.line}`, borderRadius: 10, overflow: "hidden" }}>
              <div onClick={() => setOpenId(isOpen ? null : g.playerId)} style={{ padding: "8px 12px", display: "flex", justifyContent: "space-between", alignItems: "center", cursor: "pointer", gap: 8 }}>
                <span style={{ fontSize: 12, fontWeight: 600 }}>#{g.number} {g.name}</span>
                <span className="oswald" style={{ fontSize: 13, fontWeight: 700, color: T.red, flexShrink: 0 }}>{fmtMin(g.total)}</span>
              </div>
              {isOpen && (
                <div style={{ borderTop: `1px solid ${T.line}`, padding: "8px 12px", display: "flex", flexDirection: "column", gap: 10 }}>
                  {[...g.halves.entries()].sort((a, b) => a[0] - b[0]).map(([half, h]) => (
                    <div key={half}>
                      <div style={{ fontSize: 10, color: T.dim, textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 4 }}>{halfLabel(Number(half))}</div>
                      <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                        {h.list.map((r, i) => (
                          <div key={r.id} style={{ fontSize: 11, color: T.text, display: "flex", justifyContent: "space-between", gap: 8 }}>
                            <span>{i + 1}ª rotación: {fmtClock(r.startRemaining)} → {fmtClock(r.endRemaining)}{r.ongoing ? " · en curso" : ""}</span>
                            <span style={{ fontWeight: 600, flexShrink: 0 }}>{fmtMin(r.durationSeconds)}</span>
                          </div>
                        ))}
                      </div>
                      <div style={{ fontSize: 11, color: T.dim, marginTop: 4 }}>Acumulado {halfLabel(Number(half))}: <strong style={{ color: T.text }}>{fmtMin(h.total)}</strong></div>
                    </div>
                  ))}
                  <div style={{ fontSize: 12, fontWeight: 700, color: T.red, borderTop: `1px solid ${T.line}`, paddingTop: 6 }}>
                    Acumulado total: {fmtMin(g.total)}
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/* Tabla única 1ª | 2ª | TOTAL (misma lógica que el informe: src/resumenPartes.js). */
function ResumenPartesTable({ match }) {
  const r = resumenPartes(match);
  if (!r.rows.length) return null;
  const showDiff = r.hasHalves && r.halves.includes(1) && r.halves.includes(2);
  const fmt = (x, v) => (v === null || v === undefined ? "—" : x.pct ? `${Math.round(v)}%` : v);
  const cell = { padding: "5px 8px", textAlign: "right", borderBottom: `1px solid ${T.line}`, fontSize: 12 };
  const head = { ...cell, color: T.dim, fontSize: 10, fontWeight: 800, textTransform: "uppercase" };
  return (
    <div style={{ marginBottom: 22 }}>
      <SectionHeading title="Por partes y total" />
      <table style={{ width: "100%", borderCollapse: "collapse" }}>
        <thead><tr>
          <th style={{ ...head, textAlign: "left" }}>Estadística</th>
          {r.halves.map((h) => <th key={h} style={head}>{halfName(h)}</th>)}
          <th style={{ ...head, color: T.red }}>Total</th>
          {showDiff && <th style={head}>2ª − 1ª</th>}
        </tr></thead>
        <tbody>
          {r.rows.map((x) => {
            const d = diff21(x, r.hasHalves);
            return (
              <tr key={x.key}>
                <td style={{ ...cell, textAlign: "left", fontStyle: x.derived ? "italic" : "normal" }}>{x.label}</td>
                {r.halves.map((h) => <td key={h} style={cell}>{r.hasHalves ? fmt(x, x.per[h]) : "—"}</td>)}
                <td style={{ ...cell, fontWeight: 800, fontSize: 14, color: T.text }}>{fmt(x, x.total)}</td>
                {showDiff && <td style={{ ...cell, color: T.dim }}>{d === null ? "—" : `${d > 0 ? "+" : ""}${x.pct ? `${Math.round(d)} pp` : d}`}</td>}
              </tr>
            );
          })}
        </tbody>
      </table>
      {r.checks.length > 0 && <div style={{ fontSize: 11, color: T.amber, marginTop: 6 }}>⚠ Revisar: {r.checks.join(" · ")}</div>}
    </div>
  );
}

/* Resumen en tres bloques: 1ª parte, 2ª parte y total del partido. Cada parte
   lleva su propio marcador y sus goles, que es como se lee un partido de
   fútbol sala: casi siempre importa en qué mitad pasó cada cosa. */
function SummaryModal({ players, stats, statsByHalf, goalEvents, disciplineEvents, zonedEvents, rotations, openStints, currentRemaining, onClose, onEditGoal }) {
  const halves = halvesPresent(statsByHalf, goalEvents);
  // A las rotaciones ya cerradas se le suma, como fila "en curso", la de
  // quien sigue en pista en este momento — así el resumen a mitad de partido
  // también refleja lo que está pasando ahora mismo, no solo lo cerrado.
  const liveRotations = [
    ...(rotations || []),
    ...(openStints || []).map(([playerId, st]) => {
      const player = players.find((p) => p.id === playerId);
      return {
        id: `ongoing-${playerId}`, playerId,
        playerName: player ? player.name : "?", playerNumber: player ? player.number : "?",
        half: st.half, startRemaining: st.startRemaining, endRemaining: currentRemaining,
        durationSeconds: Math.max(0, st.startRemaining - currentRemaining), ongoing: true,
      };
    }),
  ];
  const scoreOf = (h) => {
    const evs = (goalEvents || []).filter((ev) => Number(ev.half) === h);
    return `${evs.filter((e) => e.type === "for").length}-${evs.filter((e) => e.type !== "for").length}`;
  };
  const totalFor = (goalEvents || []).filter((e) => e.type === "for").length;
  const totalAgainst = (goalEvents || []).length - totalFor;

  return (
    <div style={overlayStyle} onClick={onClose}>
      <div style={{ ...modalCard, maxWidth: 620, maxHeight: "84vh", overflowY: "auto" }} onClick={(e) => e.stopPropagation()} className="fadein">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, position: "sticky", top: -18, background: T.surface, paddingTop: 2, zIndex: 1 }}>
          <div className="oswald" style={{ fontSize: 17, fontWeight: 600 }}>Resumen del partido</div>
          <button onClick={onClose} style={iconBtnSm}><X size={16} /></button>
        </div>

        <ResumenPartesTable match={{
          halves: halves.map((h) => ({ half: h, players: Object.values(statsByHalf[h] || {}) })),
          players: Object.values(stats), goalEvents,
        }} />

        {halves.map((h) => {
          const goalsThisHalf = (goalEvents || []).filter((ev) => Number(ev.half) === h);
          return (
            <div key={h} style={{ marginBottom: 22 }}>
              <SectionHeading title={halfLabel(h)} right={scoreOf(h)} />
              <StatsTable players={players} statsMap={statsByHalf[h] || {}} />
              <TeamTotalsStrip players={players} statsMap={statsByHalf[h] || {}} />
              {goalsThisHalf.length > 0 && (
                <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 8 }}>
                  {goalsThisHalf.map((ev) => <GoalLine key={ev.id} ev={ev} onEdit={onEditGoal ? () => onEditGoal(ev) : null} />)}
                </div>
              )}
            </div>
          );
        })}

        <div>
          <SectionHeading title="Total del partido" right={`${totalFor}-${totalAgainst}`} accent={T.red} />
          <StatsTable players={players} statsMap={stats} />
          <TeamTotalsStrip players={players} statsMap={stats} />
        </div>

        <DisciplineSection events={disciplineEvents} />
        <ZonedEventsSection events={zonedEvents} />
        <RotationsSection rotations={liveRotations} />
      </div>
    </div>
  );
}

function ScoreColumn({ labelNode, crest, score }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 4, width: 70 }}>
      {labelNode}
      {crest}
      {score}
    </div>
  );
}

function UpdateBanner({ onApply }) {
  return (
    <div style={{ maxWidth: 760, margin: "0 auto 16px", background: "rgba(230,57,70,0.12)", border: `1.5px solid ${T.red}`, borderRadius: 12, padding: "12px 16px", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
      <span style={{ fontSize: 13, color: T.text, fontWeight: 600 }}>Hay una versión nueva de la app lista para instalar.</span>
      <button onClick={onApply} style={{ ...ghostBtn, borderColor: T.red, color: T.red, fontSize: 12, padding: "8px 14px", fontWeight: 700 }}><RefreshCw size={13} /> Actualizar ahora</button>
    </div>
  );
}

function HomeView({
  team, onPickCrest, onReframeCrest, onRemoveCrest, matches, trainings, onNewMatch, onNewTraining,
  onGoRoster, onGoHistory, onExport, onExportGlobal, playerCount, onOpenTeams, teamCount,
  canInstall, onInstall, standalone, updateReady, onApplyUpdate, onCheckUpdate, matchInProgress, onResumeMatch, onOpenBackup,
  lastBackupAt, onForceUpdate,
}) {
  const [confirmForce, setConfirmForce] = useState(false);
  // Aviso de copia de seguridad: los datos solo viven en este dispositivo.
  const backupDays = lastBackupAt ? Math.floor((Date.now() - new Date(lastBackupAt).getTime()) / 86400000) : null;
  const backupStale = backupDays === null || backupDays >= 7;
  const wins = matches.filter((m) => m.teamGoals > m.rivalScore).length;
  const draws = matches.filter((m) => m.teamGoals === m.rivalScore).length;
  const losses = matches.filter((m) => m.teamGoals < m.rivalScore).length;
  const hasHistory = matches.length > 0 || trainings.length > 0;
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent || "") ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

  return (
    <div className="fadein" style={{ padding: "28px 20px 40px" }}>
      <div style={{ textAlign: "center", marginBottom: 14 }}>
        <div style={{ display: "inline-block" }}>
          <CrestAvatar crest={team.crest} size={84} onPick={onPickCrest} onReframe={onReframeCrest} onRemove={onRemoveCrest} shape="circle" />
        </div>
        <div className="oswald" style={{ fontSize: 24, fontWeight: 700, marginTop: 12, letterSpacing: 0.5 }}>{team.name}</div>
        <div style={{ fontSize: 11, color: T.dim, letterSpacing: 1.5, marginTop: 2 }}>{team.subtitle}</div>
        <button onClick={onOpenTeams} style={{ ...ghostBtn, marginTop: 12, fontSize: 11, padding: "6px 12px", margin: "12px auto 0" }}>
          <Settings size={12} /> {teamCount > 1 ? `Cambiar equipo (${teamCount})` : "Gestionar equipos"}
        </button>
      </div>

      {matchInProgress && (
        <div onClick={onResumeMatch} style={{ maxWidth: 760, margin: "0 auto 16px", background: "rgba(230,57,70,0.15)", border: `1.5px solid ${T.red}`, borderRadius: 12, padding: "12px 16px", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, cursor: "pointer" }}>
          <span style={{ fontSize: 13, fontWeight: 600 }}>Tienes un partido a medias</span>
          <span style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: T.red, fontWeight: 600 }}>Continuar <ArrowRight size={14} /></span>
        </div>
      )}

      {updateReady && <UpdateBanner onApply={onApplyUpdate} />}

      {matches.length > 0 && (
        <div style={{ display: "flex", justifyContent: "center", gap: 20, marginBottom: 24, flexWrap: "wrap" }}>
          <StatPill label="Partidos" value={matches.length} color={T.text} />
          <StatPill label="Victorias" value={wins} color={T.red} />
          <StatPill label="Empates" value={draws} color={T.dim} />
          <StatPill label="Derrotas" value={losses} color={T.negative} />
          {trainings.length > 0 && <StatPill label="Entrenos" value={trainings.length} color={T.red} />}
        </div>
      )}

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(220px,1fr))", gap: 12, maxWidth: 760, margin: "0 auto" }}>
        <HomeTile icon={Play} title="Nuevo partido" desc="Empieza a controlar minutos y estadísticas en directo" color={T.red} onClick={onNewMatch} />
        <HomeTile icon={Dumbbell} title="Nuevo entrenamiento" desc="Mide el tiempo de actividad de cada jugador" color={T.red} onClick={onNewTraining} />
        <HomeTile icon={Shirt} title="Plantilla" desc={`Gestiona jugadores, fotos y dorsales (${playerCount})`} color={T.text} onClick={onGoRoster} />
        <HomeTile icon={Trophy} title="Historial" desc={hasHistory ? `${matches.length} partido${matches.length === 1 ? "" : "s"} · ${trainings.length} entreno${trainings.length === 1 ? "" : "s"}` : "Todavía no hay partidos ni entrenamientos guardados"} color={T.text} onClick={onGoHistory} />
        <HomeTile icon={FileSpreadsheet} title="Exportar a Excel" desc={hasHistory ? "Descarga todas las estadísticas" : "Disponible cuando haya datos guardados"} color={hasHistory ? T.red : T.dim} onClick={hasHistory ? onExport : undefined} disabled={!hasHistory} />
        <HomeTile icon={FileSpreadsheet} title="Generar informe global" desc={hasHistory ? "Un Excel con toda la temporada y una hoja por partido" : "Disponible cuando haya partidos guardados"} color={matches.length ? T.red : T.dim} onClick={matches.length ? onExportGlobal : undefined} disabled={!matches.length} />
        <HomeTile icon={DatabaseBackup} title="Copia de seguridad" desc="Pasa los datos a otro dispositivo o recupéralos si este se rompe" color={T.text} onClick={onOpenBackup} />
      </div>

      {/* Instalarla en la pantalla de inicio es lo que garantiza que en el
          pabellón, sin wifi, la app abra igual y con todos los datos. */}
      {!standalone && (
        <div style={{ maxWidth: 760, margin: "20px auto 0", background: T.surface, border: `1px solid ${T.line}`, borderRadius: 14, padding: 16 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
            <Download size={16} color={T.red} />
            <span className="oswald" style={{ fontSize: 15, fontWeight: 600 }}>Instálala en tu dispositivo</span>
          </div>
          <div style={{ fontSize: 12, color: T.dim, lineHeight: 1.5 }}>
            {canInstall
              ? "Se abre a pantalla completa y funciona sin conexión, con los datos guardados en el propio dispositivo."
              : isIOS
                ? "En iPad/iPhone: botón Compartir → «Añadir a pantalla de inicio». Después funciona sin conexión y sin la barra de Safari."
                : "Desde el menú del navegador, elige «Instalar aplicación». Después funciona sin conexión."}
          </div>
          {canInstall && (
            <button onClick={onInstall} style={{ ...bigBtn, background: T.red, color: "#0A0A0A", marginTop: 12 }}>
              <Download size={15} /> Instalar app
            </button>
          )}
        </div>
      )}

      <div style={{ maxWidth: 760, margin: "16px auto 0", display: "flex", alignItems: "center", justifyContent: "center", gap: 6, fontSize: 11, color: T.dim, textAlign: "center", flexWrap: "wrap" }}>
        <WifiOff size={12} />
        Funciona sin conexión · los datos se guardan solo en este dispositivo
      </div>

      {/* La versión que corre en ESTE dispositivo, a la vista: es lo único que
          permite saber si una actualización ha llegado de verdad. */}
      <div style={{ maxWidth: 760, margin: "10px auto 0", display: "flex", alignItems: "center", justifyContent: "center", gap: 12, fontSize: 12, color: T.dim, flexWrap: "wrap" }}>
        <span>Versión <strong style={{ color: T.text }}>{__APP_VERSION__}</strong> · {__APP_BUILD_DATE__}</span>
        {!updateReady && (
          <button onClick={onCheckUpdate} style={{ ...ghostBtn, fontSize: 12, padding: "7px 12px" }}>
            <RefreshCw size={13} /> Buscar actualizaciones
          </button>
        )}
      </div>

      {/* Si la versión nueva no llega por el camino normal, esto descarga la app
          de cero. No borra los datos (equipos, partidos, plantilla). */}
      <div style={{ maxWidth: 760, margin: "8px auto 0", textAlign: "center", fontSize: 11, color: T.dim }}>
        {!confirmForce ? (
          <button onClick={() => setConfirmForce(true)} style={{ background: "none", border: "none", color: T.dim, textDecoration: "underline", cursor: "pointer", fontSize: 11 }}>¿No se actualiza? Forzar actualización</button>
        ) : matchInProgress ? (
          <span>Hay un partido en curso: termínalo (o ponlo en pausa y guárdalo) antes de forzar la actualización. <button onClick={() => setConfirmForce(false)} style={{ ...ghostBtn, display: "inline-flex", fontSize: 11, padding: "4px 10px", marginLeft: 6 }}>Vale</button></span>
        ) : (
          <span>
            Se vuelve a descargar la app (hace falta conexión). <strong style={{ color: T.text }}>Tus datos no se borran.</strong>{" "}
            <button onClick={() => { if (navigator.onLine === false) { setConfirmForce(false); return; } onForceUpdate(); }} style={{ ...ghostBtn, display: "inline-flex", fontSize: 11, padding: "4px 10px", marginLeft: 6, borderColor: T.red, color: T.red }}>{navigator.onLine === false ? "Sin conexión" : "Forzar ahora"}</button>
            <button onClick={() => setConfirmForce(false)} style={{ ...ghostBtn, display: "inline-flex", fontSize: 11, padding: "4px 10px", marginLeft: 6 }}>Cancelar</button>
          </span>
        )}
      </div>

      {matches.length > 0 && (
        <div style={{ maxWidth: 760, margin: "14px auto 0", display: "flex", alignItems: "center", justifyContent: "center", gap: 10, flexWrap: "wrap", fontSize: 12, color: backupStale ? T.amber : T.dim, background: backupStale ? "rgba(227,178,60,0.12)" : "transparent", border: backupStale ? `1px solid ${T.amber}` : "none", borderRadius: 10, padding: backupStale ? "8px 12px" : 0 }}>
          <span>
            {backupDays === null ? "Todavía no hay copia de seguridad de estos datos."
              : backupDays === 0 ? "Última copia de seguridad: hoy."
              : `Última copia de seguridad: hace ${backupDays} día${backupDays === 1 ? "" : "s"}.`}
            {backupStale && " Los datos solo viven en este dispositivo."}
          </span>
          {backupStale && <button onClick={onOpenBackup} style={{ ...ghostBtn, fontSize: 12, padding: "6px 12px", borderColor: T.amber, color: T.amber }}><DatabaseBackup size={13} /> Hacer copia ahora</button>}
        </div>
      )}

      {matches.length > 0 && (
        <div style={{ maxWidth: 760, margin: "26px auto 0" }}>
          <div style={{ fontSize: 12, fontWeight: 600, letterSpacing: 0.5, color: T.dim, textTransform: "uppercase", marginBottom: 10 }}>Últimos partidos</div>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {matches.slice(0, 3).map((m) => (
              <div key={m.date} onClick={onGoHistory} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", background: T.surface, border: `1px solid ${T.line}`, borderRadius: 12, padding: "10px 14px", cursor: "pointer", gap: 10 }}>
                <span style={{ fontSize: 12, color: T.dim }}>{new Date(m.date).toLocaleDateString("es-ES", { day: "2-digit", month: "short" })}</span>
                <span className="oswald" style={{ fontSize: 14, fontWeight: 600 }}>{team.name || ""} {m.teamGoals} — {m.rivalScore} {m.rivalName}</span>
                <ArrowRight size={14} color={T.dim} />
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function TeamManagerModal({ teams, activeTeamId, onSelect, onFieldChange, onFieldBlur, onPickCrest, onReframeCrest, onRemoveCrest, onAdd, onRemove, onClose }) {
  return (
    <div style={overlayStyle} onClick={onClose}>
      <div style={{ ...modalCard, maxWidth: 460 }} onClick={(e) => e.stopPropagation()} className="fadein">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
          <div className="oswald" style={{ fontSize: 18, fontWeight: 600 }}>Mis equipos</div>
          <button onClick={onClose} style={iconBtnSm}><X size={16} /></button>
        </div>
        <div style={{ fontSize: 12, color: T.dim, marginBottom: 14 }}>Cada equipo tiene su propia plantilla, marcador e historial de partidos.</div>

        <div style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: 360, overflowY: "auto" }}>
          {teams.map((t) => {
            const isActive = t.id === activeTeamId;
            return (
              <div key={t.id} style={{ display: "flex", gap: 10, alignItems: "center", background: isActive ? T.surface2 : T.surface, border: `1.5px solid ${isActive ? T.red : T.line}`, borderRadius: 12, padding: 10, flexWrap: "wrap" }}>
                <CrestAvatar crest={t.crest} size={40} onPick={(f) => onPickCrest(t.id, f)} onReframe={() => onReframeCrest(t.id, t.crest)} onRemove={() => onRemoveCrest(t.id)} />
                <div style={{ flex: 1, minWidth: 120 }}>
                  <EditableText value={t.name} onChange={(v) => onFieldChange(t.id, { name: v })} onBlurCommit={onFieldBlur} style={{ fontSize: 14, fontWeight: 600, color: T.text, width: "100%" }} placeholder="Nombre del equipo" />
                  <EditableText value={t.subtitle} onChange={(v) => onFieldChange(t.id, { subtitle: v })} onBlurCommit={onFieldBlur} style={{ fontSize: 12, color: T.dim, width: "100%", display: "block", marginTop: 2 }} placeholder="Categoría" />
                </div>
                {isActive ? (
                  <span style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11, fontWeight: 600, color: T.red, padding: "6px 10px" }}><Star size={12} /> Activo</span>
                ) : (
                  <button onClick={() => onSelect(t.id)} style={{ ...ghostBtn, borderColor: T.red, color: T.red, fontSize: 11, padding: "6px 10px" }}>Usar este</button>
                )}
                {teams.length > 1 && (
                  <button onClick={() => onRemove(t.id)} style={{ ...iconBtnSm, width: 30, height: 30, color: T.negative }}><Trash2 size={13} /></button>
                )}
              </div>
            );
          })}
        </div>

        <button onClick={onAdd} style={{ ...ghostBtn, borderColor: T.red, color: T.red, width: "100%", justifyContent: "center", marginTop: 12 }}>
          <Plus size={14} /> Añadir equipo
        </button>
      </div>
    </div>
  );
}

function StatPill({ label, value, color }) {
  return (
    <div style={{ textAlign: "center" }}>
      <div className="oswald" style={{ fontSize: 22, fontWeight: 700, color }}>{value}</div>
      <div style={{ fontSize: 9, color: T.dim, letterSpacing: 0.5, textTransform: "uppercase" }}>{label}</div>
    </div>
  );
}

function HomeTile({ icon: Icon, title, desc, color, onClick, disabled }) {
  return (
    <div onClick={onClick} className="tap-target" style={{ background: T.surface, border: `1px solid ${T.line}`, borderRadius: 16, padding: 18, cursor: disabled ? "default" : "pointer", opacity: disabled ? 0.55 : 1 }}>
      <div style={{ width: 40, height: 40, borderRadius: 10, background: T.surface3, display: "flex", alignItems: "center", justifyContent: "center", marginBottom: 12 }}>
        <Icon size={19} color={color} />
      </div>
      <div className="oswald" style={{ fontSize: 15, fontWeight: 600, marginBottom: 4 }}>{title}</div>
      <div style={{ fontSize: 12, color: T.dim, lineHeight: 1.4 }}>{desc}</div>
    </div>
  );
}

function ClockDial({ seconds, progress, running, half, size = 68 }) {
  const box = size / 2;
  const r = box - 4, c = 2 * Math.PI * r;
  const strokeWidth = size >= 90 ? 7 : 5;
  const fontSize = Math.round(size * 0.22);
  const labelSize = size >= 90 ? 13 : 11;
  const ringColor = !running ? T.white : seconds <= 60 ? T.amber : T.red;
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
      <div style={{ position: "relative", width: size, height: size }}>
        <svg viewBox={`0 0 ${size} ${size}`} style={{ width: size, height: size, transform: "rotate(-90deg)" }}>
          <circle cx={box} cy={box} r={r} fill="none" stroke={T.surface3} strokeWidth={strokeWidth} />
          <circle cx={box} cy={box} r={r} fill="none" stroke={ringColor} strokeWidth={strokeWidth} strokeDasharray={c} strokeDashoffset={c * (1 - progress)} strokeLinecap="round" style={{ transition: "stroke-dashoffset 1s linear" }} />
        </svg>
        <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center" }}>
          <div className="oswald" style={{ fontSize, fontWeight: 600 }}>{fmtClock(seconds)}</div>
        </div>
      </div>
      <div style={{ fontSize: labelSize, color: T.dim }}>
        <div>{halfLabel(half)}</div>
        <div style={{ color: running ? T.red : T.dim }}>{running ? "● en juego" : "○ parado"}</div>
      </div>
    </div>
  );
}

// A la 4ª falta acumulada de la parte, un resaltado pequeño (aviso); a la
// 5ª (y en adelante), uno grande con brillo -- porque la siguiente ya es
// lanzamiento de 10M. Vale igual para el marcador propio que para el rival.
// Mismo lenguaje visual que el marcador de goles (número oswald grande
// flanqueado por Menos/Más, con el Más coloreado) porque es el gesto que ya
// se usa a toda velocidad en pista -- práctico, sin reinventar nada nuevo.
// Regla real (FIFA): las 5 primeras faltas acumuladas de la parte se sancionan
// como siempre; desde la 6ª el rival tira libre directo sin barrera desde 10 m.
// Por eso la 4ª es aviso, la 5ª avisa de que la siguiente ya es 10M, y la 6ª y
// siguientes llevan la marca 10M.
function FoulsChip({ label, value, onInc, onDec }) {
  const danger = value >= 5;
  const doublePenalty = value >= 6;
  const warn = value === 4;
  const bg = danger ? "rgba(230,57,70,0.2)" : warn ? "rgba(227,178,60,0.15)" : T.surface2;
  const border = danger ? T.red : warn ? T.amber : T.line;
  const numColor = danger ? T.red : warn ? T.amber : T.text;
  const glow = danger ? "0 0 14px rgba(230,57,70,0.5)" : warn ? "0 0 8px rgba(227,178,60,0.35)" : "none";
  const plusBg = danger ? T.red : warn ? T.amber : T.negative;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4, background: bg, border: `1.5px solid ${border}`, borderRadius: 10, padding: "6px 10px", flex: 1, minWidth: 0, boxShadow: glow, transition: "background 0.2s ease, box-shadow 0.2s ease" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 4 }}>
        <span style={{ fontSize: 9, fontWeight: 800, color: T.dim, textTransform: "uppercase", letterSpacing: 0.4, whiteSpace: "nowrap" }}>{label}</span>
        {doublePenalty && <span style={{ fontSize: 9, fontWeight: 800, color: T.red, whiteSpace: "nowrap" }}>10M</span>}
        {value === 5 && <span style={{ fontSize: 9, fontWeight: 800, color: T.red, whiteSpace: "nowrap" }}>PRÓXIMA = 10M</span>}
      </div>
      <div className="oswald" style={{ fontSize: 22, fontWeight: 700, color: numColor, display: "flex", alignItems: "center", justifyContent: "center", gap: 6, transition: "color 0.2s ease" }}>
        <button onClick={onDec} style={iconBtnSm}><Minus size={11} /></button>
        {value}
        <button onClick={onInc} style={{ ...iconBtnSm, background: plusBg, color: "#0A0A0A" }}><Plus size={11} /></button>
      </div>
    </div>
  );
}

function TabBtn({ active, onClick, icon: Icon, label }) {
  return (
    <button onClick={onClick} style={{ display: "flex", alignItems: "center", gap: 6, padding: "9px 16px", background: active ? T.surface : "transparent", border: "none", borderBottom: active ? `2px solid ${T.red}` : "2px solid transparent", color: active ? T.text : T.dim, fontSize: 13, fontWeight: 500, cursor: "pointer", borderRadius: "8px 8px 0 0" }}>
      <Icon size={15} /> {label}
    </button>
  );
}

function PlayerCard({ player, stats, onCourt, accumulatedSeconds, stintSeconds, isKeeperCard, isActingKeeper, armed, onTap, onOpenStats, compact = false }) {
  const hasBadges = stats.goals > 0 || stats.yellow > 0 || stats.red > 0 || stats.fouls > 0 || stats.saves > 0;
  // El portero (o portero-jugador) en pista lleva fondo propio, distinto del
  // rojo del resto — así se distingue a simple vista sin tener que leer nada.
  const cardBg = !onCourt ? T.surface : isKeeperCard ? T.gk : T.red;
  const borderTint = !onCourt ? T.line : isKeeperCard ? "#9FC3EE" : "#F2A3A8";
  const glowColor = isKeeperCard ? "44,95,168" : "230,57,70";
  const fgColor = !onCourt ? T.text : isKeeperCard ? T.white : T.bg;
  const jerseyColor = !onCourt ? T.red : isKeeperCard ? T.white : T.bg;
  const accumColor = !onCourt ? T.dim : isKeeperCard ? "rgba(247,247,245,0.65)" : "rgba(10,10,10,0.55)";
  const chipBg = !onCourt ? T.surface2 : isKeeperCard ? "rgba(255,255,255,0.16)" : "rgba(10,10,10,0.18)";
  const chipBorder = !onCourt ? T.line : isKeeperCard ? "rgba(255,255,255,0.35)" : "rgba(10,10,10,0.3)";
  const chipColor = !onCourt ? T.dim : isKeeperCard ? T.white : T.bg;
  return (
    <div
      onClick={onTap}
      className={`tap-target${armed ? " armable" : ""}`}
      style={{
        background: cardBg,
        border: `${compact ? 2 : 3}px solid ${borderTint}`,
        boxShadow: onCourt ? `0 0 0 ${compact ? 2 : 3}px rgba(${glowColor},0.35), 0 6px 18px rgba(${glowColor},0.45)` : "none",
        borderRadius: 14, padding: compact ? 8 : 12, cursor: "pointer", minWidth: 0,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: compact ? 6 : 10 }}>
        <Avatar player={player} size={compact ? 44 : 72} />
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ fontSize: compact ? 12 : 14, fontWeight: 700, lineHeight: 1.25, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: fgColor }}>{player.name}</div>
          {/* El portero va anclado: no sale con un toque normal, así que esta
              etiqueta recuerda por qué su tarjeta se ve distinta y avisa
              cuando quien está parando no es el portero de plantilla. */}
          {isKeeperCard && (
            <div style={{ display: "inline-block", marginTop: 3, padding: "1px 6px", borderRadius: 999, background: "rgba(255,255,255,0.22)", fontSize: 8, fontWeight: 700, letterSpacing: 0.4, color: T.white }}>
              {isActingKeeper ? "PORTERO·JUGADOR" : "PORTERO"}
            </div>
          )}
        </div>
        <div className="oswald" style={{ fontSize: compact ? 26 : 34, fontWeight: 700, color: jerseyColor, lineHeight: 1, flexShrink: 0 }}>{player.number}</div>
      </div>

      {/* El tiempo de ESTA tanda en pista: solo existe mientras el jugador
          está en pista, así que solo se enseña entonces — a todo lo ancho de
          la tarjeta para aprovecharla, sin etiqueta porque es el único número
          grande, y en blanco para que se distinga del acumulado de más abajo
          a simple vista. */}
      {onCourt && (
        <div className="oswald" style={{ fontSize: compact ? 34 : 42, fontWeight: 700, lineHeight: 1, color: T.white, marginTop: compact ? 4 : 8 }}>
          {fmtMin(stintSeconds)}
        </div>
      )}

      {/* La ficha detallada del jugador estaba programada pero no había forma de
          llegar a ella: este botón es su acceso. El acumulado de la parte va
          justo encima, ya bien separado del número grande de arriba — mientras
          el jugador está en pista se queda congelado en lo que ya llevaba
          antes de esta tanda, y en cuanto sale salta de golpe a incluirla, en
          el mismo instante de la sustitución. */}
      <div style={{ display: "flex", alignItems: "baseline", gap: 5, marginTop: onCourt ? (compact ? 6 : 14) : 6 }}>
        <span style={{ fontSize: 9, fontWeight: 700, letterSpacing: 0.3, color: accumColor }}>Parte</span>
        <span className="oswald" style={{ fontSize: 14, fontWeight: 700, lineHeight: 1.1, color: accumColor }}>{fmtMin(accumulatedSeconds)}</span>
      </div>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: compact ? 4 : 6, gap: 6, minHeight: 22 }}>
        <div style={{ display: "flex", gap: compact ? 3 : 6, alignItems: "center", flexWrap: "wrap", minWidth: 0 }}>
          {hasBadges && (
            <>
              {stats.goals > 0 && <MiniBadge color={fgColor}>⚽ {stats.goals}</MiniBadge>}
              {stats.yellow > 0 && <MiniBadge color={onCourt ? fgColor : T.amber}>🟨 {stats.yellow}</MiniBadge>}
              {stats.red > 0 && <MiniBadge color={onCourt ? fgColor : T.negative}>🟥 {stats.red}</MiniBadge>}
              {stats.fouls > 0 && <MiniBadge color={fgColor}>⚠ {stats.fouls}</MiniBadge>}
              {stats.saves > 0 && <MiniBadge color={fgColor}>🧤 {stats.saves}</MiniBadge>}
            </>
          )}
        </div>
        <button
          onClick={(e) => { e.stopPropagation(); onOpenStats(); }}
          title={`Estadísticas de ${player.name}`}
          style={{
            display: "flex", alignItems: "center", gap: 4, background: chipBg,
            border: `1px solid ${chipBorder}`, borderRadius: 8, padding: "3px 8px",
            color: chipColor, fontSize: 10, fontWeight: 600, cursor: "pointer", flexShrink: 0,
          }}
        >
          <BarChart3 size={12} /> Ficha
        </button>
      </div>
    </div>
  );
}

function MiniBadge({ children, color }) { return <span style={{ fontSize: 11, color, fontWeight: 600 }}>{children}</span>; }

function TrainingPlayerCard({ player, seconds, active, onToggle }) {
  return (
    <div
      onClick={onToggle}
      className="tap-target"
      style={{
        background: active ? "rgba(230,57,70,0.30)" : T.surface,
        border: `2px solid ${active ? T.red : T.line}`,
        borderRadius: 14, padding: 12, cursor: "pointer",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
        <Avatar player={player} size={56} />
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: 10, color: active ? T.text : T.dim, fontWeight: 600 }}>{player.position}{player.isGK ? " · GK" : ""}</div>
          <div style={{ fontSize: 14, fontWeight: 600, lineHeight: 1.25, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 100 }}>{player.name}</div>
          <div className="oswald" style={{ fontSize: 18, fontWeight: 700, color: active ? T.red : T.dim }}>{fmtMin(seconds)}</div>
        </div>
      </div>
      <div style={{ marginTop: 8, fontSize: 10, fontWeight: 700, letterSpacing: 0.3, color: active ? T.red : T.dim }}>
        {active ? "● ACTIVO" : "○ PARADO"}
      </div>
    </div>
  );
}

function StatDrawer({ player, stats, canSave, onClose, onBump }) {
  return (
    <div style={overlayStyle} onClick={onClose}>
      <div style={{ ...modalCard, maxWidth: 420, maxHeight: "85vh", overflowY: "auto" }} onClick={(e) => e.stopPropagation()} className="fadein">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <Avatar player={player} size={48} />
            <div>
              <div style={{ fontSize: 11, color: T.dim }}>{player.position}{player.isGK ? " · Portero" : ""} · #{player.number}</div>
              <div className="oswald" style={{ fontSize: 19, fontWeight: 600 }}>{player.name}</div>
            </div>
          </div>
          <button onClick={onClose} style={iconBtnSm}><X size={16} /></button>
        </div>
        <div className="oswald" style={{ fontSize: 24, fontWeight: 700, color: T.red, margin: "12px 0 14px" }}>{fmtMin(stats.seconds)} <span style={{ fontSize: 12, color: T.dim, fontFamily: "Inter" }}>jugados</span></div>

        {/* Goles y asistencias NO se tocan desde aqui: un gol sumado a mano sube el
            marcador pero no deja fase, asistente, zona ni quinteto, y el resumen, la
            tabla de fases y el informe no lo ven. Se anotan con el boton Gol. */}
        <div style={{ fontSize: 11, color: T.dim, marginBottom: 10 }}>
          Goles: <strong style={{ color: T.text }}>{stats.goals || 0}</strong> · Asistencias: <strong style={{ color: T.text }}>{stats.assists || 0}</strong> — se anotan con el botón <strong>Gol</strong>.
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
          {STAT_DEFS.filter((d) => d.key !== "goals" && d.key !== "assists").map((d) => (
            <StatButton key={d.key} def={d} value={stats[d.key] || 0} onInc={() => onBump(d.key, 1)} onDec={() => onBump(d.key, -1)} />
          ))}
          {/* Paradas: solo para quien puede pararlas — el portero de plantilla,
              o quien esté ahora mismo jugando de portero-jugador. */}
          {canSave && GK_ACTIONS.map((d) => (
            <StatButton key={d.key} def={d} value={stats[d.key] || 0} onInc={() => onBump(d.key, 1)} onDec={() => onBump(d.key, -1)} />
          ))}
        </div>
      </div>
    </div>
  );
}

function StatButton({ def, value, onInc, onDec }) {
  const Icon = def.icon;
  return (
    <div style={{ background: T.surface2, border: `1px solid ${T.line}`, borderRadius: 12, padding: "10px 12px", display: "flex", alignItems: "center", justifyContent: "space-between" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}><Icon size={16} color={def.color} /><span style={{ fontSize: 13 }}>{def.label}</span></div>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <button onClick={onDec} style={iconBtnSm}><Minus size={12} /></button>
        <span className="oswald" style={{ minWidth: 16, textAlign: "center", fontWeight: 600 }}>{value}</span>
        <button onClick={onInc} style={{ ...iconBtnSm, background: def.color, color: "#0A0A0A" }}><Plus size={12} /></button>
      </div>
    </div>
  );
}

/* Importar jugadores desde un .json (copia de NPA Stats o de Quinteto, copia del
 * planificador o lista de jugadores). Antes de tocar nada enseña qué trae el
 * archivo y cómo quedaría la plantilla. La lógica vive en rosterImport.js. */
function RosterImport({ roster, onApply, replaceLocked }) {
  const inputRef = useRef(null);
  const [state, setState] = useState(null); // { fileName, groups, group, mode } | { error }
  const placeholder = isPlaceholderRoster(roster);

  const onFile = async (file) => {
    if (!file) return;
    let data = null;
    try { data = JSON.parse(await file.text()); } catch (e) { setState({ error: "El archivo no es un JSON válido." }); return; }
    const { groups } = parseRosterFile(data);
    if (!groups.length) { setState({ error: "No he encontrado jugadores en ese archivo (hace falta al menos un nombre por jugador)." }); return; }
    setState({ fileName: file.name, groups, group: 0, mode: placeholder && !replaceLocked ? "replace" : "merge" });
  };

  const close = () => { setState(null); if (inputRef.current) inputRef.current.value = ""; };
  const g = state && state.groups ? state.groups[state.group] : null;
  const preview = g ? mergeRoster(roster, g.players, state.mode) : null;

  return (
    <>
      <button onClick={() => inputRef.current && inputRef.current.click()} style={ghostBtn}><FileUp size={14} /> Importar (.json)</button>
      <input ref={inputRef} type="file" accept="application/json,.json" style={{ display: "none" }} onChange={(e) => onFile(e.target.files && e.target.files[0])} />
      {state && (
        <div style={overlayStyle} onClick={close}>
          <div style={{ ...modalCard, maxWidth: 480, maxHeight: "86vh", overflowY: "auto" }} onClick={(e) => e.stopPropagation()} className="fadein">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <div className="oswald" style={{ fontSize: 18, fontWeight: 600 }}>Importar jugadores</div>
              <button type="button" onClick={close} style={iconBtnSm} aria-label="Cerrar"><X size={16} /></button>
            </div>
            {state.error ? (
              <div role="alert" style={{ fontSize: 13, color: T.negative, marginBottom: 12 }}>{state.error}</div>
            ) : (
              <>
                <div style={{ fontSize: 12, color: T.dim, marginBottom: 10 }}>{state.fileName}</div>
                {state.groups.length > 1 && (
                  <label style={{ display: "block", marginBottom: 12 }}>
                    <span style={{ fontSize: 11, fontWeight: 700, color: T.dim, textTransform: "uppercase", letterSpacing: 0.4 }}>El archivo trae varias plantillas</span>
                    <select value={state.group} onChange={(e) => setState({ ...state, group: Number(e.target.value) })} style={{ display: "block", width: "100%", marginTop: 4, background: T.surface2, border: `1px solid ${T.line}`, borderRadius: 8, color: T.text, padding: "8px 10px", minHeight: 40 }}>
                      {state.groups.map((gr, i) => <option key={i} value={i}>{gr.label} ({gr.players.length})</option>)}
                    </select>
                  </label>
                )}
                <div style={{ border: `1px solid ${T.line}`, borderRadius: 10, maxHeight: 200, overflowY: "auto", marginBottom: 12 }}>
                  {g.players.map((p, i) => (
                    <div key={i} style={{ display: "flex", gap: 10, padding: "6px 10px", borderTop: i ? `1px solid ${T.line}` : "none", fontSize: 13 }}>
                      <span style={{ width: 28, color: T.red, fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>{p.number ?? "—"}</span>
                      <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p.name}</span>
                      <span style={{ color: T.dim, fontSize: 12 }}>{p.position ? POS_LABEL[p.position] : "sin posición"}{p.photo ? " · foto" : ""}</span>
                    </div>
                  ))}
                </div>
                <div role="radiogroup" aria-label="Cómo entran los jugadores" style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 12 }}>
                  {[
                    ["merge", "Añadir y actualizar", "Los nuevos se añaden; a los que ya están (mismo nombre) se les actualiza dorsal, posición y foto. No se borra a nadie."],
                    ["replace", "Sustituir la plantilla", replaceLocked ? "No disponible con un partido en curso." : "La plantilla pasa a ser la del archivo. Quien ya estaba conserva su historial; los que no vienen en el archivo salen de la plantilla (sus partidos guardados no cambian)."],
                  ].map(([value, label, hint]) => (
                    <label key={value} style={{ display: "flex", gap: 10, alignItems: "flex-start", cursor: value === "replace" && replaceLocked ? "not-allowed" : "pointer", opacity: value === "replace" && replaceLocked ? 0.5 : 1 }}>
                      <input type="radio" name="roster-mode" value={value} checked={state.mode === value} disabled={value === "replace" && replaceLocked} onChange={() => setState({ ...state, mode: value })} style={{ marginTop: 3, accentColor: T.red }} />
                      <span><span style={{ fontSize: 13, fontWeight: 600 }}>{label}</span><span style={{ display: "block", fontSize: 11.5, color: T.dim, lineHeight: 1.45 }}>{hint}</span></span>
                    </label>
                  ))}
                </div>
                <div role="status" style={{ fontSize: 12.5, marginBottom: 14 }}>
                  Quedarán <b>{preview.roster.length}</b> jugadores: {preview.added} nuevo{preview.added === 1 ? "" : "s"}, {preview.updated} actualizado{preview.updated === 1 ? "" : "s"}{preview.removed ? `, ${preview.removed} fuera de la plantilla` : ""}.
                  {placeholder && state.mode === "merge" && <span style={{ display: "block", color: T.dim, fontSize: 11.5, marginTop: 4 }}>Tu plantilla actual son los jugadores de ejemplo («Jugador 1…»): si eliges añadir, se quedan.</span>}
                </div>
              </>
            )}
            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
              <button onClick={close} style={ghostBtn}>Cancelar</button>
              {!state.error && <button onClick={() => { onApply(preview.roster, preview); close(); }} style={{ ...ghostBtn, background: T.red, borderColor: T.red, color: "#fff", fontWeight: 700 }}>Importar</button>}
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function RosterEditor({ players, onImport, replaceLocked, onAdd, onRemove, onSave, onNewFile, onReframe }) {
  return (
    <div className="fadein">
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, fontWeight: 600, letterSpacing: 0.5, color: T.text, textTransform: "uppercase" }}>
          <Shirt size={14} /> Plantilla · {players.length}
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", justifyContent: "flex-end" }}>
          {onImport && <RosterImport roster={players} onApply={onImport} replaceLocked={replaceLocked} />}
          <button onClick={onAdd} style={{ ...ghostBtn, borderColor: T.red, color: T.red }}><Plus size={14} /> Añadir jugador</button>
        </div>
      </div>
      <div style={{ fontSize: 12, color: T.dim, marginBottom: 12 }}>Toca la foto para moverla y encuadrarla, la cámara para elegir otra, o la X para quitarla.</div>
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {players.map((p) => (
          <div key={p.id} style={{ display: "flex", gap: 10, alignItems: "center", background: T.surface, border: `1px solid ${T.line}`, borderRadius: 12, padding: 10, flexWrap: "wrap" }}>
            <EditableAvatar player={p} size={58} onNewFile={(file) => onNewFile(p.id, file)} onReframe={() => onReframe(p.id, p.photo)} onRemove={() => onSave(p.id, { photo: null })} />
            <input type="number" inputMode="numeric" value={p.number} onChange={(e) => onSave(p.id, { number: Number(e.target.value) || 0 })} style={{ width: 56, background: T.surface2, border: `1px solid ${T.line}`, borderRadius: 8, color: T.red, padding: "8px 4px", textAlign: "center", fontWeight: 700 }} />
            <input value={p.name} onChange={(e) => onSave(p.id, { name: e.target.value })} style={{ flex: 1, minWidth: 110, background: T.surface2, border: `1px solid ${T.line}`, borderRadius: 8, color: T.text, padding: "8px 10px" }} />
            <select value={p.position} onChange={(e) => onSave(p.id, { position: e.target.value, isGK: e.target.value === "POR" })} style={{ background: T.surface2, border: `1px solid ${T.line}`, borderRadius: 8, color: T.text, padding: "8px 6px" }}>
              {POSITIONS.map((pos) => <option key={pos} value={pos}>{POS_LABEL[pos]}</option>)}
            </select>
            <button onClick={() => onRemove(p.id)} style={{ ...iconBtnSm, width: 34, height: 34, color: T.negative }}><Trash2 size={15} /></button>
          </div>
        ))}
      </div>
    </div>
  );
}

// `matches` solo sirve para releer la papelera cuando cambia el historial.
function Papelera({ teamId, matches, onRestored }) {
  const [items, setItems] = useState([]);
  useEffect(() => {
    let vivo = true;
    listarPapelera(storage, teamId).then((x) => vivo && setItems(x));
    return () => { vivo = false; };
  }, [teamId, matches]);
  if (!items.length) return null;
  return (
    <details style={{ marginTop: 16, fontSize: 13, color: T.dim }}>
      <summary style={{ cursor: "pointer" }}>Papelera ({items.length})</summary>
      {items.map(({ key, match }) => (
        <div key={key} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, padding: "8px 0", borderBottom: `1px solid ${T.line}` }}>
          <span>{match.rivalName || "Rival"} · {new Date(match.date).toLocaleDateString("es-ES", { day: "2-digit", month: "long", year: "numeric" })}</span>
          <button style={ghostBtn} onClick={async () => { await restaurar(storage, key); onRestored(); }}>Restaurar</button>
        </div>
      ))}
    </details>
  );
}

function HistoryView({ matches, trainings, teamId, teamName, teamCrest, rosterPlayers, subTab, onSubTabChange, onExport, onExportGlobal, onDeleteMatch, onRestoreMatch, onCreateReport, onEditGoal }) {
  const [open, setOpen] = useState(null);
  const total = matches.length + trainings.length;
  return (
    <div className="fadein">
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12, flexWrap: "wrap", gap: 8 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, fontWeight: 600, letterSpacing: 0.5, color: T.text, textTransform: "uppercase" }}>
          <History size={14} /> Historial · {total}
        </div>
        {total > 0 && (
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button onClick={onExport} style={{ ...ghostBtn, borderColor: T.red, color: T.red }}><FileSpreadsheet size={14} /> Exportar a Excel</button>
            <button onClick={onExportGlobal} disabled={!matches.length} style={{ ...ghostBtn, borderColor: T.red, color: T.red }}><FileSpreadsheet size={14} /> Generar informe global</button>
          </div>
        )}
      </div>

      <div style={{ display: "flex", gap: 6, marginBottom: 14, flexWrap: "wrap" }}>
        <SubTabBtn active={subTab === "partidos"} onClick={() => onSubTabChange("partidos")} label={`Partidos (${matches.length})`} />
        <SubTabBtn active={subTab === "entrenamientos"} onClick={() => onSubTabChange("entrenamientos")} label={`Entrenamientos (${trainings.length})`} />
        <SubTabBtn active={subTab === "estadisticas"} onClick={() => onSubTabChange("estadisticas")} label="Fases de gol" />
        <SubTabBtn active={subTab === "zonas"} onClick={() => onSubTabChange("zonas")} label="Zonas" />
        <SubTabBtn active={subTab === "jugadores"} onClick={() => onSubTabChange("jugadores")} label="Jugadores" />
        <SubTabBtn active={subTab === "analisis"} onClick={() => onSubTabChange("analisis")} label="Análisis" />
      </div>

      {subTab === "partidos" && (
        !matches.length ? (
          <div style={{ padding: 20, textAlign: "center", color: T.dim, fontSize: 13, border: `1px dashed ${T.line}`, borderRadius: 12 }}>Todavía no hay partidos guardados. Finaliza un partido para verlo aquí.</div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {matches.map((m) => (
              <SavedMatchCard
                key={m.date} match={m} teamName={teamName} teamCrest={teamCrest} rosterPlayers={rosterPlayers}
                isOpen={open === m.date}
                onToggle={() => setOpen(open === m.date ? null : m.date)}
                onDelete={() => onDeleteMatch(m)}
                onCreateReport={onCreateReport}
                onEditGoal={(event) => onEditGoal(m, event)}
              />
            ))}
          </div>
        )
      )}

      {subTab === "partidos" && <Papelera teamId={teamId} matches={matches} onRestored={onRestoreMatch} />}

      {subTab === "entrenamientos" && (
        !trainings.length ? (
          <div style={{ padding: 20, textAlign: "center", color: T.dim, fontSize: 13, border: `1px dashed ${T.line}`, borderRadius: 12 }}>Todavía no hay entrenamientos guardados. Finaliza una sesión para verla aquí.</div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {trainings.map((t) => {
              const isOpen = open === t.date;
              const activeCount = t.players.filter((p) => p.seconds > 0).length;
              return (
                <div key={t.date} style={{ background: T.surface, border: `1px solid ${T.line}`, borderRadius: 14, overflow: "hidden" }}>
                  <div onClick={() => setOpen(isOpen ? null : t.date)} style={{ padding: 14, display: "flex", justifyContent: "space-between", alignItems: "center", cursor: "pointer", gap: 10 }}>
                    <div>
                      <div style={{ fontSize: 11, color: T.dim }}>{new Date(t.date).toLocaleDateString("es-ES", { day: "2-digit", month: "long", year: "numeric" })}</div>
                      <div className="oswald" style={{ fontSize: 16, fontWeight: 600 }}>Duración: {fmtMin(t.durationSeconds)}</div>
                    </div>
                    <div style={{ fontSize: 11, color: T.dim }}>{activeCount} jugador{activeCount === 1 ? "" : "es"} con actividad</div>
                  </div>
                  {isOpen && (
                    <div style={{ borderTop: `1px solid ${T.line}`, padding: 12, overflowX: "auto" }}>
                      <table style={{ width: "100%", fontSize: 12, borderCollapse: "collapse" }}>
                        <thead>
                          <tr style={{ color: T.dim, textAlign: "left" }}>
                            <th style={{ padding: "4px 6px" }}>#</th><th style={{ padding: "4px 6px" }}>Jugador</th><th style={{ padding: "4px 6px" }}>Posición</th><th style={{ padding: "4px 6px" }}>Tiempo activo</th>
                          </tr>
                        </thead>
                        <tbody>
                          {t.players.filter((p) => p.seconds > 0).sort((a, b) => b.seconds - a.seconds).map((p, i) => (
                            <tr key={i} style={{ borderTop: `1px solid ${T.line}` }}>
                              <td style={{ padding: "4px 6px", color: T.red, fontWeight: 600 }}>{p.number}</td>
                              <td style={{ padding: "4px 6px" }}>{p.name}</td>
                              <td style={{ padding: "4px 6px" }}>{p.position}</td>
                              <td style={{ padding: "4px 6px" }}>{fmtMin(p.seconds)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )
      )}

      {subTab === "estadisticas" && (
        <SeasonGoalStatsView
          matches={matches} teamName={teamName}
          onRowClick={(date) => { setOpen(date); onSubTabChange("partidos"); }}
        />
      )}

      {subTab === "zonas" && <SeasonZonesView matches={matches} teamName={teamName} />}

      {subTab === "jugadores" && <SeasonPlayersView matches={matches} teamId={teamId} teamName={teamName} />}

      {subTab === "analisis" && <SeasonAnalysisView matches={matches} teamId={teamId} teamName={teamName} />}
    </div>
  );
}

/* Donut sencillo en SVG (sin canvas: esto vive en pantalla, no en un PDF
   rasterizado) para ver de un vistazo qué categoría pesa más en el reparto. */
function StatDonut({ segments, size = 128, strokeWidth = 20 }) {
  const active = segments.filter((s) => s.value > 0);
  const total = active.reduce((s, x) => s + x.value, 0);
  if (!total) return <div style={{ fontSize: 11, color: "#aaa", textAlign: "center", padding: 20 }}>Sin goles registrados.</div>;
  const r = (size - strokeWidth) / 2;
  const c = size / 2;
  const circumference = 2 * Math.PI * r;
  let offset = 0;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
      <circle cx={c} cy={c} r={r} fill="none" stroke="#eef0f2" strokeWidth={strokeWidth} />
      {active.map((s, i) => {
        const dash = (s.value / total) * circumference;
        const el = (
          <circle key={i} cx={c} cy={c} r={r} fill="none" stroke={s.color} strokeWidth={strokeWidth}
            strokeDasharray={`${dash} ${circumference - dash}`} strokeDashoffset={-offset}
            transform={`rotate(-90 ${c} ${c})`} strokeLinecap="butt" />
        );
        offset += dash;
        return el;
      })}
      <text x={c} y={c - 6} textAnchor="middle" fontSize={size * 0.22} fontWeight={800} fill="#15181c">{total}</text>
      <text x={c} y={c + 14} textAnchor="middle" fontSize={size * 0.09} fontWeight={600} fill="#9aa0a6">GOLES</text>
    </svg>
  );
}

/* Barra horizontal de comparación a favor / en contra por categoría --
   mismo patrón visual que el ranking de minutos del informe de partido
   (una barra de color con el ancho proporcional al máximo del bloque). */
function GoalStatBar({ label, color, forValue, againstValue, max }) {
  const pct = (v) => `${max ? (v / max) * 100 : 0}%`;
  return (
    <div style={{ marginBottom: 8 }}>
      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 10.5, fontWeight: 700, color: "#3a3a3a", marginBottom: 3 }}>
        <span>{label}</span>
        <span><span style={{ color: PAL_FAVOR }}>{forValue}</span> · <span style={{ color: PAL_CONTRA }}>{againstValue}</span></span>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
        <div style={{ background: "#f0f1f3", borderRadius: 5, height: 8, overflow: "hidden" }}>
          <div style={{ width: pct(forValue), height: "100%", background: color }} />
        </div>
        <div style={{ background: "#f0f1f3", borderRadius: 5, height: 8, overflow: "hidden" }}>
          <div style={{ width: pct(againstValue), height: "100%", background: color, opacity: 0.45 }} />
        </div>
      </div>
    </div>
  );
}
const PAL_FAVOR = "#1FA971", PAL_CONTRA = "#D93B4A";

/* Marcador de temporada de "fases de gol", al estilo del informe de
   Emanuel Santoro: tabla coloreada por categoría con GOLES A FAVOR y EN
   CONTRA espejados, fila de TOTALES y una fila por partido -- aquí una fila
   por partido propio, no por equipo rival de liga, que es la unidad que
   tiene sentido siguiendo a un solo equipo durante la temporada. Se calcula
   solo a partir de las fases que ya se etiquetan al registrar cada gol
   durante el partido: no hace falta teclear nada aparte. */
function SeasonGoalStatsView({ matches, teamName, onRowClick }) {
  const rows = useMemo(() => seasonGoalStatsRows(matches), [matches]);
  const totalsFor = useMemo(() => sumSeasonGoalCounts(rows, "forCounts"), [rows]);
  const totalsAgainst = useMemo(() => sumSeasonGoalCounts(rows, "againstCounts"), [rows]);
  const totalForAll = Object.values(totalsFor).reduce((a, b) => a + b, 0);
  const totalAgainstAll = Object.values(totalsAgainst).reduce((a, b) => a + b, 0);

  if (!rows.length) {
    return <div style={{ padding: 20, textAlign: "center", color: T.dim, fontSize: 13, border: `1px dashed ${T.line}`, borderRadius: 12 }}>Todavía no hay partidos guardados para calcular el marcador de fases de gol.</div>;
  }

  const groupTotal = (totals, group) => group.phases.reduce((s, p) => s + (totals[p.key] || 0), 0);
  const maxPhaseValue = Math.max(1, ...GOAL_PHASES.map((p) => Math.max(totalsFor[p.key] || 0, totalsAgainst[p.key] || 0)));

  const thGroup = (color) => ({ background: color, color: "#fff", fontSize: 10, fontWeight: 800, textTransform: "uppercase", letterSpacing: 0.3, padding: "6px 4px", textAlign: "center", whiteSpace: "nowrap" });
  const thPhase = (color) => ({ background: `${color}22`, color: "#15181c", fontSize: 9.5, fontWeight: 700, padding: "5px 4px", textAlign: "center", borderTop: `2px solid ${color}`, minWidth: 46 });
  const tdNum = { padding: "5px 4px", textAlign: "center", fontSize: 12, fontVariantNumeric: "tabular-nums" };

  return (
    <div className="fadein">
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: 14 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, fontWeight: 600, letterSpacing: 0.5, color: T.text, textTransform: "uppercase" }}>
          <BarChart3 size={14} /> Fases de gol de la temporada
        </div>
        <button onClick={() => exportSeasonGoalStatsToExcel(matches, teamName)} style={{ ...ghostBtn, borderColor: T.red, color: T.red }}>
          <FileSpreadsheet size={14} /> Exportar a Excel
        </button>
      </div>

      {/* ---- Donuts de origen: a favor y en contra, uno junto al otro ---- */}
      <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginBottom: 16 }}>
        {[{ label: "De dónde vienen nuestros goles", totals: totalsFor, total: totalForAll }, { label: "De dónde nos hacen goles", totals: totalsAgainst, total: totalAgainstAll }].map((block, i) => (
          <div key={i} style={{ flex: "1 1 260px", background: "#fff", borderRadius: 14, padding: 14, boxShadow: "0 1px 3px rgba(15,23,32,0.08)" }}>
            <div style={{ fontSize: 10.5, fontWeight: 800, color: "#6b7280", textTransform: "uppercase", textAlign: "center", marginBottom: 8 }}>{block.label}</div>
            <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
              <StatDonut segments={GOAL_PHASE_GROUPS.map((g) => ({ value: groupTotal(block.totals, g), color: g.color }))} />
              <div style={{ display: "flex", flexDirection: "column", gap: 5, flex: 1, minWidth: 0 }}>
                {GOAL_PHASE_GROUPS.filter((g) => groupTotal(block.totals, g) > 0).map((g) => {
                  const v = groupTotal(block.totals, g);
                  const pct = block.total ? Math.round((v / block.total) * 100) : 0;
                  return (
                    <div key={g.id} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 10.5, color: "#15181c" }}>
                      <span style={{ width: 8, height: 8, borderRadius: "50%", background: g.color, flexShrink: 0 }} />
                      <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{g.label}</span>
                      <b>{v}</b><span style={{ color: "#9aa0a6", width: 30, textAlign: "right" }}>{pct}%</span>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        ))}
      </div>

      {/* ---- Barras de comparación por fase individual, a favor vs en contra ---- */}
      <div style={{ background: "#fff", borderRadius: 14, padding: 14, marginBottom: 16, boxShadow: "0 1px 3px rgba(15,23,32,0.08)" }}>
        <div style={{ fontSize: 10.5, fontWeight: 800, color: "#6b7280", textTransform: "uppercase", marginBottom: 10 }}>
          <span style={{ color: PAL_FAVOR }}>■</span> A favor &nbsp; <span style={{ color: PAL_CONTRA }}>■</span> En contra &nbsp;·&nbsp; por fase
        </div>
        {GOAL_PHASES.filter((p) => (totalsFor[p.key] || 0) + (totalsAgainst[p.key] || 0) > 0).map((p) => (
          <GoalStatBar key={p.key} label={p.label} color={p.color} forValue={totalsFor[p.key] || 0} againstValue={totalsAgainst[p.key] || 0} max={maxPhaseValue} />
        ))}
      </div>

      {/* ---- Tabla coloreada, estilo Santoro: TOTALES + una fila por partido ----
         Con 2x9 fases + 2 totales la tabla es ancha de verdad en una tablet, así
         que la columna de fecha/rival queda fija al hacer scroll horizontal --
         si no, es fácil perder de qué partido es cada fila. Cada fila, además,
         lleva al partido correspondiente en "Partidos" (mismo gesto que ya usan
         las tarjetas del historial: tocar para abrir). */}
      <div style={{ background: "#fff", borderRadius: 14, padding: 14, overflowX: "auto", boxShadow: "0 1px 3px rgba(15,23,32,0.08)" }}>
        <table style={{ borderCollapse: "collapse", width: "100%" }}>
          <thead>
            <tr>
              <th rowSpan={3} style={{ ...thGroup("#15181c"), textAlign: "left", padding: "6px 8px", position: "sticky", left: 0, zIndex: 2 }}>Partido</th>
              <th colSpan={GOAL_PHASES.length + 1} style={thGroup("#3a3a3a")}>GOLES A FAVOR ({totalForAll})</th>
              <th colSpan={GOAL_PHASES.length + 1} style={thGroup("#3a3a3a")}>GOLES EN CONTRA ({totalAgainstAll})</th>
            </tr>
            <tr>
              {GOAL_PHASE_GROUPS.map((g) => (
                <th key={`for-g-${g.id}`} colSpan={g.phases.length} style={thGroup(g.color)}>{g.label}</th>
              ))}
              <th rowSpan={2} style={thGroup("#3a3a3a")}>Total</th>
              {GOAL_PHASE_GROUPS.map((g) => (
                <th key={`against-g-${g.id}`} colSpan={g.phases.length} style={thGroup(g.color)}>{g.label}</th>
              ))}
              <th rowSpan={2} style={thGroup("#3a3a3a")}>Total</th>
            </tr>
            <tr>
              {GOAL_PHASES.map((p) => (
                <th key={`for-p-${p.key}`} style={thPhase(p.color)}>{p.label}</th>
              ))}
              {GOAL_PHASES.map((p) => (
                <th key={`against-p-${p.key}`} style={thPhase(p.color)}>{p.label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            <tr style={{ background: "#FDF6DD" }}>
              <td style={{ padding: "6px 8px", fontWeight: 800, fontSize: 12, position: "sticky", left: 0, background: "#FDF6DD", zIndex: 1 }}>TOTALES</td>
              {GOAL_PHASES.map((p) => <td key={`ft-${p.key}`} style={{ ...tdNum, fontWeight: 800 }}>{totalsFor[p.key] || 0}</td>)}
              <td style={{ ...tdNum, fontWeight: 800 }}>{totalForAll}</td>
              {GOAL_PHASES.map((p) => <td key={`at-${p.key}`} style={{ ...tdNum, fontWeight: 800 }}>{totalsAgainst[p.key] || 0}</td>)}
              <td style={{ ...tdNum, fontWeight: 800 }}>{totalAgainstAll}</td>
            </tr>
            {rows.map((row, i) => {
              const rowForTotal = Object.values(row.forCounts).reduce((a, b) => a + b, 0);
              const rowAgainstTotal = Object.values(row.againstCounts).reduce((a, b) => a + b, 0);
              const rowBg = i % 2 ? "#fafbfc" : "#fff";
              return (
                <tr
                  key={row.date} onClick={() => onRowClick && onRowClick(row.date)}
                  style={{ borderTop: "1px solid #eef0f2", background: rowBg, cursor: onRowClick ? "pointer" : "default" }}
                >
                  <td style={{ padding: "5px 8px", fontSize: 11, whiteSpace: "nowrap", position: "sticky", left: 0, background: rowBg, zIndex: 1 }}>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                      {new Date(row.date).toLocaleDateString("es-ES", { day: "2-digit", month: "2-digit" })} <span style={{ color: "#9aa0a6" }}>vs {row.rivalName}</span>
                      {onRowClick && <ArrowRight size={11} color="#C0202E" />}
                    </span>
                  </td>
                  {GOAL_PHASES.map((p) => <td key={`fr-${p.key}`} style={tdNum}>{row.forCounts[p.key] || 0}</td>)}
                  <td style={{ ...tdNum, fontWeight: 700 }}>{rowForTotal}</td>
                  {GOAL_PHASES.map((p) => <td key={`ar-${p.key}`} style={tdNum}>{row.againstCounts[p.key] || 0}</td>)}
                  <td style={{ ...tdNum, fontWeight: 700 }}>{rowAgainstTotal}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/* Jugadores: totales de la plantilla en el periodo elegido y ficha individual
   (pantalla + PDF + CSV). La logica vive en jugadores.js y el HTML de la ficha
   en fichaHtml.js, los dos probados; aqui solo hay pantalla. La ficha que se ve
   es el mismo HTML que se vuelca al PDF. */
/* Análisis de temporada: la memoria (resultados, fases, goles por minuto,
   jugadores y quintetos) del periodo elegido. Lo que se ve es el mismo HTML que
   se vuelca al PDF. La lógica vive en analisis.js y el HTML en memoriaHtml.js. */
function SeasonAnalysisView({ matches, teamId, teamName }) {
  const [periodValue, setPeriodValue] = useState("all");
  const [bucketMin, setBucketMin] = useState(5); // tamaño del tramo de "goles por minuto": 2, 3, 5 o 10
  const [notes, setNotes] = useState("");
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState("");
  const notesRef = useRef({ text: "", dirty: false });
  const timerRef = useRef(null);
  const noteKey = teamId ? `seasonnote:${teamId}` : null;

  const period = useMemo(() => periodFromValue(periodValue), [periodValue]);
  const periodLabel = periodLabelOf(periodValue, matches);
  const chosen = useMemo(() => selectMatches(matches, period), [matches, period]);
  const sortedMatches = useMemo(() => [...matches].sort((a, b) => new Date(b.date) - new Date(a.date)), [matches]);

  const flushNotes = () => {
    if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
    if (!notesRef.current.dirty || !noteKey) return;
    notesRef.current.dirty = false;
    if (notesRef.current.text.trim()) storage.set(noteKey, notesRef.current.text); else storage.del(noteKey);
  };
  useEffect(() => {
    notesRef.current = { text: "", dirty: false };
    setNotes("");
    if (!noteKey) return undefined;
    let alive = true;
    storage.get(noteKey).then((r) => { if (alive && r && typeof r.value === "string") { notesRef.current.text = r.value; setNotes(r.value); } });
    return () => { alive = false; flushNotes(); };
  }, [noteKey]);
  const onNotes = (text) => {
    setNotes(text);
    notesRef.current = { text, dirty: true };
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(flushNotes, 800);
  };

  const html = useMemo(() => buildSeasonReportHtml({
    teamName, periodLabel, summary: seasonSummary(chosen), minutes: goalsByMinute(chosen, bucketMin), quintets: quintetBalance(chosen),
    phases: goalsByPhase(chosen), phaseOrder: GOAL_PHASES, playersTable: seasonTable(matches, period), notes,
  }), [chosen, matches, period, teamName, periodLabel, notes, bucketMin]);

  const exportPdf = async () => {
    if (exporting) return;
    setExporting(true); setExportError("");
    try { await exportReportToPdf(html, `${sanitizeFileName(teamName) || "equipo"}_memoria_${new Date().toISOString().slice(0, 10)}.pdf`); }
    catch (e) { setExportError("No se pudo generar el PDF. Prueba otra vez."); }
    setExporting(false);
  };

  if (!matches.length) {
    return <div style={{ padding: 20, textAlign: "center", color: T.dim, fontSize: 13, border: `1px dashed ${T.line}`, borderRadius: 12 }}>Todavía no hay partidos guardados para analizar.</div>;
  }
  const labelStyle = { fontSize: 10, fontWeight: 700, color: T.dim, textTransform: "uppercase", letterSpacing: 0.4, display: "block", marginBottom: 4 };
  const selectStyle = { background: T.surface2, border: `1px solid ${T.line}`, borderRadius: 8, color: T.text, padding: "8px 10px", width: "100%" };
  return (
    <div className="fadein">
      <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "flex-end", marginBottom: 12 }}>
        <label style={{ flex: "1 1 220px" }}><span style={labelStyle}>Periodo</span>
          <select value={periodValue} onChange={(e) => setPeriodValue(e.target.value)} style={selectStyle}>
            <option value="all">Toda la temporada ({matches.length})</option>
            {matches.length > 3 && <option value="last3">Últimos 3 partidos</option>}
            {matches.length > 5 && <option value="last5">Últimos 5 partidos</option>}
            {sortedMatches.map((m) => <option key={m.date} value={`m:${m.date}`}>{new Date(m.date).toLocaleDateString("es-ES", { day: "2-digit", month: "2-digit" })} vs {m.rivalName || "Rival"}</option>)}
          </select>
        </label>
        <label style={{ flex: "0 1 170px" }}><span style={labelStyle}>Goles por minuto: tramo</span>
          <select value={bucketMin} onChange={(e) => setBucketMin(Number(e.target.value))} style={selectStyle}>
            {BUCKET_OPTIONS.map((n) => <option key={n} value={n}>{n} minutos</option>)}
          </select>
        </label>
        <button onClick={exportPdf} disabled={exporting} style={{ ...ghostBtn, borderColor: T.red, color: T.red, fontWeight: 700, opacity: exporting ? 0.6 : 1 }}><Download size={14} /> {exporting ? "Generando…" : "Descargar memoria (PDF)"}</button>
      </div>
      {exportError && <div style={{ color: T.negative, fontSize: 12, marginBottom: 10 }}>{exportError}</div>}
      <div style={{ overflowX: "auto", borderRadius: 12 }}>
        <div dangerouslySetInnerHTML={{ __html: html }} />
      </div>
      <div style={{ background: T.surface, border: `1px solid ${T.line}`, borderRadius: 12, padding: 12, marginTop: 12 }}>
        <label><span style={labelStyle}>Conclusiones del entrenador (salen en el PDF · se guardan solas)</span>
          <textarea value={notes} onChange={(e) => onNotes(e.target.value)} onBlur={flushNotes} rows={4} maxLength={2000} placeholder="Balance de la fase, qué ha funcionado, objetivos para la siguiente…" style={{ ...selectStyle, resize: "vertical", fontFamily: "inherit", lineHeight: 1.5 }} />
        </label>
      </div>
    </div>
  );
}

function periodFromValue(v) {
  if (v === "all") return { mode: "all" };
  if (v.startsWith("last")) return { mode: "last", count: Number(v.slice(4)) };
  return { mode: "match", date: v.slice(2) };
}
function periodLabelOf(v, matches) {
  if (v === "all") return "Toda la temporada";
  if (v.startsWith("last")) return `Últimos ${v.slice(4)} partidos`;
  const m = matches.find((mm) => mm.date === v.slice(2));
  return m ? `${new Date(m.date).toLocaleDateString("es-ES", { day: "2-digit", month: "2-digit", year: "numeric" })} vs ${m.rivalName || "Rival"}` : "Un partido";
}
const dec1 = (v) => (v === null || v === undefined ? "—" : String(Number(v.toFixed(1))).replace(".", ","));
const signedN = (v) => (v > 0 ? `+${v}` : String(v));

const PLAYER_COLS = [
  { key: "pj", label: "PJ", title: "Partidos con minutos", get: (p) => p.total.matchesPlayed },
  { key: "min", label: "Min", title: "Minutos jugados", get: (p) => p.total.minutes, fmt: (v) => String(Math.round(v)) },
  { key: "g", label: "G", title: "Goles", get: (p) => p.total.goals },
  { key: "a", label: "A", title: "Asistencias", get: (p) => p.total.assists },
  { key: "fin", label: "Fin", title: "Finalizaciones: goles + tiros a puerta, fuera y al palo", get: (p) => p.total.finishes },
  { key: "ef", label: "Ef %", title: "Goles / finalizaciones", get: (p) => (p.total.efficiency === null ? null : p.total.efficiency * 100), fmt: (v) => `${Math.round(v)}` },
  { key: "rec", label: "Rec", title: "Recuperaciones", get: (p) => p.total.recoveries },
  { key: "per", label: "Pér", title: "Pérdidas", get: (p) => p.total.turnovers },
  { key: "fc", label: "FC", title: "Faltas cometidas", get: (p) => p.total.fouls },
  { key: "ta", label: "TA", title: "Tarjetas amarillas", get: (p) => p.total.yellow },
  { key: "tr", label: "TR", title: "Tarjetas rojas", get: (p) => p.total.red },
  { key: "bal", label: "+/-", title: "Goles a favor menos en contra con el jugador en pista (solo partidos con minutos)", get: (p) => (p.total.matchesPlayed ? p.total.balance : null), fmt: signedN, color: true },
];

// Etiquetas que usa el CSV de eventos de un partido (viven aquí, no se duplican).
const CSV_LABELS = {
  phase: Object.fromEntries(GOAL_PHASES.map((p) => [p.key, p.label])),
  discipline: DISCIPLINE_LABEL, zoned: ZONED_LABEL, zone: PITCH_ZONE_LABEL,
};

function downloadTextFile(content, fileName, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = fileName;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function SeasonPlayersView({ matches, teamId, teamName }) {
  const [periodValue, setPeriodValue] = useState("all");
  const [selected, setSelected] = useState(null);
  const [sort, setSort] = useState({ key: "number", dir: 1 });
  const [zoneAction, setZoneAction] = useState("finish");
  const [notes, setNotes] = useState("");
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState("");
  const notesRef = useRef({ key: null, text: "", dirty: false });
  const timerRef = useRef(null);

  const period = useMemo(() => periodFromValue(periodValue), [periodValue]);
  const periodLabel = periodLabelOf(periodValue, matches);
  const table = useMemo(() => seasonTable(matches, period), [matches, period]);
  const report = useMemo(() => (selected ? playerReport(matches, selected, period) : null), [matches, selected, period]);
  const sortedMatches = useMemo(() => [...matches].sort((a, b) => new Date(b.date) - new Date(a.date)), [matches]);

  // Conclusiones del entrenador: se guardan por equipo y jugador, y viajan en la copia de seguridad.
  const noteKey = selected && teamId ? `playernote:${teamId}:${selected}` : null;
  const flushNotes = () => {
    const n = notesRef.current;
    if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
    if (!n.dirty || !n.key) return;
    n.dirty = false;
    if (n.text.trim()) storage.set(n.key, n.text); else storage.del(n.key);
  };
  useEffect(() => {
    flushNotes();
    notesRef.current = { key: noteKey, text: "", dirty: false };
    setNotes("");
    if (!noteKey) return undefined;
    let alive = true;
    storage.get(noteKey).then((r) => {
      if (alive && r && typeof r.value === "string") { notesRef.current.text = r.value; setNotes(r.value); }
    });
    return () => { alive = false; flushNotes(); };
  }, [noteKey]);
  const onNotes = (text) => {
    setNotes(text);
    notesRef.current = { key: noteKey, text, dirty: true };
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(flushNotes, 800);
  };

  const zoneEvents = useMemo(() => {
    if (!selected) return [];
    return collectZoneEvents(selectMatches(matches, period)).events.filter((e) => e.playerKey === selected);
  }, [matches, period, selected]);

  const html = useMemo(() => (report ? buildPlayerReportHtml({ report, teamName, periodLabel, zoneEvents, zoneAction, notes }) : ""), [report, teamName, periodLabel, zoneEvents, zoneAction, notes]);

  const stamp = new Date().toISOString().slice(0, 10);
  const exportPdf = async () => {
    if (exporting || !report) return;
    setExporting(true); setExportError("");
    try { await exportReportToPdf(html, `${sanitizeFileName(teamName) || "equipo"}_ficha_${sanitizeFileName(report.name) || "jugador"}_${stamp}.pdf`); }
    catch (e) { setExportError("No se pudo generar el PDF. Prueba otra vez."); }
    setExporting(false);
  };

  if (!matches.length) {
    return <div style={{ padding: 20, textAlign: "center", color: T.dim, fontSize: 13, border: `1px dashed ${T.line}`, borderRadius: 12 }}>Todavía no hay partidos guardados para calcular las fichas de jugador.</div>;
  }

  const labelStyle = { fontSize: 10, fontWeight: 700, color: T.dim, textTransform: "uppercase", letterSpacing: 0.4, display: "block", marginBottom: 4 };
  const selectStyle = { background: T.surface2, border: `1px solid ${T.line}`, borderRadius: 8, color: T.text, padding: "8px 10px", width: "100%" };
  const periodSelect = (
    <label style={{ flex: "1 1 200px" }}><span style={labelStyle}>Periodo</span>
      <select value={periodValue} onChange={(e) => setPeriodValue(e.target.value)} style={selectStyle}>
        <option value="all">Toda la temporada ({matches.length})</option>
        {matches.length > 3 && <option value="last3">Últimos 3 partidos</option>}
        {matches.length > 5 && <option value="last5">Últimos 5 partidos</option>}
        {sortedMatches.map((m) => <option key={m.date} value={`m:${m.date}`}>{new Date(m.date).toLocaleDateString("es-ES", { day: "2-digit", month: "2-digit" })} vs {m.rivalName || "Rival"}</option>)}
      </select>
    </label>
  );

  /* ---------- ficha individual ---------- */
  if (selected) {
    return (
      <div className="fadein">
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "flex-end", marginBottom: 12 }}>
          <button onClick={() => setSelected(null)} style={{ ...ghostBtn, padding: "9px 12px" }}><ArrowRight size={14} style={{ transform: "rotate(180deg)" }} /> Plantilla</button>
          {periodSelect}
          <label style={{ flex: "1 1 200px" }}><span style={labelStyle}>Mapa de zonas</span>
            <select value={zoneAction} onChange={(e) => setZoneAction(e.target.value)} style={selectStyle}>
              {ZONE_ACTIONS.map((a) => <option key={a.key} value={a.key}>{a.label}</option>)}
            </select>
          </label>
        </div>

        {!report ? (
          <div style={{ padding: 20, textAlign: "center", color: T.dim, fontSize: 13, border: `1px dashed ${T.line}`, borderRadius: 12 }}>
            Este jugador no fue convocado en el periodo elegido. Cambia el periodo o vuelve a la plantilla.
          </div>
        ) : (
          <>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 12 }}>
              <button onClick={exportPdf} disabled={exporting} style={{ ...ghostBtn, borderColor: T.red, color: T.red, fontWeight: 700, opacity: exporting ? 0.6 : 1 }}><Download size={14} /> {exporting ? "Generando…" : "Descargar PDF"}</button>
              <button onClick={() => downloadTextFile(seriesToCsv(report), `${sanitizeFileName(teamName) || "equipo"}_${sanitizeFileName(report.name) || "jugador"}_partidos_${stamp}.csv`, "text/csv;charset=utf-8")} style={ghostBtn}><FileSpreadsheet size={14} /> CSV partido a partido</button>
            </div>
            {exportError && <div style={{ color: T.negative, fontSize: 12, marginBottom: 10 }}>{exportError}</div>}

            <div style={{ overflowX: "auto", borderRadius: 12 }}>
              <div style={{ minWidth: 0 }} dangerouslySetInnerHTML={{ __html: html }} />
            </div>

            <div style={{ background: T.surface, border: `1px solid ${T.line}`, borderRadius: 12, padding: 12, marginTop: 12 }}>
              <label><span style={labelStyle}>Conclusiones del entrenador (salen en el PDF · se guardan solas)</span>
                <textarea value={notes} onChange={(e) => onNotes(e.target.value)} onBlur={flushNotes} rows={4} maxLength={2000} placeholder="Qué mantener, qué mejorar, objetivo para las próximas semanas…" style={{ ...selectStyle, resize: "vertical", fontFamily: "inherit", lineHeight: 1.5 }} />
              </label>
            </div>
          </>
        )}
      </div>
    );
  }

  /* ---------- tabla de plantilla ---------- */
  const colBy = PLAYER_COLS.find((c) => c.key === sort.key);
  const rows = [...table].sort((a, b) => {
    if (!colBy) return ((Number(a.number) || 999) - (Number(b.number) || 999)) * sort.dir;
    const va = colBy.get(a), vb = colBy.get(b);
    if (va === null && vb === null) return 0;
    if (va === null) return 1;
    if (vb === null) return -1;
    return (vb - va) * sort.dir;
  });
  const dupNames = (() => {
    const seen = new Map();
    table.forEach((p) => { const k = `${p.name}#${p.number}`; seen.set(k, (seen.get(k) || 0) + 1); });
    return [...seen.values()].some((c) => c > 1);
  })();
  const thS = { padding: "6px 6px", textAlign: "right", cursor: "pointer", whiteSpace: "nowrap", userSelect: "none" };
  const tdS = { padding: "6px 6px", textAlign: "right", whiteSpace: "nowrap" };

  return (
    <div className="fadein">
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: 12 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, fontWeight: 600, letterSpacing: 0.5, color: T.text, textTransform: "uppercase" }}>
          <Users size={14} /> Jugadores · {periodLabel}
        </div>
        <button onClick={() => downloadTextFile(tableToCsv(table), `${sanitizeFileName(teamName) || "equipo"}_jugadores_${stamp}.csv`, "text/csv;charset=utf-8")} disabled={!table.length} style={{ ...ghostBtn, borderColor: T.red, color: T.red, opacity: table.length ? 1 : 0.5 }}><FileSpreadsheet size={14} /> Exportar CSV</button>
      </div>
      <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginBottom: 12 }}>{periodSelect}</div>

      {dupNames && (
        <div style={{ background: "rgba(227,178,60,0.12)", border: `1px solid ${T.amber}`, borderRadius: 10, padding: "8px 12px", fontSize: 12, lineHeight: 1.5, marginBottom: 12 }}>
          Algún jugador sale dos veces: los partidos más antiguos no guardaron su identificador y no se pueden unir con seguridad a los nuevos. Las cifras de cada fila son correctas; solo están repartidas.
        </div>
      )}

      {!table.length ? (
        <div style={{ padding: 20, textAlign: "center", color: T.dim, fontSize: 13, border: `1px dashed ${T.line}`, borderRadius: 12 }}>Nadie fue convocado en este periodo.</div>
      ) : (
        <div style={{ overflowX: "auto", background: T.surface, border: `1px solid ${T.line}`, borderRadius: 12 }}>
          <table style={{ width: "100%", fontSize: 12, borderCollapse: "collapse", minWidth: 560 }}>
            <thead>
              <tr style={{ color: T.dim }}>
                <th onClick={() => setSort({ key: "number", dir: 1 })} style={{ ...thS, textAlign: "left", position: "sticky", left: 0, background: T.surface, zIndex: 1 }}>Jugador</th>
                {PLAYER_COLS.map((c) => (
                  <th key={c.key} title={c.title} onClick={() => setSort(sort.key === c.key ? { key: c.key, dir: -sort.dir } : { key: c.key, dir: 1 })} style={{ ...thS, color: sort.key === c.key ? T.red : T.dim }}>
                    {c.label}{sort.key === c.key ? (sort.dir === 1 ? " ↓" : " ↑") : ""}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((p) => (
                <tr key={p.key} onClick={() => setSelected(p.key)} style={{ borderTop: `1px solid ${T.line}`, cursor: "pointer" }}>
                  <td style={{ ...tdS, textAlign: "left", position: "sticky", left: 0, background: T.surface, zIndex: 1 }}>
                    <span style={{ color: T.red, fontWeight: 700 }}>{p.number}</span> {p.name}{p.isGK ? " 🧤" : ""}
                  </td>
                  {PLAYER_COLS.map((c) => {
                    const v = c.get(p);
                    const shown = v === null ? "—" : (c.fmt ? c.fmt(v) : v);
                    const color = c.color && v !== null ? (v > 0 ? "#1FA971" : v < 0 ? "#D93B4A" : T.dim) : T.text;
                    return <td key={c.key} style={{ ...tdS, color, fontWeight: c.color ? 700 : 400 }}>{shown}</td>;
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div style={{ fontSize: 11, color: T.dim, lineHeight: 1.5, marginTop: 10 }}>
        Toca un jugador para ver su ficha y descargar el PDF. Toca una cabecera para ordenar. Solo salen los convocados en el periodo.
        El <strong style={{ color: T.text }}>+/-</strong> es contexto (depende de con quién comparte pista), no mérito individual, y solo cuenta partidos con minutos.
      </div>
    </div>
  );
}

/* Mapa de zonas de la temporada. Lo unico espacial que registra la app es la
   ZONA (rejilla 3x3 que se toca al anotar la accion), asi que esto es la
   distribucion de acciones por zona -- no posiciones exactas ni ocupacion de la
   pista. Mismo orden que el selector de zona: vuestra porteria abajo, la rival
   arriba. La logica (filtros, conteos, CSV) vive en zonas.js y esta probada. */
const ZONE_ACTION_RGB = {
  finish: "230,57,70", goal: "230,57,70", shotsOn: "230,57,70", shotsOff: "154,154,154", shotsPost: "227,178,60",
  recoveries: "47,191,135", turnovers: "227,178,60", fouls: "224,138,60", foulsReceived: "59,130,196",
};
const ZONE_LOW_DATA = 15;

function SeasonZonesView({ matches, teamName }) {
  const [action, setAction] = useState("finish");
  const [playerKey, setPlayerKey] = useState("all");
  const [half, setHalf] = useState("all");
  const [matchDate, setMatchDate] = useState("all");
  const [resolutionPref, setResolutionPref] = useState(null); // "fine" (18) | "coarse" (9) | null = la mejor disponible

  const { events: allEvents, withoutZone } = useMemo(() => collectZoneEvents(matches), [matches]);
  const players = useMemo(() => playersOf(allEvents), [allEvents]);
  const filtered = useMemo(() => filterEvents(allEvents, { action, playerKey, half, matchDate }), [allEvents, action, playerKey, half, matchDate]);

  // Sin elegir nada, 18 zonas si ya hay algo registrado en 18; si todo es de
  // antes (3x3), 9, que es lo unico que se puede mostrar sin inventar.
  const hasFine = useMemo(() => allEvents.some((e) => isFineKey(e.zone)), [allEvents]);
  const resolution = resolutionPref || (hasFine ? "fine" : "coarse");
  const fine = resolution === "fine";
  const zones = fine ? PITCH_ZONES_FINE : PITCH_ZONES;
  const ROWS = fine ? 6 : 3;
  const { counts, share, total, max, excluded } = useMemo(() => countByZone(filtered, resolution), [filtered, resolution]);

  const actionDef = ZONE_ACTIONS.find((a) => a.key === action) || ZONE_ACTIONS[0];
  const rgb = ZONE_ACTION_RGB[action] || ZONE_ACTION_RGB.finish;
  const sortedMatches = [...matches].sort((a, b) => new Date(b.date) - new Date(a.date));

  // Por franjas (de ataque a defensa) y por carriles: la lectura tactica rapida.
  const rowNames = fine ? FINE_ROW_NAMES : ["Defensa", "Medio", "Ataque"];
  const lineTotals = rowNames
    .map((name, row) => ({ label: name, n: zones.filter((z) => z.row === row).reduce((s, z) => s + counts[z.key], 0) }))
    .reverse(); // de la zona rival (arriba) a la propia
  const laneTotals = ["Izquierda", "Centro", "Derecha"].map((label, col) => ({ label, n: zones.filter((z) => z.col === col).reduce((s, z) => s + counts[z.key], 0) }));

  const exportCsv = () => {
    const csv = eventsToCsv(filtered, {
      zoneLabel: (k) => PITCH_ZONE_LABEL[k] || k,
      actionLabel: (k) => (k === "goal" ? "Gol" : ZONED_LABEL[k] || DISCIPLINE_LABEL[k] || k),
    });
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${sanitizeFileName(teamName) || "equipo"}_zonas_${action}_${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  };

  if (!matches.length) {
    return <div style={{ padding: 20, textAlign: "center", color: T.dim, fontSize: 13, border: `1px dashed ${T.line}`, borderRadius: 12 }}>Todavía no hay partidos guardados para calcular el mapa de zonas.</div>;
  }

  const W = 300, H = 420, pad = 20;
  const courtW = W - pad * 2, courtH = H - pad * 2;
  const colW = courtW / 3, rowH = courtH / ROWS;
  const selectStyle = { background: T.surface2, border: `1px solid ${T.line}`, borderRadius: 8, color: T.text, padding: "8px 10px", width: "100%" };
  const labelStyle = { fontSize: 10, fontWeight: 700, color: T.dim, textTransform: "uppercase", letterSpacing: 0.4, display: "block", marginBottom: 4 };

  return (
    <div className="fadein">
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: 12 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, fontWeight: 600, letterSpacing: 0.5, color: T.text, textTransform: "uppercase" }}>
          <MapPin size={14} /> Mapa de zonas de la temporada
        </div>
        <button onClick={exportCsv} disabled={!filtered.length} title="Exporta todos los registros del filtro, con su zona y la resolución con la que se anotaron" style={{ ...ghostBtn, borderColor: filtered.length ? T.red : T.line, color: filtered.length ? T.red : T.dim, opacity: filtered.length ? 1 : 0.5, cursor: filtered.length ? "pointer" : "default" }}>
          <FileSpreadsheet size={14} /> Exportar CSV
        </button>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 10, marginBottom: 12 }}>
        <label><span style={labelStyle}>Acción</span>
          <select value={action} onChange={(e) => setAction(e.target.value)} style={selectStyle}>
            {ZONE_ACTIONS.map((a) => <option key={a.key} value={a.key}>{a.label}</option>)}
          </select>
        </label>
        <label><span style={labelStyle}>Jugador</span>
          <select value={playerKey} onChange={(e) => setPlayerKey(e.target.value)} style={selectStyle}>
            <option value="all">Todo el equipo</option>
            {players.map((p) => <option key={p.key} value={p.key}>#{p.number} {p.name}</option>)}
          </select>
        </label>
        <label><span style={labelStyle}>Parte</span>
          <select value={half} onChange={(e) => setHalf(e.target.value)} style={selectStyle}>
            <option value="all">Todo el partido</option>
            <option value="1">1ª parte</option>
            <option value="2">2ª parte</option>
            <option value="ot">Prórroga</option>
          </select>
        </label>
        <label><span style={labelStyle}>Partido</span>
          <select value={matchDate} onChange={(e) => setMatchDate(e.target.value)} style={selectStyle}>
            <option value="all">Toda la temporada ({matches.length})</option>
            {sortedMatches.map((m) => <option key={m.date} value={m.date}>{new Date(m.date).toLocaleDateString("es-ES", { day: "2-digit", month: "2-digit" })} vs {m.rivalName || "Rival"}</option>)}
          </select>
        </label>
      </div>

      <div style={{ fontSize: 11, color: T.dim, lineHeight: 1.5, marginBottom: 12 }}>
        Cada zona cuenta cuántas veces se anotó <strong style={{ color: T.text }}>{actionDef.label.toLowerCase()}</strong> en ella. La zona se marca a mano al anotar la acción:
        es una <strong style={{ color: T.text }}>distribución por zonas</strong>, no la posición exacta ni la ocupación de la pista.
      </div>

      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 12 }}>
        <span style={{ fontSize: 10, fontWeight: 700, color: T.dim, textTransform: "uppercase", letterSpacing: 0.4 }}>Resolución</span>
        <SubTabBtn active={fine} onClick={() => setResolutionPref("fine")} label="18 zonas" />
        <SubTabBtn active={!fine} onClick={() => setResolutionPref("coarse")} label="9 zonas" />
      </div>

      {fine && excluded > 0 && (
        <div style={{ background: "rgba(59,130,196,0.12)", border: "1px solid #3B82C4", borderRadius: 10, padding: "8px 12px", fontSize: 12, lineHeight: 1.5, marginBottom: 12 }}>
          {excluded} registro{excluded === 1 ? "" : "s"} de antes del cambio a 18 zonas (se anotaba en 9) no se puede{excluded === 1 ? "" : "n"} repartir en las 18 y no sale{excluded === 1 ? "" : "n"} aquí.
          Con <strong>9 zonas</strong> se ve todo junto.
        </div>
      )}
      {!fine && hasFine && (
        <div style={{ fontSize: 11, color: T.dim, lineHeight: 1.5, marginBottom: 12 }}>
          En 9 zonas, lo registrado en 18 se junta en la zona de 9 que lo contiene (filas 1-2 → defensa, 3-4 → medio, 5-6 → ataque).
        </div>
      )}

      {total > 0 && total < ZONE_LOW_DATA && (
        <div style={{ background: "rgba(227,178,60,0.12)", border: `1px solid ${T.amber}`, borderRadius: 10, padding: "8px 12px", fontSize: 12, marginBottom: 12 }}>
          Solo hay {total} registro{total === 1 ? "" : "s"} con este filtro: tómalo como orientación, no como tendencia.
        </div>
      )}

      <div style={{ display: "flex", gap: 16, flexWrap: "wrap", alignItems: "flex-start" }}>
        <div style={{ flex: "1 1 300px", maxWidth: 380, margin: "0 auto" }}>
          <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Mapa de zonas: ${total} registros de ${actionDef.label.toLowerCase()}`} style={{ width: "100%", height: "auto", display: "block", background: T.surface, borderRadius: 12, border: `1px solid ${T.line}` }}>
            <rect x={pad} y={pad} width={courtW} height={courtH} fill="none" stroke={T.line} strokeWidth="2" rx="4" />
            <line x1={pad} y1={H / 2} x2={W - pad} y2={H / 2} stroke={T.line} strokeWidth="2" />
            <circle cx={W / 2} cy={H / 2} r="26" fill="none" stroke={T.line} strokeWidth="2" />
            <path d={`M ${pad + 50} ${H - pad} A 40 40 0 0 1 ${W - pad - 50} ${H - pad}`} fill="none" stroke={T.line} strokeWidth="2" />
            <path d={`M ${pad + 50} ${pad} A 40 40 0 0 0 ${W - pad - 50} ${pad}`} fill="none" stroke={T.line} strokeWidth="2" />
            <rect x={W / 2 - 16} y={H - pad - 3} width="32" height="6" fill={T.dim} />
            <rect x={W / 2 - 16} y={pad - 3} width="32" height="6" fill={T.dim} />
            {zones.map((z) => {
              const n = counts[z.key];
              const x = pad + z.col * colW, y = pad + (ROWS - 1 - z.row) * rowH;
              const alpha = n > 0 && max > 0 ? 0.14 + 0.76 * (n / max) : 0.04;
              const inset = fine ? 2 : 3;
              return (
                <g key={z.key}>
                  <title>{`${PITCH_ZONE_LABEL[z.key]}: ${n} (${Math.round(share[z.key] * 100)} %)`}</title>
                  <rect x={x + inset} y={y + inset} width={colW - inset * 2} height={rowH - inset * 2} rx={fine ? 8 : 10} fill={`rgba(${rgb},${alpha})`} stroke={`rgba(${rgb},${n > 0 ? 0.9 : 0.25})`} strokeWidth="1.5" />
                  <text x={x + colW / 2} y={y + rowH / 2 - (fine ? 5 : 2)} textAnchor="middle" dominantBaseline="middle" fill={n > 0 ? "#fff" : T.dim} fontSize={fine ? 20 : 26} fontWeight="800" style={{ fontFamily: "Oswald, sans-serif" }}>{n}</text>
                  <text x={x + colW / 2} y={y + rowH / 2 + (fine ? 14 : 22)} textAnchor="middle" fill={n > 0 ? "rgba(255,255,255,0.85)" : T.dim} fontSize={fine ? 10 : 11} fontWeight="600">{total ? `${Math.round(share[z.key] * 100)} %` : "—"}</text>
                </g>
              );
            })}
            <text x={W / 2} y={12} textAnchor="middle" fill={T.dim} fontSize="9" fontWeight="700" letterSpacing="1">PORTERÍA RIVAL</text>
            <text x={W / 2} y={H - 4} textAnchor="middle" fill={T.dim} fontSize="9" fontWeight="700" letterSpacing="1">VUESTRA PORTERÍA</text>
          </svg>

          <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 10, fontSize: 11, color: T.dim }}>
            <span>0</span>
            <div style={{ flex: 1, height: 8, borderRadius: 4, background: `linear-gradient(90deg, rgba(${rgb},0.08), rgba(${rgb},0.9))` }} />
            <span>{max}</span>
            <span style={{ marginLeft: 6 }}>n = <strong style={{ color: T.text }}>{total}</strong></span>
          </div>
        </div>

        <div style={{ flex: "1 1 220px", minWidth: 0 }}>
          {[{ title: fine ? "Por franja (de la portería rival a la vuestra)" : "Por línea (de ataque a defensa)", rows: lineTotals }, { title: "Por carril", rows: laneTotals }].map((blk) => (
            <div key={blk.title} style={{ background: T.surface, border: `1px solid ${T.line}`, borderRadius: 12, padding: 12, marginBottom: 12 }}>
              <div style={{ fontSize: 10, fontWeight: 800, color: T.dim, textTransform: "uppercase", letterSpacing: 0.4, marginBottom: 8 }}>{blk.title}</div>
              {blk.rows.map((r) => {
                const pct = total ? Math.round((r.n / total) * 100) : 0;
                return (
                  <div key={r.label} style={{ marginBottom: 8 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, marginBottom: 3 }}>
                      <span>{r.label}</span><span><strong>{r.n}</strong> <span style={{ color: T.dim }}>· {pct} %</span></span>
                    </div>
                    <div style={{ height: 6, borderRadius: 3, background: T.surface3, overflow: "hidden" }}>
                      <div style={{ width: `${pct}%`, height: "100%", background: `rgb(${rgb})` }} />
                    </div>
                  </div>
                );
              })}
            </div>
          ))}

          {!total && (
            <div style={{ fontSize: 12, color: T.dim, lineHeight: 1.5, border: `1px dashed ${T.line}`, borderRadius: 12, padding: 12, marginBottom: 12 }}>
              No hay registros con zona para este filtro. Las acciones se mapean cuando, al anotarlas en el partido, se toca la zona del campo.
            </div>
          )}

          {withoutZone > 0 && (
            <div style={{ fontSize: 11, color: T.dim, lineHeight: 1.5 }}>
              {withoutZone} acción{withoutZone === 1 ? "" : "es"} de la temporada {withoutZone === 1 ? "se anotó" : "se anotaron"} sin zona (por ejemplo, de partidos antiguos) y no {withoutZone === 1 ? "sale" : "salen"} en el mapa.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/* Ficha de un partido ya guardado. Igual que el resumen en directo, deja ver
   cada parte por separado o el total, sin apilar tres tablas en pantalla. */
function SavedMatchCard({ match: m, teamName, teamCrest, rosterPlayers, isOpen, onToggle, onDelete, onCreateReport, onEditGoal }) {
  const halves = halvesOf(m);
  const [tab, setTab] = useState("total");
  const scoreOf = (h) => { const s = halfScore(m, h); return `${s.favor}-${s.contra}`; };

  const shown = tab === "total" ? m.players : (halves.find((h) => String(h.half) === String(tab)) || { players: [] }).players;
  const goalsShown = tab === "total" ? (m.goalEvents || []) : (m.goalEvents || []).filter((ev) => String(ev.half) === String(tab));
  const td = { padding: "4px 6px" };

  return (
    <div style={{ background: T.surface, border: `1px solid ${T.line}`, borderRadius: 14, overflow: "hidden" }}>
      <div onClick={onToggle} style={{ padding: 14, display: "flex", justifyContent: "space-between", alignItems: "center", cursor: "pointer", gap: 10 }}>
        <div>
          <div style={{ fontSize: 11, color: T.dim }}>{new Date(m.date).toLocaleDateString("es-ES", { day: "2-digit", month: "long", year: "numeric" })}</div>
          <div className="oswald" style={{ fontSize: 16, fontWeight: 600 }}>{teamName || ""} {m.teamGoals} — {m.rivalScore} {m.rivalName}</div>
          {halves.length > 0 && (
            <div style={{ fontSize: 10, color: T.dim, marginTop: 2 }}>{halves.map((h) => `${halfShortLabel(h.half)} ${scoreOf(h.half)}`).join(" · ")}</div>
          )}
          {Array.isArray(m.timeouts) && m.timeouts.length > 0 && (
            <div style={{ fontSize: 10, color: T.dim, marginTop: 2 }}>
              ⏱ T.M.: {[["for", teamName || "Nosotros"], ["against", "Rival"]]
                .map(([team, label]) => `${label} ${m.timeouts.filter((t) => t.team === team).map((t) => halfShortLabel(t.half)).join(", ") || "—"}`).join(" · ")}
            </div>
          )}
        </div>
      </div>

      {isOpen && (
        <div style={{ borderTop: `1px solid ${T.line}`, padding: 12 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: 10 }}>
            <div style={{ fontSize: 11, color: T.dim }}>
              {m.startTime ? `Inicio: ${m.startTime}` : ""}{m.venue ? `${m.startTime ? " · " : ""}${m.venue}` : ""}
            </div>
            <div style={{ display: "flex", gap: 6 }}>
              <button onClick={() => exportSingleMatchToExcel(m, teamName)} style={{ ...ghostBtn, fontSize: 11, padding: "5px 10px" }}><FileSpreadsheet size={12} /> Excel</button>
              <button onClick={() => downloadTextFile(matchEventsCsv(m, CSV_LABELS), `${sanitizeFileName(teamName) || "equipo"}_${dateLabelOf(m.date)}_vs_${sanitizeFileName(m.rivalName) || "rival"}_eventos.csv`, "text/csv;charset=utf-8")} title="Cada gol, falta, acción, cambio y tiempo muerto en orden, con el segundo de partido (para cortes de vídeo)" style={{ ...ghostBtn, fontSize: 11, padding: "5px 10px" }}><FileSpreadsheet size={12} /> CSV eventos</button>
              {/* El informe (fotos, cronología, tiros, parejas en pista...) se
                  genera solo al pulsar aquí — no al finalizar el partido, para
                  no interrumpir justo entonces. Antes pide los datos de
                  cabecera (ciudad, pabellón, competición...). */}
              <button onClick={() => onCreateReport(m)} style={{ ...ghostBtn, fontSize: 11, padding: "5px 10px", borderColor: T.red, color: T.red, fontWeight: 700 }}><ClipboardList size={12} /> Crear informe</button>
              <button onClick={(e) => { e.stopPropagation(); onDelete(); }} style={{ ...ghostBtn, fontSize: 11, padding: "5px 10px", borderColor: T.negative, color: T.negative }}><Trash2 size={12} /> Borrar</button>
            </div>
          </div>

          {/* Los partidos guardados antes de que existiera el desglose solo
              tienen el total, y entonces no hay nada que elegir. */}
          {halves.length > 0 && (
            <div style={{ display: "flex", gap: 6, marginBottom: 10, flexWrap: "wrap" }}>
              {halves.map((h) => (
                <SubTabBtn key={h.half} active={String(tab) === String(h.half)} onClick={() => setTab(String(h.half))} label={`${halfLabel(h.half)} · ${scoreOf(h.half)}`} />
              ))}
              <SubTabBtn active={tab === "total"} onClick={() => setTab("total")} label={`Total · ${m.teamGoals}-${m.rivalScore}`} />
            </div>
          )}

          <div style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", fontSize: 12, borderCollapse: "collapse" }}>
              <thead>
                <tr style={{ color: T.dim, textAlign: "left" }}>
                  <th style={td}>#</th><th style={td}>Jugador</th><th style={td}>Min</th>
                  <th style={td}>G</th><th style={td}>A</th>
                  <th style={td}>TP</th><th style={td}>TF</th><th style={td}>TPa</th>
                  <th style={td}>FC</th><th style={td}>FR</th>
                  <th style={td}>TA</th><th style={td}>TR</th><th style={td}>Par</th>
                  <th style={td}>Rec</th><th style={td}>Pér</th>
                </tr>
              </thead>
              <tbody>
                {shown.filter(hasActivity).map((p, i) => (
                  <tr key={i} style={{ borderTop: `1px solid ${T.line}` }}>
                    <td style={{ ...td, color: T.red, fontWeight: 600 }}>{p.number}</td>
                    <td style={td}>{p.name}</td>
                    <td style={td}>{fmtMin(p.seconds)}</td>
                    <td style={td}>{p.goals}</td><td style={td}>{p.assists}</td>
                    <td style={td}>{p.shotsOn || 0}</td><td style={td}>{p.shotsOff || 0}</td><td style={td}>{p.shotsPost || 0}</td>
                    <td style={td}>{p.fouls}</td><td style={td}>{p.foulsReceived || 0}</td><td style={td}>{p.yellow}</td>
                    <td style={td}>{p.red}</td><td style={td}>{p.saves}</td>
                    <td style={td}>{p.recoveries}</td><td style={td}>{p.turnovers}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {goalsShown.length > 0 && (
            <div style={{ marginTop: 14 }}>
              <div style={{ fontSize: 11, fontWeight: 600, color: T.dim, textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 6 }}>Goles</div>
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {goalsShown.map((ev) => (
                  <div key={ev.id} style={{ background: T.surface2, border: `1px solid ${T.line}`, borderRadius: 8, padding: "6px 10px", fontSize: 11 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
                      <div>
                        <span style={{ fontWeight: 700, color: ev.type === "for" ? T.red : T.negative }}>
                          {ev.type === "for" ? `⚽ ${ev.authorName || "Autogol del rival"}` : "⚽ Rival"}
                        </span>
                        {" · "}{ev.phase} · {halfLabel(ev.half)} · {fmtClock(ev.remaining !== undefined ? ev.remaining : ev.seconds)}
                        {ev.assistName ? ` · 🅰 ${ev.assistName}` : ""}
                      </div>
                      <button onClick={() => onEditGoal(ev)} title="Editar este gol" style={{ ...iconBtnSm, width: 20, height: 20, flexShrink: 0 }}>
                        <Settings size={11} />
                      </button>
                    </div>
                    <div style={{ color: T.dim, marginTop: 2 }}>En pista: {(ev.onCourt || []).map((p) => `#${p.number} ${p.name}`).join(", ")}</div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Igual que las rotaciones: faltas y tarjetas se muestran siempre
              enteras, sin depender de la pestaña 1ª/2ª/Total de arriba. */}
          <DisciplineSection events={m.disciplineEvents || []} />
          <ZonedEventsSection events={m.zonedEvents || []} />

          {/* Las rotaciones ya agrupan por parte, así que se muestran siempre
              enteras, sin depender de la pestaña 1ª/2ª/Total de arriba. */}
          <RotationsSection rotations={m.rotations || []} />
        </div>
      )}
    </div>
  );
}

function SubTabBtn({ active, onClick, label }) {
  return (
    <button onClick={onClick} style={{ padding: "6px 14px", borderRadius: 999, border: `1px solid ${active ? T.red : T.line}`, background: active ? "rgba(230,57,70,0.15)" : "transparent", color: active ? T.red : T.dim, fontSize: 12, fontWeight: 600, cursor: "pointer" }}>
      {label}
    </button>
  );
}

/* shared inline styles */
const bigBtn = { display: "flex", alignItems: "center", gap: 6, border: "none", borderRadius: 10, padding: "10px 16px", fontWeight: 600, fontSize: 13, cursor: "pointer" };
const ghostBtn = { display: "flex", alignItems: "center", gap: 6, background: "transparent", border: `1px solid ${T.line}`, borderRadius: 10, padding: "9px 14px", color: T.text, fontSize: 12, cursor: "pointer" };
const iconBtnSm = { display: "flex", alignItems: "center", justifyContent: "center", width: 24, height: 24, borderRadius: 6, border: "none", background: T.surface3, color: T.text, cursor: "pointer" };
const overlayStyle = { position: "fixed", inset: 0, background: "rgba(0,0,0,0.55)", display: "flex", alignItems: "flex-end", justifyContent: "center", zIndex: 90, padding: 16 };
const modalCard = { background: T.surface, border: `1px solid ${T.line}`, borderRadius: "18px 18px 12px 12px", padding: 18, width: "100%", boxShadow: "0 -8px 32px rgba(0,0,0,0.5)" };
