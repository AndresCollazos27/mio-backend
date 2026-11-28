// Fechas locales en formato 'YYYY-MM-DD' y horas 'HH:MM' (sin zonas horarias: la sede está en Colombia).
// Copia de Frontend-Mio/src/utils/dates.js: el servidor corre con TZ=America/Bogota.

const pad2 = (n) => String(n).padStart(2, '0');
/** '09:30' → '9:30 a. m.' (igual que time12 de Frontend-Mio/src/utils/format.js) */
const time12 = (hhmm) => {
  const [h, m] = String(hhmm).split(':').map(Number);
  const hh = h > 12 ? h - 12 : h === 0 ? 12 : h;
  return `${hh}:${String(m).padStart(2, '0')} ${h < 12 ? 'a. m.' : 'p. m.'}`;
};

export const DAYS = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
export const DAYS_SHORT = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
export const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

/** Date → '2026-11-27' */
export const iso = (d = new Date()) => `${String(d.getFullYear()).padStart(4, '0')}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
/** '2026-11-27' → Date a medianoche local */
export const parse = (s) => {
  const [y, m, d] = String(s).split('-').map(Number);
  const date = new Date(0);
  date.setFullYear(y, m - 1, d);
  date.setHours(0, 0, 0, 0);
  return date;
};
export const today = () => iso(new Date());
export const addDays = (s, n) => {
  const d = parse(s);
  d.setDate(d.getDate() + n);
  return iso(d);
};
export const addMonths = (s, n) => {
  const d = parse(s);
  d.setDate(1);
  d.setMonth(d.getMonth() + n);
  return iso(d);
};
/** Lunes de la semana de la fecha. */
export const weekStart = (s) => {
  const d = parse(s);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return iso(d);
};
export const monthStart = (s) => `${s.slice(0, 8)}01`;
export const weekday = (s) => parse(s).getDay();
export const daysBetween = (a, b) => Math.round((parse(b) - parse(a)) / 86_400_000);

/** 'HH:MM' ↔ minutos desde medianoche */
export const toMin = (t) => {
  const [h, m] = String(t).split(':').map(Number);
  return h * 60 + (m || 0);
};
export const toTime = (min) => `${pad2(Math.floor(min / 60))}:${pad2(min % 60)}`;
export const nowMin = () => {
  const d = new Date();
  return d.getHours() * 60 + d.getMinutes();
};

/** 'Viernes 2 de octubre de 2026' */
export const longDay = (s, withYear = true) => {
  const d = parse(s);
  return `${DAYS[d.getDay()]} ${d.getDate()} de ${MONTHS[d.getMonth()]}${withYear ? ` de ${d.getFullYear()}` : ''}`;
};
/** 'Vie 2 oct' */
export const shortDay = (s) => {
  const d = parse(s);
  return `${DAYS_SHORT[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()].slice(0, 3)}`;
};
export const monthLabel = (s) => {
  const d = parse(s);
  const m = MONTHS[d.getMonth()];
  return `${m.charAt(0).toUpperCase()}${m.slice(1)} ${d.getFullYear()}`;
};
/** '09:30' → '9:30 a. m.' */
export const hour = (t) => time12(t);
/** Rango legible: '9:30 a. m. – 10:00 a. m.' */
export const range = (t, minutes) => `${time12(t)} – ${time12(toTime(toMin(t) + minutes))}`;

/** Semanas (lunes a domingo) que cubren el mes, para dibujar calendarios. */
export function monthGrid(s) {
  const first = monthStart(s);
  let d = weekStart(first);
  const weeks = [];
  const month = first.slice(0, 7);
  do {
    const days = [];
    for (let k = 0; k < 7; k++) {
      days.push({ date: d, inMonth: d.slice(0, 7) === month });
      d = addDays(d, 1);
    }
    weeks.push(days);
  } while (d.slice(0, 7) === month);
  return weeks;
}
