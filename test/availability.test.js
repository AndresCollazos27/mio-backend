import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closureFor, isActive, pickProvider, slotsAny, slotsFor } from '../src/lib/availability.js';
import { addDays, nowMin, toMin, today } from '../src/lib/dates.js';
import { colombianHolidays } from '../src/lib/holidays.js';

// Índice = día de la semana (0 domingo … 6 sábado).
const week = (cfg) => [0, 1, 2, 3, 4, 5, 6].map((d) => (cfg[d] ? { open: true, blocks: cfg[d].map(([from, to]) => ({ from, to })) } : { open: false, blocks: [] }));
const AM = [['08:00', '12:00']];
const ALL_DAY = [['00:00', '23:30']];
const agenda = (patch = {}) => ({
  settings: { minAdvanceHours: 2, maxDaysAhead: 60, fewSlots: 3, closeOnHolidays: true, ...patch.settings },
  services: { CONS: { minutes: 30, buffer: 5, cap: 3, online: true } },
  schedules: { 'SP-A': week({ 1: AM, 2: AM }), 'SP-B': week({ 1: AM }), sede: week({ 0: ALL_DAY, 1: ALL_DAY, 2: ALL_DAY, 3: ALL_DAY, 4: ALL_DAY, 5: ALL_DAY, 6: ALL_DAY }) },
  closures: patch.closures || [],
});
const MONDAY = '2027-03-01';
const appt = (start, extra = {}) => ({ id: `A-${start}`, date: MONDAY, start, minutes: 30, serviceId: 'CONS', specialistId: 'SP-A', status: 'confirmada', ...extra });
const day = (args) => slotsFor({ agenda: agenda(), appointments: [], serviceId: 'CONS', who: 'SP-A', date: MONDAY, ...args });

test('duración más pausa definen los inicios', () => {
  const slots = day({});
  assert.deepEqual(slots.map((s) => s.time), ['08:00', '08:35', '09:10', '09:45', '10:20', '10:55', '11:30']);
  assert.ok(slots.every((s) => s.free));
});

test('una cita activa ocupa su tramo y la cancelada lo libera', () => {
  const taken = day({ appointments: [appt('08:35')] });
  assert.deepEqual(taken.filter((s) => !s.free).map((s) => [s.time, s.reason]), [['08:35', 'ocupado']]);
  assert.ok(day({ appointments: [appt('08:35', { status: 'cancelada' })] }).every((s) => s.free));
});

test("el cupo del día marca 'cupo'", () => {
  const slots = day({ appointments: [appt('08:00'), appt('08:35'), appt('09:10')] });
  assert.deepEqual(slots.filter((s) => s.reason === 'ocupado').map((s) => s.time), ['08:00', '08:35', '09:10']);
  assert.ok(slots.filter((s) => s.reason !== 'ocupado').every((s) => !s.free && s.reason === 'cupo'));
});

test('cierre de día completo y cierre por horas', () => {
  const full = agenda({ closures: [{ id: 'C1', date: MONDAY, who: 'SP-A', reason: 'Congreso' }] });
  assert.deepEqual(slotsFor({ agenda: full, appointments: [], serviceId: 'CONS', who: 'SP-A', date: MONDAY }), []);
  assert.equal(closureFor(full, 'SP-A', MONDAY).reason, 'Congreso');
  const partial = agenda({ closures: [{ id: 'C2', date: MONDAY, who: 'todos', reason: 'Reunión', from: '10:00', to: '11:00' }] });
  const slots = slotsFor({ agenda: partial, appointments: [], serviceId: 'CONS', who: 'SP-A', date: MONDAY });
  assert.deepEqual(slots.filter((s) => !s.free).map((s) => [s.time, s.reason]), [['09:45', 'bloqueado'], ['10:20', 'bloqueado'], ['10:55', 'bloqueado']]);
  assert.equal(closureFor(partial, 'SP-A', MONDAY), null);
});

test('los festivos cierran la agenda y se puede desactivar', () => {
  const holiday = '2026-12-08'; // martes, Inmaculada Concepción
  const args = { appointments: [], serviceId: 'CONS', who: 'SP-A', date: holiday };
  assert.deepEqual(slotsFor({ ...args, agenda: agenda() }), []);
  assert.equal(closureFor(agenda(), 'SP-A', holiday).reason, 'Festivo');
  assert.equal(slotsFor({ ...args, agenda: agenda({ settings: { closeOnHolidays: false } }) }).length, 7);
});

test('cualquier especialista: libre si alguno lo está y pickProvider elige al de menos citas', () => {
  const appointments = [appt('08:00')];
  const slot = slotsAny({ agenda: agenda(), appointments, serviceId: 'CONS', providers: ['SP-A', 'SP-B'], date: MONDAY }).find((s) => s.time === '08:00');
  assert.equal(slot.free, true);
  assert.deepEqual(slot.who, ['SP-B']);
  assert.equal(pickProvider(appointments, ['SP-A', 'SP-B'], MONDAY), 'SP-B');
});

test('las ocupaciones anónimas cuentan como activas', () => {
  const busy = { date: MONDAY, start: '08:00', minutes: 30, serviceId: 'CONS', specialistId: 'SP-A', busy: true };
  assert.equal(isActive(busy), true);
  assert.deepEqual(day({ appointments: [busy] }).filter((s) => !s.free).map((s) => s.time), ['08:00']);
});

test('vista pública respeta maxDaysAhead y anticipación mínima', () => {
  const open = agenda({ settings: { closeOnHolidays: false } });
  const view = (date) => slotsFor({ agenda: open, appointments: [], serviceId: 'CONS', who: 'sede', date, publicView: true });
  assert.deepEqual(view(addDays(today(), 61)), []);
  assert.ok(view(addDays(today(), 60)).some((s) => s.free));
  assert.deepEqual(view(addDays(today(), -1)), []);
  const limit = nowMin() + 120;
  // Se omite el minuto del borde por si el reloj avanza durante la prueba.
  const slots = view(today()).filter((s) => Math.abs(toMin(s.time) - limit) > 1);
  assert.ok(slots.filter((s) => toMin(s.time) < limit).every((s) => !s.free && s.reason === 'pasado'));
  assert.ok(slots.filter((s) => toMin(s.time) > limit).every((s) => s.free));
});

test('colombianHolidays reproduce los festivos de 2026 y 2027', () => {
  assert.deepEqual(colombianHolidays(2026), [
    '2026-01-01', '2026-01-12', '2026-03-23', '2026-04-02', '2026-04-03', '2026-05-01', '2026-05-18', '2026-06-08',
    '2026-06-15', '2026-06-29', '2026-07-20', '2026-08-07', '2026-08-17', '2026-10-12', '2026-11-02', '2026-11-16',
    '2026-12-08', '2026-12-25',
  ]);
  const h = colombianHolidays(2027);
  assert.equal(h.length, 18);
  assert.ok(h.includes('2027-03-25') && h.includes('2027-03-26'));
  assert.ok(h.includes('2027-01-11'));
  assert.ok(h.includes('2027-11-01'));
});
