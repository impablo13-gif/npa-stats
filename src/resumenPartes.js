/* Resumen estadístico por partes: 1ª | 2ª | (prórrogas) | TOTAL.
 * Fuente de verdad: match.halves (stats por jugador de cada parte) y goalEvents.
 * El total es la suma de las partes; se contrasta con match.players (total guardado)
 * y los avisos se devuelven, no se corrigen en silencio. Solo cantidades: los
 * porcentajes se recalculan desde numerador/denominador, nunca se suman. */

const SUM_ROWS = [
  ["goals", "Goles (jugadores)"], ["assists", "Asistencias"],
  ["shotsOn", "Tiros a puerta"], ["shotsOff", "Tiros fuera"], ["shotsPost", "Tiros al palo"],
  ["turnovers", "Pérdidas"], ["recoveries", "Recuperaciones"],
  ["fouls", "Faltas cometidas"], ["foulsReceived", "Faltas recibidas"],
  ["yellow", "Amarillas"], ["red", "Rojas"], ["saves", "Paradas"],
  ["gkOneVsOne", "1x1 ganados (POR)"], ["gkInterceptions", "Salidas/cortes (POR)"],
  ["gkDistOk", "Saques buenos (POR)"], ["gkDistBad", "Saques fallados (POR)"],
];

export const halfName = (h) => (h <= 2 ? `${h}ª parte` : `Prórroga ${h - 2}`);
const sumKey = (players, k) => (players || []).reduce((s, p) => s + ((p && p[k]) || 0), 0);

export function resumenPartes(match = {}) {
  const halvesData = Array.isArray(match.halves) ? match.halves : [];
  const goals = match.goalEvents || [];
  const halves = [...new Set([...halvesData.map((h) => Number(h.half)), ...goals.map((g) => Number(g.half) || 1)])]
    .filter((h) => h > 0).sort((a, b) => a - b);
  const byHalf = (h) => (halvesData.find((x) => Number(x.half) === h) || {}).players;
  const rows = [];
  const add = (key, label, per, total) => rows.push({ key, label, per, total });

  const g = (type, h) => goals.filter((e) => (Number(e.half) || 1) === h && (type === "for" ? e.type === "for" : e.type !== "for")).length;
  const perOf = (fn) => Object.fromEntries(halves.map((h) => [h, fn(h)]));
  const tot = (per) => Object.values(per).reduce((s, v) => s + (v || 0), 0);

  let per = perOf((h) => g("for", h)); add("gf", "Goles a favor", per, tot(per));
  per = perOf((h) => g("against", h)); add("gc", "Goles en contra", per, tot(per));
  if (match.teamFouls && typeof match.teamFouls === "object") {
    per = perOf((h) => Number(match.teamFouls[h]) || 0); add("tf", "Faltas del equipo", per, tot(per));
  }
  const checks = [];
  SUM_ROWS.forEach(([k, label]) => {
    per = perOf((h) => sumKey(byHalf(h), k));
    const total = tot(per);
    const saved = sumKey(match.players, k);
    if (halvesData.length && total !== saved) checks.push(`${label}: partes ${total} ≠ total guardado ${saved}`);
    if (total || saved) add(k, label, per, halvesData.length ? total : saved);
  });

  // Indicadores derivados: se recalculan desde sus numeradores y denominadores
  // de cada columna; un porcentaje nunca se suma ni se promedia entre partes.
  const row = (k) => rows.find((x) => x.key === k);
  const col = (k, h) => { const x = row(k); return x ? (h === "total" ? x.total : x.per[h]) || 0 : 0; };
  const cols = [...halves, "total"];
  const derive = (fn) => ({ per: Object.fromEntries(halves.map((h) => [h, fn(h)])), total: fn("total") });
  const fin = (h) => ["goals", "shotsOn", "shotsOff", "shotsPost"].reduce((s, k) => s + col(k, h), 0);
  if (cols.some((h) => fin(h))) {
    let d = derive(fin);
    rows.push({ key: "fin", label: "Finalizaciones (gol + tiros)", ...d, derived: true });
    d = derive((h) => (fin(h) ? (col("goals", h) / fin(h)) * 100 : null));
    rows.push({ key: "efec", label: "Efectividad (goles/finalizaciones)", ...d, derived: true, pct: true });
  }
  if (row("recoveries") || row("turnovers")) {
    rows.push({ key: "bal", label: "Balance recuperaciones − pérdidas", ...derive((h) => col("recoveries", h) - col("turnovers", h)), derived: true });
  }
  return { halves, hasHalves: halvesData.length > 0, rows, checks };
}

