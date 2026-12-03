/* La franja «Último» del partido en directo: qué se acaba de marcar y qué se
 * puede corregir. Funciones puras sobre la pila de «Deshacer». */
const CARDS = new Set(["yellow", "red"]); // con expulsión de por medio: se cancelan y se vuelven a marcar

export function describeRecord(entry, { goalEvents = [], disciplineEvents = [], zonedEvents = [], timeouts = [], players = [], actionLabels = {}, zoneLabels = {} } = {}) {
  if (!entry) return null;
  if (entry.kind === "goal") {
    const ev = goalEvents.find((e) => e.id === entry.id);
    if (!ev) return null;
    if (ev.type !== "for") return { text: `Gol rival · ${ev.phase}`, editable: true };
    if (ev.ownGoal) return { text: "Autogol del rival", editable: false };
    return { text: `Gol · ${ev.authorName || "?"} · ${ev.phase}`, editable: true };
  }
  if (entry.kind === "timeout") {
    const t = timeouts.find((x) => x.id === entry.id);
    return { text: `Tiempo muerto ${t && t.team === "against" ? "rival" : "nuestro"}`, editable: false };
  }
  if (entry.kind === "rivalExp") return { text: "Expulsión del rival", editable: false };
  const player = players.find((p) => p.id === entry.playerId);
  const event = disciplineEvents.find((e) => e.id === entry.discId) || zonedEvents.find((e) => e.id === entry.zoneId);
  const zone = (event && event.zone) || null;
  const text = [actionLabels[entry.key] || entry.key, player ? player.name : "?", zone ? zoneLabels[zone] || zone : ""].filter(Boolean).join(" · ");
  return { text, editable: !CARDS.has(entry.key), zone };
}

/* Pasa una acción ya contada de un jugador a otro, en su parte. */
export function moveStat(statsByHalf, half, from, to, key) {
  if (from === to) return statsByHalf;
  const halfMap = { ...(statsByHalf[half] || {}) };
  const a = halfMap[from] || {};
  const b = halfMap[to] || {};
  halfMap[from] = { ...a, [key]: Math.max(0, (a[key] || 0) - 1) };
  halfMap[to] = { seconds: 0, ...b, [key]: (b[key] || 0) + 1 };
  return { ...statsByHalf, [half]: halfMap };
}
