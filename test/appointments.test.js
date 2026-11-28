import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestContext, futureDate } from './helpers.js';
import { saveSetting } from '../src/lib/core.js';

let ctx;
// Lunes a sábado de 08:00 a 12:00 para la Dra. Paula (SP-1), el Dr. Muñoz (SP-2) y la sede.
const weekdays = [0, 1, 2, 3, 4, 5, 6].map((d) => (d >= 1 && d <= 6 ? { open: true, blocks: [{ from: '08:00', to: '12:00' }] } : { open: false, blocks: [] }));
const AGENDA = {
  settings: { minAdvanceHours: 2, maxDaysAhead: 60, fewSlots: 3, closeOnHolidays: true },
  services: {
    'SV-1013': { minutes: 30, buffer: 5, cap: 8, online: true }, // Consulta de oftalmología (solo SP-1)
    'SV-1001': { minutes: 45, buffer: 5, cap: 8, online: true }, // Valoración de microcirugía (SP-1 y SP-2)
  },
  schedules: { 'SP-1': weekdays, 'SP-2': weekdays, sede: weekdays },
  closures: [],
};
before(async () => {
  ctx = await createTestContext('appointments');
  await saveSetting(ctx.ownerPool, 'agenda', AGENDA);
});
after(async () => { await ctx?.close(); });

const patient = (patch = {}) => ({ firstName: 'Ana Sofía', lastName: 'Pérez', docType: 'CC', doc: '1061369741', phone: '3158026916', email: 'ana@correo.com', firstTime: true, ...patch });
const body = (patch = {}) => ({ serviceId: 'SV-1013', specialistId: 'SP-1', date: futureDate(1), start: '08:00', patient: patient(), reason: '', channel: 'whatsapp', notes: '', source: 'telefono', notify: false, status: 'pendiente', ...patch });
const create = (patch, cookie = ctx.cookies.recepcion) => ctx.request('POST', '/api/appointments', body(patch), cookie);
const created = async (patch) => {
  const res = await create(patch);
  assert.equal(res.statusCode, 201, res.body);
  return res.json();
};

