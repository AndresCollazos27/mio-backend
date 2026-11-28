import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { saveSetting } from '../src/lib/core.js';
import { addDays, today } from '../src/lib/dates.js';
import { createTestContext, futureDate, origin } from './helpers.js';

let ctx;
let agenda;
const booking = (patch = {}) => ({
  serviceId: 'SV-1013', specialistId: 'any', date: futureDate(1), start: '08:00',
  patient: { firstName: 'Ana', lastName: 'Pérez', docType: 'CC', doc: '603100', phone: '3000000001' },
  channel: 'whatsapp', reason: 'Biblioteca de pruebas', consent: true, ...patch,
});
const reserve = (body) => ctx.request('POST', '/api/public/appointments', body);
let saved;

before(async () => {
  ctx = await createTestContext('public');
  agenda = (await ctx.bootstrap()).agenda;
  agenda.schedules['SP-1'] = Array.from({ length: 7 }, () => ({ open: true, blocks: [{ from: '08:00', to: '12:00' }] }));
  agenda.closures = [];
  await saveSetting(ctx.ownerPool, 'agenda', agenda);
});
after(async () => { await ctx?.close(); });

test('reserva pública confirma el código, guarda el consentimiento y no devuelve datos privados', async () => {
  const response = await reserve(booking({ source: 'sitio-paula', status: 'confirmada', notes: 'Privadas' }));
  assert.equal(response.statusCode, 201, response.body);
  saved = response.json();
  assert.equal(saved.status, 'pendiente');
  assert.equal(saved.source, 'web');
  assert.equal(saved.specialistId, 'SP-1');
  assert.deepEqual(Object.keys(saved).sort(), ['channel', 'code', 'date', 'id', 'minutes', 'serviceId', 'source', 'specialistId', 'start', 'status']);
  const { rows: [record] } = await ctx.pool.query('SELECT contact_email, consent_at, consent_origin, notes FROM appointments WHERE id=$1', [saved.id]);
  assert.equal(record.contact_email, '');
  assert.ok(record.consent_at);
  assert.equal(record.consent_origin, 'web');
  assert.equal(record.notes, '');
});

test('valida consentimiento, celular, servicio en línea, ventana y anticipación', async () => {
  const input = booking();
  for (const invalid of [
    { consent: false },
    { patient: { ...input.patient, phone: '300' } },
    { serviceId: 'SV-404' },
  ]) assert.equal((await reserve(booking(invalid))).statusCode, 400, JSON.stringify(invalid));
  assert.equal((await reserve(booking({ date: addDays(today(), 181) }))).json().code, 'SLOT_TAKEN');
  const restricted = { ...agenda, settings: { ...agenda.settings, minAdvanceHours: 72, closeOnHolidays: false } };
  await saveSetting(ctx.ownerPool, 'agenda', restricted);
  try {
    assert.equal((await reserve(booking({ date: addDays(today(), 1) }))).json().code, 'SLOT_TAKEN');
  } finally { await saveSetting(ctx.ownerPool, 'agenda', agenda); }
});

test('el panel recibe citas completas y el sitio solo recibe ocupaciones y canales', async () => {
  const old = await reserve(booking({ date: futureDate(2) }));
  assert.equal(old.statusCode, 201, old.body);
  await ctx.pool.query('UPDATE appointments SET date=$1 WHERE id=$2', [addDays(today(), -91), old.json().id]);
  const closure = { id: 'CI-1', who: 'SP-1', date: futureDate(3), reason: 'Motivo privado' };
  await saveSetting(ctx.ownerPool, 'agenda', { ...agenda, closures: [closure] });
  try {
    const publicData = await ctx.bootstrap('sin-sesion');
    assert.deepEqual(publicData.appointments, [{
      id: 'b1', date: saved.date, start: saved.start, minutes: saved.minutes,
      serviceId: saved.serviceId, specialistId: saved.specialistId, busy: true,
    }]);
    assert.deepEqual(Object.keys(publicData.notificationSettings), ['channels']);
    assert.equal(publicData.agenda.closures[0].reason, '');
    for (const role of ['admin', 'recepcion', 'consulta']) {
      const bootstrap = await ctx.bootstrap(role);
      assert.deepEqual(bootstrap.appointments.map((a) => a.id), [saved.id]);
      assert.equal(bootstrap.appointments[0].patient.doc, '603100');
      assert.equal(bootstrap.agenda.closures[0].reason, closure.reason);
    }
    // Contenido no ve citas, pero sí las ocupaciones anónimas para que /agendar no ofrezca horas tomadas.
    assert.deepEqual((await ctx.bootstrap('contenido')).appointments, publicData.appointments);
    const oldDate = addDays(today(), -91);
    const history = await ctx.request('GET', `/api/appointments?from=${oldDate}&to=${oldDate}`, undefined, ctx.cookies.consulta);
    assert.equal(history.json()[0].id, old.json().id);
  } finally { await saveSetting(ctx.ownerPool, 'agenda', agenda); }
});

test('solo admin guarda agenda y valida las referencias del catálogo', async () => {
  const save = (data, actor = 'admin') => ctx.request('PUT', '/api/agenda', data, ctx.cookies[actor]);
  assert.equal((await save(agenda, 'recepcion')).statusCode, 403);
  assert.equal((await save({ ...agenda, services: { ...agenda.services, UNKNOWN: agenda.services['SV-1013'] } })).statusCode, 400);
  assert.equal((await save({ ...agenda, schedules: { ...agenda.schedules, UNKNOWN: agenda.schedules['SP-1'] } })).statusCode, 400);
  const result = await save(agenda);
  assert.equal(result.statusCode, 200, result.body);
  assert.deepEqual(result.json(), agenda);
});

test('borrar un servicio o especialista sin citas lo quita de la agenda y de la integración', async () => {
  const admin = ctx.cookies.admin;
  await saveSetting(ctx.ownerPool, 'integrations', { paula: { active: true, serviceId: 'SV-1022', specialistId: 'SP-1' } });
  const current = (await ctx.bootstrap()).agenda;
  await saveSetting(ctx.ownerPool, 'agenda', { ...current, closures: [{ id: 'CL-1', date: futureDate(2), who: 'SP-3', reason: 'Vacaciones' }] });
  assert.equal((await ctx.request('DELETE', '/api/services/SV-1022', undefined, admin)).statusCode, 204);
  assert.equal((await ctx.request('DELETE', '/api/specialists/SP-3', undefined, admin)).statusCode, 204);
  const after = await ctx.bootstrap();
  assert.equal(after.agenda.services['SV-1022'], undefined);
  assert.equal(after.agenda.schedules['SP-3'], undefined);
  assert.deepEqual(after.agenda.closures, []);
  assert.deepEqual(after.integrations.paula, { active: false, serviceId: null, specialistId: 'SP-1' });
  // Sin esto, cada «Guardar» de la agenda fallaba para siempre por una referencia que el panel ya no muestra.
  const saved = await ctx.request('PUT', '/api/agenda', after.agenda, admin);
  assert.equal(saved.statusCode, 200, saved.body);
  agenda = saved.json();
});

test('la reserva pública tiene un límite por IP', async () => {
  const attempt = () => ctx.app.inject({
    method: 'POST', url: '/api/public/appointments', payload: {},
    remoteAddress: '127.0.0.88', headers: { origin },
  });
  for (let i = 0; i < 10; i++) assert.equal((await attempt()).statusCode, 400);
  assert.equal((await attempt()).statusCode, 429);
});
