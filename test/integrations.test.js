import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { saveSetting } from '../src/lib/core.js';
import { createTestContext, futureDate } from './helpers.js';

const key = 'clave-privada-de-pruebas-integracion-9876';
let ctx;
let initial;
let agenda;
const auth = { authorization: `Bearer ${key}` };
const endpoint = '/api/integrations/paula';
const bridge = (method, route, { payload, headers = auth, remoteAddress = '127.0.0.1' } = {}) =>
  ctx.app.inject({ method, url: `${endpoint}/${route}`, payload, headers, remoteAddress });
const reserve = (patch = {}, idempotencyKey = randomUUID()) => bridge('POST', 'bookings', {
  headers: { ...auth, 'idempotency-key': idempotencyKey },
  payload: booking(patch),
});
const booking = (patch = {}) => ({
  date: futureDate(1), start: '08:00',
  patient: { firstName: 'Paola de prueba', lastName: 'Vargas', docType: 'CC', doc: '720031', phone: '3000000002' },
  reason: 'Control', channel: 'whatsapp', consent: true, ...patch,
});

before(async () => {
  ctx = await createTestContext('bridge', { env: { PAULA_SITE_KEY: key } });
  const admin = await ctx.bootstrap();
  initial = { paula: admin.integrations.paula };
  agenda = admin.agenda;
  agenda.schedules['SP-1'] = Array.from({ length: 7 }, () => ({ open: true, blocks: [{ from: '08:00', to: '12:00' }] }));
  agenda.closures = [];
  await saveSetting(ctx.ownerPool, 'agenda', agenda);
});
after(async () => { await ctx?.close(); });

test('las rutas de puente exigen la clave y una conexión local', async () => {
  assert.equal((await bridge('GET', 'availability', { headers: {} })).statusCode, 401);
  assert.equal((await bridge('POST', 'bookings', { headers: { authorization: 'Bearer equivocada' }, payload: booking() })).statusCode, 401);
  assert.equal((await bridge('GET', 'availability', { remoteAddress: '203.0.113.1' })).statusCode, 404);
  assert.equal((await bridge('GET', 'availability?from=2027-02-31')).statusCode, 400);
  assert.equal((await ctx.app.inject({ method: 'POST', url: '/api/appointments', headers: auth, payload: booking() })).statusCode, 403);
  const noKey = await createTestContext('bridge_no_key', { env: { PAULA_SITE_KEY: '' } });
  try {
    const response = await noKey.app.inject({ method: 'GET', url: `${endpoint}/availability`, headers: auth });
    assert.equal(response.statusCode, 404);
  } finally { await noKey.close(); }
});

test('reserva con horario y proveedor fijos sin Origin, registra consentimiento, filtra datos y actualiza la campana', async () => {
  const date = futureDate(1);
  const beforeBooking = await bridge('GET', `availability?from=${date}&days=1`);
  assert.equal(beforeBooking.statusCode, 200, beforeBooking.body);
  assert.ok(beforeBooking.json().days[0].times.includes('08:00'));
  const result = await reserve({ serviceId: 'SV-1001', specialistId: 'SP-2' });
  assert.equal(result.statusCode, 201, result.body);
  assert.deepEqual(Object.keys(result.json().appointment).sort(), ['code', 'date', 'minutes', 'start', 'status']);
  const { rows: [record] } = await ctx.pool.query('SELECT service_id, specialist_id, source, consent_origin FROM appointments WHERE code=$1', [result.json().appointment.code]);
  assert.deepEqual(record, { service_id: 'SV-1013', specialist_id: 'SP-1', source: 'sitio-paula', consent_origin: 'sitio-paula' });
  const afterBooking = (await bridge('GET', `availability?from=${date}&days=1`)).json();
  assert.equal(afterBooking.days[0].times.includes('08:00'), false);
  assert.deepEqual(Object.keys(afterBooking.days[0]).sort(), ['date', 'state', 'times']);
  const admin = await ctx.bootstrap();
  assert.ok(admin.alerts.items.some((alert) => alert.title === 'Nueva cita desde el sitio de la Dra. Paula'));
  assert.equal(admin.integrations.lastBooking.code, result.json().appointment.code);
  assert.equal((await reserve()).json().code, 'SLOT_TAKEN');
});

test('un reintento simultáneo con la misma clave devuelve la cita original', async () => {
  const id = randomUUID();
  const results = await Promise.all([
    reserve({ date: futureDate(2), start: '08:00' }, id),
    reserve({ date: futureDate(3), start: '08:00' }, id),
  ]);
  assert.deepEqual(results.map((response) => response.statusCode), [201, 201]);
  assert.deepEqual(results[0].json(), results[1].json());
});

test('el panel, el sitio de MÍO y el puente compiten por el mismo horario', async () => {
  const date = futureDate(4);
  const results = await Promise.all([
    reserve({ date }),
    ctx.request('POST', '/api/public/appointments', booking({ date, specialistId: 'any', serviceId: 'SV-1013' })),
    ctx.request('POST', '/api/appointments', booking({ date, specialistId: 'SP-1', serviceId: 'SV-1013' }), ctx.cookies.recepcion),
  ]);
  assert.deepEqual(results.map((response) => response.statusCode).sort(), [201, 409, 409]);
  for (const response of results.filter((response) => response.statusCode === 409)) assert.equal(response.json().code, 'SLOT_TAKEN');
});

test('el administrador controla la integración y la agenda deshabilita el servicio', async () => {
  const save = (payload, role = 'admin') => ctx.request('PUT', '/api/integrations', payload, ctx.cookies[role]);
  assert.equal((await save(initial, 'recepcion')).statusCode, 403);
  assert.equal((await save({ paula: { ...initial.paula, active: false } })).statusCode, 200);
  assert.equal((await bridge('GET', 'availability')).statusCode, 503);
  assert.equal((await reserve()).json().code, 'INTEGRATION_OFF');
  assert.equal((await save(initial)).statusCode, 200);
  const closed = structuredClone(agenda);
  closed.services['SV-1013'].online = false;
  await saveSetting(ctx.ownerPool, 'agenda', closed);
  assert.equal((await bridge('GET', 'availability')).json().available, false);
  await saveSetting(ctx.ownerPool, 'agenda', agenda);
});

test('el cupo de reservas del puente es por paciente: uno que abusa no apaga la agenda de los demás', async () => {
  const headers = (ip) => ({ ...auth, 'idempotency-key': randomUUID(), 'x-client-ip': ip });
  const abuse = [];
  for (let i = 0; i < 60; i++) {
    abuse.push((await bridge('POST', 'bookings', { headers: headers('198.51.100.7'), payload: { ...booking(), consent: false } })).statusCode);
  }
  assert.ok(abuse.includes(429), 'el mismo paciente sí tiene límite');
  const other = await bridge('POST', 'bookings', {
    headers: headers('203.0.113.9'),
    payload: booking({ date: futureDate(3), start: '11:30', patient: { firstName: 'Otra', lastName: 'Paciente', docType: 'CC', doc: '730099', phone: '3000000099' } }),
  });
  assert.equal(other.statusCode, 201, other.body);
});