test('crear desde el panel devuelve la forma del frontend', async () => {
  const a = await created({ date: futureDate(1, 0) });
  assert.match(a.id, /^AP-/);
  assert.match(a.code, /^MIO-\d{6}-0800$/);
  assert.equal(a.code.slice(4, 10), a.date.slice(2).replace(/-/g, ''));
  assert.deepEqual(
    { serviceId: a.serviceId, specialistId: a.specialistId, start: a.start, minutes: a.minutes, status: a.status, channel: a.channel, source: a.source, needsReview: a.needsReview },
    { serviceId: 'SV-1013', specialistId: 'SP-1', start: '08:00', minutes: 30, status: 'pendiente', channel: 'whatsapp', source: 'telefono', needsReview: false },
  );
  assert.deepEqual(a.patient, { firstName: 'Ana Sofía', lastName: 'Pérez', docType: 'CC', doc: '1061369741', phone: '3158026916', email: 'ana@correo.com', firstTime: true });
  assert.match(a.patientId, /^PA-/);
  assert.match(a.createdAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
  assert.match(a.history[0].text, /Cita creada desde el panel por Prueba recepcion/);
  const read = (await ctx.request('GET', `/api/appointments/${a.id}`, undefined, ctx.cookies.consulta)).json();
  assert.deepEqual(read, a);
});

test('dos reservas simultáneas del mismo especialista y hora: una gana, la otra 409 SLOT_TAKEN', async () => {
  const date = futureDate(1, 1);
  const results = await Promise.all([create({ date, patient: patient({ doc: '9001' }) }), create({ date, patient: patient({ doc: '9002' }) })]);
  assert.deepEqual(results.map((r) => r.statusCode).sort(), [201, 409]);
  assert.equal(results.find((r) => r.statusCode === 409).json().code, 'SLOT_TAKEN');
});

test('especialistas distintos a la misma hora no se esperan', async () => {
  const date = futureDate(2, 1);
  const results = await Promise.all([
    create({ date, serviceId: 'SV-1001', specialistId: 'SP-1', patient: patient({ doc: '9101' }) }),
    create({ date, serviceId: 'SV-1001', specialistId: 'SP-2', patient: patient({ doc: '9102' }) }),
  ]);
  assert.deepEqual(results.map((r) => r.statusCode), [201, 201]);
  const codes = results.map((r) => r.json().code).sort();
  assert.equal(codes[1], `${codes[0]}-2`, 'el código lleva sufijo si coincide');
});

test('cualquier especialista asigna al de menos citas', async () => {
  const date = futureDate(2, 2);
  await created({ date, serviceId: 'SV-1001', specialistId: 'SP-1', patient: patient({ doc: '9201' }) });
  const any = await created({ date, start: '09:40', serviceId: 'SV-1001', specialistId: 'any', patient: patient({ doc: '9202' }) });
  assert.equal(any.specialistId, 'SP-2');
});

test('mover una cita revalida el horario', async () => {
  const date = futureDate(3, 1);
  await created({ date, patient: patient({ doc: '9301' }) });
  const b = await created({ date, start: '08:35', patient: patient({ doc: '9302' }) });
  const clash = await ctx.request('PATCH', `/api/appointments/${b.id}`, { start: '08:00' }, ctx.cookies.recepcion);
  assert.equal(clash.statusCode, 409, clash.body);
  const moved = await ctx.request('PATCH', `/api/appointments/${b.id}`, { start: '09:10', notes: 'Viene acompañada' }, ctx.cookies.recepcion);
  assert.equal(moved.statusCode, 200, moved.body);
  assert.equal(moved.json().start, '09:10');
  assert.match(moved.json().history.at(-1).text, /Cita editada por Prueba recepcion/);
});

test('una cita cancelada no cambia más', async () => {
  const a = await created({ date: futureDate(4, 1), patient: patient({ doc: '9401' }) });
  const cancel = await ctx.request('POST', `/api/appointments/${a.id}/status`, { status: 'cancelada', reason: 'Solicitud del paciente', comment: 'Viaja' }, ctx.cookies.recepcion);
  assert.equal(cancel.statusCode, 200, cancel.body);
  assert.equal(cancel.json().cancelReason, 'Solicitud del paciente');
  assert.match(cancel.json().history.at(-1).text, /Cita cancelada · Solicitud del paciente/);
  assert.equal((await ctx.request('POST', `/api/appointments/${a.id}/status`, { status: 'confirmada' }, ctx.cookies.recepcion)).statusCode, 409);
  assert.equal((await ctx.request('PATCH', `/api/appointments/${a.id}`, { notes: 'x' }, ctx.cookies.recepcion)).statusCode, 409);
  assert.equal((await ctx.request('POST', `/api/appointments/${a.id}/reschedule`, { date: a.date, start: '09:10' }, ctx.cookies.recepcion)).statusCode, 409);
});

test('reprogramar libera el horario viejo', async () => {
  const date = futureDate(5, 1);
  const a = await created({ date, patient: patient({ doc: '9501' }) });
  const res = await ctx.request('POST', `/api/appointments/${a.id}/reschedule`, { date, start: '09:10', reason: 'Agenda del especialista' }, ctx.cookies.recepcion);
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().status, 'reprogramada');
  assert.match(res.json().history.at(-1).text, /^Reprogramada del .+ al .+ · Agenda del especialista/);
  await created({ date, patient: patient({ doc: '9502' }) });
});

test('especialista inactivo no recibe reservas', async () => {
  await ctx.ownerPool.query("UPDATE specialists SET active=false WHERE id='SP-2'");
  try {
    const res = await create({ date: futureDate(6, 1), serviceId: 'SV-1001', specialistId: 'SP-2', patient: patient({ doc: '9601' }) });
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(res.json().code, 'SPECIALIST_UNAVAILABLE');
  } finally { await ctx.ownerPool.query("UPDATE specialists SET active=true WHERE id='SP-2'"); }
});

test('borrar un servicio con citas devuelve 409 RELATED_RECORD', async () => {
  await created({ date: futureDate(6, 2), patient: patient({ doc: '9701' }) });
  const res = await ctx.request('DELETE', '/api/services/SV-1013', undefined, ctx.cookies.contenido);
  assert.equal(res.statusCode, 409, res.body);
  assert.equal(res.json().code, 'RELATED_RECORD');
});

test('permisos por rol', async () => {
  assert.equal((await create({ date: futureDate(1, 3) }, ctx.cookies.contenido)).statusCode, 403);
  assert.equal((await create({ date: futureDate(1, 3) }, ctx.cookies.consulta)).statusCode, 403);
  assert.equal((await create({ date: futureDate(1, 3) }, '')).statusCode, 401);
  const list = await ctx.request('GET', `/api/appointments?from=${futureDate(1)}`, undefined, ctx.cookies.consulta);
  assert.equal(list.statusCode, 200, list.body);
  assert.ok(list.json().length > 0);
  assert.equal((await ctx.request('GET', '/api/appointments', undefined, ctx.cookies.contenido)).statusCode, 403);
});