// Diferencia 2ª − 1ª: solo con las dos partes y desglose real. En porcentajes son puntos.
export function diff21(x, hasHalves) {
  if (!hasHalves || x.per[1] === undefined || x.per[2] === undefined) return null;
  if (x.per[1] === null || x.per[2] === null) return null;
  return x.per[2] - x.per[1];
}

// Filas planas para Excel: una por estadística, con las mismas cifras que el informe.
export function resumenPartesRows(match) {
  const r = resumenPartes(match);
  const showDiff = r.hasHalves && r.halves.includes(1) && r.halves.includes(2);
  const val = (x, v) => (v === null || v === undefined ? "" : x.pct ? Math.round(v * 10) / 10 : v);
  return r.rows.map((x) => {
    const out = { "Estadística": x.label };
    r.halves.forEach((h) => { out[halfName(h)] = r.hasHalves ? val(x, x.per[h]) : ""; });
    out.TOTAL = val(x, x.total);
    if (showDiff) { const d = diff21(x, true); out["2ª − 1ª"] = d === null ? "" : Math.round(d * 10) / 10; }
    return out;
  });
}

const esc = (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function resumenPartesHtml(match) {
  const r = resumenPartes(match);
  if (!r.rows.length) return "";
  const th = "padding:6px 8px; font-size:11px; text-align:right; background:#15181c; color:#fff;";
  const td = "padding:5px 8px; font-size:12px; text-align:right; border-bottom:1px solid #e3e5e8;";
  const showDiff = r.hasHalves && r.halves.includes(1) && r.halves.includes(2);
  const head = r.halves.map((h) => `<th style="${th}">${esc(halfName(h))}</th>`).join("");
  const fmt = (x, v) => (v === null || v === undefined ? "—" : x.pct ? `${Math.round(v)}%` : v);
  const fmtDiff = (x) => { const d = diff21(x, r.hasHalves); return d === null ? "—" : `${d > 0 ? "+" : ""}${x.pct ? Math.round(d) + " pp" : d}`; };
  const body = r.rows.map((x) => `<tr data-pdf-block="true">
    <td style="${td} text-align:left;${x.derived ? " font-style:italic;" : ""}">${esc(x.label)}</td>
    ${r.halves.map((h) => `<td style="${td}">${r.hasHalves ? fmt(x, x.per[h]) : "—"}</td>`).join("")}
    <td style="${td} font-weight:800; font-size:14px; background:#f3f4f6;">${fmt(x, x.total)}</td>
    ${showDiff ? `<td style="${td} color:#6b7280;">${fmtDiff(x)}</td>` : ""}</tr>`).join("");
  const warn = r.checks.length ? `<div style="margin-top:6px; font-size:11px; color:#b45309;">⚠ Revisar: ${esc(r.checks.join(" · "))}</div>` : "";
  const note = r.hasHalves ? "" : `<div style="margin-top:6px; font-size:11px; color:#6b7280;">Partido guardado sin desglose por parte: solo se muestra el total.</div>`;
  return `<div data-pdf-block="true" style="display:flex; align-items:center; gap:7px; font-size:13.5px; font-weight:800; color:#C0202E; text-transform:uppercase; letter-spacing:0.5px; margin:26px 0 10px; padding-bottom:7px; border-bottom:2px solid #f0f1f3;"><span style="font-size:15px;">📊</span><span>Resumen estadístico: por partes y total</span></div>
  <table style="width:100%; border-collapse:collapse;"><thead><tr><th style="${th} text-align:left;">Estadística</th>${head}<th style="${th}">TOTAL</th>${showDiff ? `<th style="${th}">2ª − 1ª</th>` : ""}</tr></thead><tbody>${body}</tbody></table>${warn}${note}`;
}
