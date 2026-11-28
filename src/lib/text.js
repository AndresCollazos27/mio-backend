// Comparación tolerante de textos escritos por pacientes (tildes, mayúsculas, orden de los nombres).
export const stripAccents = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '');

/** Palabras que no distinguen a una persona de otra. */
const IGNORED = new Set(['de', 'del', 'la', 'las', 'los', 'y', 'e']);
const words = (s) => stripAccents(s).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !IGNORED.has(w));

/**
 * true si los nombres comparten al menos una palabra. «Laura» y «Laura Martínez», o «Martínez Laura», se parecen;
 * «Laura Martínez» y «Pedro Gómez» no.
 */
export function namesLookAlike(a, b) {
  const known = new Set(words(a));
  return words(b).some((w) => known.has(w));
}

/** Escapa %, _ y \ para usar el texto dentro de un LIKE ... ESCAPE '\'. */
export const likeEscape = (s) => String(s).replace(/[\\%_]/g, (c) => `\\${c}`);
