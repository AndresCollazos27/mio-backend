import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { addDays, today } from '../src/lib/dates.js';
import { saveSetting, settings } from '../src/lib/core.js';
import { createMessaging } from '../src/modules/messaging.js';
import { processDue, runScheduled } from '../src/modules/notices-worker.js';
import { createTestContext } from './helpers.js';

let ctx;
let sequence = 0;
const testMail = 'paciente-prueba@example.test';
const simulated = createMessaging({}, null);

before(async () => {
  ctx = await createTestContext('notices_worker', { messaging: simulated });
});
after(async () => { await ctx?.close(); });

async function fixture({ date = addDays(today(), 14), status = 'pendiente', channel = 'email', kind = 'reserva' } = {}) {
  const id = `AP-WORKER-${++sequence}`;
  const patient = `PA-WORKER-${sequence}`;
  await ctx.pool.query("INSERT INTO patients(id,first_name,doc_type,doc) VALUES ($1,'Ana','CC',$2)", [patient, String(sequence)]);
  await ctx.pool.query(`INSERT INTO appointments(id,code,patient_id,service_id,specialist_id,date,start,minutes,status,channel,source,contact_first_name,contact_phone,contact_email)
    VALUES ($1,$2,$3,'SV-1013','SP-1',$4,'09:30',30,$5,$6,'web','Ana','3155550101',$7)`, [id, `MIO-WORKER-${sequence}`, patient, date, status, channel, testMail]);
  const { rows } = await ctx.pool.query("INSERT INTO notices(appointment_id,audience,kind,channel,send_after) VALUES ($1,'paciente',$2,$3,now()-interval '1 second') RETURNING id", [id, kind, channel]);
  return { id: rows[0].id, appointmentId: id };
}

async function notice(id) {
  return (await ctx.pool.query('SELECT * FROM notices WHERE id=$1', [id])).rows[0];
}

test('simula un aviso y usa la información actual de sede en el envío', async () => {
  const { id } = await fixture();
  const contact = await settings(ctx.pool, 'contact');
  await saveSetting(ctx.pool, 'contact', { ...contact, address: 'Calle de pruebas 1' });
  try {
    assert.equal(await processDue({ pool: ctx.pool, messaging: simulated }), 1);
    const sent = await notice(id);
    assert.equal(sent.status, 'simulado');
    assert.equal(sent.attempts, 1);
    assert.equal(sent.recipient, testMail);
    assert.match(sent.body, /recibimos tu reserva en MÍO/);
    assert.match(sent.body, /Calle de pruebas 1/);
    assert.ok(sent.sent_at instanceof Date);
  } finally {
    await saveSetting(ctx.pool, 'contact', contact);
  }
});

test('WhatsApp entrega a Meta la plantilla y parámetros en orden, sin duplicar variables', async () => {
  const { id } = await fixture({ channel: 'whatsapp' });
  const config = await settings(ctx.pool, 'notifications');
  await saveSetting(ctx.pool, 'notifications', {
    ...config,
    templates: { ...config.templates, reserva: '{hora}. {paciente} {hora} {codigo}' },
    whatsapp: { ...config.whatsapp, reserva: 'mio_reserva' },
  });
  let sent;
  const messaging = createMessaging({ WHATSAPP_TOKEN: 'fake-token', WHATSAPP_PHONE_NUMBER_ID: '1234' }, null, {
    fetchImpl: async (url, init) => {
      sent = { url, body: JSON.parse(init.body), authorization: init.headers.Authorization };
      return Response.json({ messages: [{ id: 'mock-wa-reference' }] });
    },
  });
  try {
    await processDue({ pool: ctx.pool, messaging });
    assert.deepEqual(sent, {
      url: 'https://graph.facebook.com/v23.0/1234/messages',
      authorization: 'Bearer fake-token',
      body: {
        messaging_product: 'whatsapp', to: '573155550101', type: 'template',
        template: {
          name: 'mio_reserva', language: { code: 'es' },
          components: [{ type: 'body', parameters: [
            { type: 'text', text: '9:30 a. m' }, { type: 'text', text: 'Ana' }, { type: 'text', text: `MIO-WORKER-${sequence}` },
          ] }],
        },
      },
    });
    const stored = await notice(id);
    assert.equal(stored.status, 'enviado');
    assert.equal(stored.provider_ref, 'mock-wa-reference');
    assert.doesNotMatch(stored.body, /m\.\./);
  } finally {
    await saveSetting(ctx.pool, 'notifications', config);
  }
});

