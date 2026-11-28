// Motor de disponibilidad (DP-05): horarios libres según el servicio (duración, pausa y cupos), la agenda del
// especialista (bloques por día, cierres de día o por horas y festivos) y las citas ya reservadas.
// Port fiel de Frontend-Mio/src/utils/availability.js: si cambias una regla aquí, cámbiala también allá.
import { addDays, daysBetween, nowMin, toMin, toTime, today, weekday } from './dates.js';
import { colombianHolidays } from './holidays.js';

/** Agenda general de la sede: se usa para servicios sin especialista asignado («por asignar»). */
export const SEDE = 'sede';

/** Estados que ocupan el horario. Una cita cancelada libera el cupo. */
export const ACTIVE = ['pendiente', 'confirmada', 'reprogramada', 'atendida', 'no-asistio'];
/** Las ocupaciones anónimas del sitio público (busy) también ocupan. */
export const isActive = (a) => a.busy === true || ACTIVE.includes(a.status);

const DEFAULT_SERVICE = { minutes: 30, buffer: 5, cap: 10, online: false };

export function serviceConfig(agenda, serviceId) {
  return { ...DEFAULT_SERVICE, ...(agenda?.services?.[serviceId] || {}) };
}

/** Especialistas activos que prestan el servicio. Si nadie lo presta, la cita queda «por asignar» en la agenda de la sede. */
export function providersFor(serviceId, specialists = []) {
  const list = specialists.filter((p) => p.active && (p.services || []).includes(serviceId));
  return list.length ? list.map((p) => p.id) : [SEDE];
}

/** El servicio se puede reservar desde la página. */
export const isBookable = (agenda, service) => !!service?.active && serviceConfig(agenda, service.id).online;

export function scheduleFor(agenda, who) {
  return agenda?.schedules?.[who] || agenda?.schedules?.[SEDE] || [];
}

const holidayCache = new Map();
function isHoliday(date) {
  const year = Number(date.slice(0, 4));
  if (!holidayCache.has(year)) holidayCache.set(year, new Set(colombianHolidays(year)));
  return holidayCache.get(year).has(date);
}

const appliesTo = (c, who, date) => c.date === date && (c.who === 'todos' || c.who === who);

/** Cierre de todo el día (o festivo, si la agenda cierra en festivos); null si el día se atiende. */
export function closureFor(agenda, who, date) {
  const closure = (agenda?.closures || []).find((c) => appliesTo(c, who, date) && !c.from);
  if (closure) return closure;
  if (agenda?.settings?.closeOnHolidays !== false && isHoliday(date)) return { date, who: 'todos', reason: 'Festivo' };
  return null;
}

/** Cierres por horas del día, como intervalos [inicio, fin) en minutos. */
function blockedRanges(agenda, who, date) {
  return (agenda?.closures || []).filter((c) => appliesTo(c, who, date) && c.from && c.to).map((c) => ({ start: toMin(c.from), end: toMin(c.to) }));
}

/** La cita que se está moviendo no cuenta contra sí misma. Sin excludeId, todas cuentan (las ocupaciones no traen id). */
const counts = (a, excludeId) => !excludeId || a.id !== excludeId;

/** Intervalos ocupados [inicio, fin) en minutos, incluida la pausa posterior de cada cita. */
function busy(appointments, agenda, who, date, excludeId) {
  return appointments
    .filter((a) => counts(a, excludeId) && a.date === date && (a.specialistId || SEDE) === who && isActive(a))
    .map((a) => {
      const start = toMin(a.start);
      return { start, end: start + a.minutes + serviceConfig(agenda, a.serviceId).buffer };
    });
}

/**
 * Horarios de un día para un servicio y un especialista.
 * Devuelve [{ time, free, reason }] — reason: 'ocupado' | 'bloqueado' | 'pasado' | 'cupo'.
 */
export function slotsFor({ agenda, appointments = [], serviceId, who, date, excludeId, publicView = false }) {
  const cfg = serviceConfig(agenda, serviceId);
  const day = scheduleFor(agenda, who)[weekday(date)];
  if (!day?.open || closureFor(agenda, who, date)) return [];
  const t0 = today();
  if (publicView) {
    if (date < t0) return [];
    if (daysBetween(t0, date) > (agenda?.settings?.maxDaysAhead ?? 60)) return [];
  }
  const taken = busy(appointments, agenda, who, date, excludeId);
  const blocked = blockedRanges(agenda, who, date);
  const used = appointments.filter((a) => counts(a, excludeId) && a.date === date && a.serviceId === serviceId && (a.specialistId || SEDE) === who && isActive(a)).length;
  const full = used >= cfg.cap;
  const earliest = date === t0 ? nowMin() + (agenda?.settings?.minAdvanceHours ?? 2) * 60 : date < t0 ? Infinity : -1;
  const step = cfg.minutes + cfg.buffer;
  const out = [];
  (day.blocks || []).forEach((b) => {
    const end = toMin(b.to);
    for (let t = toMin(b.from); t + cfg.minutes <= end; t += step) {
      const clash = taken.some((x) => t < x.end && t + cfg.minutes + cfg.buffer > x.start);
      const closed = blocked.some((x) => t < x.end && t + cfg.minutes > x.start);
      const past = publicView && t < earliest;
      out.push({ time: toTime(t), free: !clash && !closed && !past && !full, reason: clash ? 'ocupado' : closed ? 'bloqueado' : past ? 'pasado' : full ? 'cupo' : null });
    }
  });
  return out;
}

/** Igual que slotsFor pero para varios especialistas («cualquiera disponible»): libre si alguno lo está. */
export function slotsAny({ agenda, appointments, serviceId, providers, date, excludeId, publicView }) {
  const map = new Map();
  providers.forEach((who) => {
    slotsFor({ agenda, appointments, serviceId, who, date, excludeId, publicView }).forEach((s) => {
      const cur = map.get(s.time) || { time: s.time, free: false, reason: s.reason, who: [] };
      if (s.free) {
        cur.free = true;
        cur.reason = null;
        cur.who.push(who);
      }
      map.set(s.time, cur);
    });
  });
  return [...map.values()].sort((a, b) => a.time.localeCompare(b.time));
}

/** Estado del día para el calendario: 'closed' | 'past' | 'full' | 'few' | 'open'. */
export function dayState(args) {
  const { agenda, date, providers } = args;
  if (date < today()) return { state: 'past', free: 0 };
  const slots = slotsAny({ ...args, publicView: true });
  if (!slots.length) {
    const closed = providers.every((who) => !scheduleFor(agenda, who)[weekday(date)]?.open || closureFor(agenda, who, date));
    return { state: closed ? 'closed' : 'full', free: 0 };
  }
  const free = slots.filter((s) => s.free).length;
  const few = agenda?.settings?.fewSlots ?? 3;
  return { state: free === 0 ? 'full' : free <= few ? 'few' : 'open', free };
}

/** Para «cualquier especialista»: asigna a quien tenga menos citas ese día. */
export function pickProvider(appointments, candidates, date) {
  const load = (who) => appointments.filter((a) => a.date === date && (a.specialistId || SEDE) === who && isActive(a)).length;
  return [...candidates].sort((a, b) => load(a) - load(b))[0];
}

/** Primer día con horarios libres desde hoy (para sugerir en el formulario). */
export function firstFreeDay(args, from = today(), limit = 60) {
  for (let k = 0; k <= limit; k++) {
    const date = addDays(from, k);
    if (slotsAny({ ...args, date, publicView: true }).some((s) => s.free)) return date;
  }
  return null;
}
