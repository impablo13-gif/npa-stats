// Papelera de partidos: borrar mueve la clave a "trash:...", restaurar la devuelve.
// shortcut: nunca se vacia sola; si llegara a ocupar demasiado, anadir "Vaciar papelera".
const PREFIX = "trash:";

async function mover(storage, de, a) {
  const r = await storage.get(de);
  if (!r) return false;
  // Si no se pudo escribir la copia, no se borra el original.
  if ((await storage.set(a, r.value)) === false) return false;
  await storage.del(de);
  return true;
}

export const aPapelera = (storage, key) => mover(storage, key, PREFIX + key);
export const restaurar = (storage, trashKey) => mover(storage, trashKey, trashKey.slice(PREFIX.length));

export async function listarPapelera(storage, teamId) {
  const { keys } = await storage.list(`${PREFIX}matches:${teamId}:`);
  const items = [];
  for (const key of keys) {
    try { items.push({ key, match: JSON.parse((await storage.get(key)).value) }); } catch (e) {}
  }
  return items.sort((a, b) => new Date(b.match.date) - new Date(a.match.date));
}