test('reintenta 1, 5, 15 y 60 minutos y alerta al agotar los cinco intentos', async () => {
  const { id, appointmentId } = await fixture();
  const ctxWorker = { pool: ctx.pool, messaging: { ...simulated, email: { async send() { throw new Error('Failure'); } } } };
  const waits = [1, 5, 15, 60];
  let now = new Date();
  for (const minutes of waits) {
    assert.equal(await processDue(ctxWorker, { now }), 1);
    const retry = await notice(id);
    assert.equal(retry.status, 'pendiente');
    assert.equal(retry.send_after - now, minutes * 60_000);
    assert.equal(await processDue(ctxWorker, { now }), 0);
    now = retry.send_after;
  }
  assert.equal(await processDue(ctxWorker, { now }), 1);
  const failure = await notice(id);
  assert.equal(failure.status, 'fallido');
  assert.equal(failure.attempts, 5);
  assert.equal(failure.last_error, 'PROVIDER_ERROR');
  const alert = (await ctx.pool.query('SELECT * FROM staff_alerts WHERE appointment_id=$1', [appointmentId])).rows[0];
  assert.equal(alert.title, 'No se pudo enviar un aviso');
});

test('omite avisos de citas canceladas y pasadas, y envía la cancelación', async () => {
  const cancelled = await fixture({ status: 'cancelada' });
  const past = await fixture({ date: addDays(today(), -1) });
  const cancellation = await fixture({ status: 'cancelada', kind: 'cancelada' });
  assert.equal(await processDue({ pool: ctx.pool, messaging: simulated }), 3);
  assert.equal((await notice(cancelled.id)).status, 'omitido');
  assert.equal((await notice(past.id)).last_error, 'La cita ya pasó.');
  assert.equal((await notice(cancellation.id)).status, 'simulado');
});

test('recupera el envío atascado y evita que dos trabajadores reclamen el mismo aviso', async () => {
  const { id } = await fixture();
  await ctx.pool.query("UPDATE notices SET status='enviando',attempts=1,updated_at=now()-interval '11 minutes' WHERE id=$1", [id]);
  const ctxWorker = { pool: ctx.pool, messaging: simulated };
  assert.equal(await processDue(ctxWorker), 0);
  await runScheduled(ctxWorker);
  assert.equal((await notice(id)).status, 'pendiente');
  const claimed = await Promise.all([processDue(ctxWorker), processDue(ctxWorker)]);
  assert.deepEqual(claimed.sort(), [0, 1]);
  assert.equal((await notice(id)).attempts, 2);
  assert.equal((await notice(id)).status, 'simulado');
});

test('publica y envía por correo un resumen diario único a partir de las 7:00 de Bogotá', async () => {
  const config = await settings(ctx.pool, 'notifications');
  const published = [];
  const emails = [];
  const ctxWorker = {
    pool: ctx.pool,
    messaging: { ...simulated, email: { async send(message) { emails.push(message); return { simulated: true }; } } },
    async publish(_db, resources) { published.push(resources); },
  };
  await saveSetting(ctx.pool, 'notifications', { ...config, team: { ...config.team, dailySummary: true } });
  try {
    const date = addDays(today(), 14);
    await runScheduled(ctxWorker, new Date(`${date}T06:59:59-05:00`));
    assert.equal(emails.length, 0);
    await Promise.all([runScheduled(ctxWorker, new Date(`${date}T07:00:00-05:00`)), runScheduled(ctxWorker, new Date(`${date}T07:00:00-05:00`))]);
    assert.equal(emails.length, 1);
    assert.equal(emails[0].to, config.team.email);
    assert.match(emails[0].html, /MÍO/);
    assert.deepEqual(published, [['alerts']]);
    const { rowCount } = await ctx.pool.query('SELECT 1 FROM staff_alerts WHERE dedupe_key=$1', [`resumen:${date}`]);
    assert.equal(rowCount, 1);
  } finally {
    await saveSetting(ctx.pool, 'notifications', config);
  }
});

test('el correo HTML usa el logotipo, la dirección de MÍO y valores escapados', async () => {
  const { id, appointmentId } = await fixture();
  await ctx.pool.query("UPDATE appointments SET contact_first_name='<Ana>' WHERE id=$1", [appointmentId]);
  const emails = [];
  await processDue({
    pool: ctx.pool,
    messaging: { ...simulated, email: { async send(message) { emails.push(message); return { ref: 'ref-smtp' }; } } },
  });
  assert.equal(emails.length, 1);
  assert.match(emails[0].html, /alt="MÍO"/);
  assert.match(emails[0].html, /cid:marca-mio@mio.local/);
  assert.match(emails[0].html, /Calle 19N # 6A-49/);
  assert.match(emails[0].html, /&lt;Ana&gt;/);
  assert.doesNotMatch(emails[0].html, /<Ana>/);
  assert.equal((await notice(id)).provider_ref, 'ref-smtp');
});

test('solo administración puede enviar una prueba y ver el modo de proveedores', async () => {
  const url = '/api/notification-settings/test';
  const body = { kind: 'reserva', channel: 'email', to: testMail };
  assert.equal((await ctx.request('POST', url, body, ctx.cookies.recepcion)).statusCode, 403);
  const response = await ctx.request('POST', url, body, ctx.cookies.admin);
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json(), { status: 'simulado' });
  assert.deepEqual((await ctx.bootstrap('admin')).providers, { email: 'simulado', whatsapp: 'simulado' });
  assert.equal((await ctx.bootstrap('consulta')).providers, undefined);
});
