import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { saveSetting } from '../src/lib/core.js';
import { createTestContext, futureDate } from './helpers.js';

let ctx;
before(async () => { ctx = await createTestContext('sse', { env: { EVENTS_ENABLED: 'true' } }); });
after(async () => { await ctx?.close(); });

test('el stream exige sesión y el rol del panel de reservas', async () => {
  assert.equal((await ctx.request('GET', '/api/admin/events')).statusCode, 401);
  assert.equal((await ctx.request('GET', '/api/admin/events', undefined, ctx.cookies.contenido)).statusCode, 403);
});

test('el stream recibe cambios confirmados y no renueva la sesión', async () => {
  const url = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
  const { rows: [beforeStream] } = await ctx.ownerPool.query("UPDATE sessions SET last_seen_at=now()-interval '2 minutes' WHERE user_id='TEST-consulta' RETURNING last_seen_at");
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), 5000);
  try {
    const stream = await fetch(`${url}/api/admin/events`, { headers: { cookie: ctx.cookies.consulta }, signal: abort.signal });
    assert.equal(stream.status, 200);
    assert.match(stream.headers.get('content-type'), /^text\/event-stream/);
    const agenda = (await ctx.bootstrap()).agenda;
    agenda.schedules['SP-1'] = Array.from({ length: 7 }, () => ({ open: true, blocks: [{ from: '08:00', to: '12:00' }] }));
    await saveSetting(ctx.ownerPool, 'agenda', agenda);
    const result = await ctx.request('POST', '/api/appointments', {
      serviceId: 'SV-1013', specialistId: 'SP-1', date: futureDate(1), start: '08:00', notify: false,
      patient: { firstName: 'Prueba', docType: 'CC', doc: '819012' },
    }, ctx.cookies.recepcion);
    assert.equal(result.statusCode, 201, result.body);
    const reader = stream.body.getReader();
    const decoder = new TextDecoder();
    let data = '';
    do {
      const { value, done } = await reader.read();
      assert.equal(done, false);
      data += decoder.decode(value, { stream: true });
    } while (!/event: change\ndata: .+\n\n/.test(data));
    const change = JSON.parse(data.match(/event: change\ndata: (.+)\n\n/)[1]);
    assert.equal(change.appointmentId, result.json().id);
    assert.ok(change.resources.includes('appointments'));
    const { rows: [afterStream] } = await ctx.ownerPool.query("SELECT last_seen_at FROM sessions WHERE user_id='TEST-consulta'");
    assert.equal(afterStream.last_seen_at.getTime(), beforeStream.last_seen_at.getTime());
  } finally { clearTimeout(timeout); abort.abort(); }
});
