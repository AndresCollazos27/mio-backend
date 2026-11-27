import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import nodemailer from 'nodemailer';
import { createTestContext, cookieOf, password } from './helpers.js';
import { createMailWorker, enqueueMail } from '../src/modules/mail.js';
import { saveSetting } from '../src/lib/core.js';

let ctx;
before(async () => { ctx = await createTestContext('security'); });
after(async () => { await ctx?.close(); });

async function latestMail(email, subject) {
  return (await ctx.ownerPool.query('SELECT * FROM message_outbox WHERE recipient=$1 AND subject=$2 ORDER BY id DESC LIMIT 1', [email, subject])).rows[0];
}
async function recover(email) {
  const res = await ctx.request('POST', '/api/auth/recover', { email });
  assert.equal(res.statusCode, 204, res.body);
  const mail = await latestMail(email, 'Recupera tu acceso a MIO');
  assert.equal(mail.sensitive, true);
  return mail.body.match(/#token=([a-f0-9]{64})/)[1];
}
async function challengeFor(email) {
  const res = await ctx.request('POST', '/api/auth/login', { email, password });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().requiresTwoFactor, true);
  const mail = await latestMail(email, 'Tu código de acceso a MIO');
  assert.equal(mail.sensitive, true);
  return { challenge: res.json().challenge, code: mail.body.match(/\b\d{6}\b/)[0] };
}
async function waitForBlockedAuth() {
  const appRole = decodeURIComponent(new URL(ctx.config.DATABASE_URL).username);
  for (let attempt = 0; attempt < 100; attempt++) {
    const { rowCount } = await ctx.ownerPool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND usename=$1 AND wait_event_type='Lock' AND query LIKE '%FROM users%FOR UPDATE%'", [appRole]);
    if (rowCount) return;
    await delay(25);
  }
  throw new Error('La solicitud de acceso no alcanzó el bloqueo de usuario esperado.');
}

test('el trabajador elimina enlaces sensibles solo tras confirmar el envío', async (t) => {
  const delivered = [];
  t.mock.method(nodemailer, 'createTransport', () => ({
    async sendMail(mail) { delivered.push(mail); return { messageId: mail.messageId }; },
    close() {},
  }));
  const worker = createMailWorker(ctx.app);
  try {
    await enqueueMail(ctx.pool, 'privado@mio.test', 'Sensible enviado', 'token-de-prueba-que-debe-eliminarse', { sensitive: true });
    await enqueueMail(ctx.pool, 'normal@mio.test', 'Normal enviado', 'Texto de una notificación normal.');
    await worker.flush();
    const sensitive = await latestMail('privado@mio.test', 'Sensible enviado');
    const normal = await latestMail('normal@mio.test', 'Normal enviado');
    assert.ok(sensitive.sent_at);
    assert.equal(sensitive.body, '[Contenido sensible eliminado.]');
    assert.equal(normal.body, 'Texto de una notificación normal.');
    assert.equal(delivered.find((mail) => mail.to === 'privado@mio.test').text, 'token-de-prueba-que-debe-eliminarse');
  } finally { await worker.stop(); }
});

test('reintentar conserva el cuerpo; agotar reintentos elimina secretos sin reenviarlos', async (t) => {
  let attempts = 0;
  t.mock.method(nodemailer, 'createTransport', () => ({
    async sendMail() { attempts++; throw Object.assign(new Error('SMTP de prueba no disponible'), { code: 'ETESTSMTP' }); },
    close() {},
  }));
  const worker = createMailWorker(ctx.app);
  try {
    await enqueueMail(ctx.pool, 'fallo@mio.test', 'Sensible fallido', 'secreto-pendiente', { sensitive: true });
    await worker.flush();
    let mail = await latestMail('fallo@mio.test', 'Sensible fallido');
    assert.equal(mail.attempts, 1);
    assert.equal(mail.body, 'secreto-pendiente');
    assert.equal(mail.sent_at, null);
    assert.ok(mail.next_attempt_at > new Date());
    await ctx.ownerPool.query('UPDATE message_outbox SET attempts=7,next_attempt_at=now() WHERE id=$1', [mail.id]);
    await worker.flush();
    mail = await latestMail('fallo@mio.test', 'Sensible fallido');
    assert.equal(mail.attempts, 8);
    assert.equal(mail.body, '[Contenido sensible eliminado.]');
    assert.equal(mail.last_error, 'ETESTSMTP');
    const sentAttempts = attempts;
    await worker.flush();
    assert.equal(attempts, sentAttempts);
  } finally { await worker.stop(); }
});

test('verificar OTP mientras otro login reemplaza el código no produce deadlock', { timeout: 15000 }, async () => {
  await saveSetting(ctx.pool, 'security', { twoFactor: true, idleMinutes: 30 });
  const input = await challengeFor('contenido@mio.test');
  const actor = await ctx.ownerPool.connect();
  let verification;
  try {
    await actor.query('BEGIN');
    await actor.query("SET LOCAL lock_timeout='2s'");
    await actor.query("SELECT id FROM users WHERE id='TEST-contenido' FOR UPDATE");
    verification = ctx.request('POST', '/api/auth/verify', input);
    await waitForBlockedAuth();
    // Este es el mismo cambio que hace login al emitir un código nuevo.
    // Debe poder invalidar el anterior mientras mantiene el bloqueo de users.
    await actor.query("DELETE FROM login_challenges WHERE user_id='TEST-contenido'");
    await actor.query('COMMIT');
    const response = await verification;
    assert.equal(response.statusCode, 401, response.body);
    assert.equal(response.json().code, 'INVALID_CODE');
  } finally {
    await actor.query('ROLLBACK');
    actor.release();
    await verification;
    await saveSetting(ctx.pool, 'security', { twoFactor: false, idleMinutes: 30 });
  }
});

test('restablecer mientras se reemplaza el enlace revalida después del bloqueo', { timeout: 15000 }, async () => {
  const value = await recover('consulta@mio.test');
  const actor = await ctx.ownerPool.connect();
  let reset;
  try {
    await actor.query('BEGIN');
    await actor.query("SET LOCAL lock_timeout='2s'");
    await actor.query("SELECT id FROM users WHERE id='TEST-consulta' FOR UPDATE");
    reset = ctx.request('POST', '/api/auth/reset', { token: value, password: 'ClaveQueNoDebeGuardarse2026!' });
    await waitForBlockedAuth();
    // recover, users.update y otras operaciones bloquean users antes de tokens.
    await actor.query("UPDATE password_tokens SET used_at=now() WHERE user_id='TEST-consulta' AND used_at IS NULL");
    await actor.query('COMMIT');
    const response = await reset;
    assert.equal(response.statusCode, 400, response.body);
    assert.equal(response.json().code, 'INVALID_TOKEN');
  } finally {
    await actor.query('ROLLBACK');
    actor.release();
    await reset;
  }
  const login = await ctx.request('POST', '/api/auth/login', { email: 'consulta@mio.test', password });
  assert.equal(login.statusCode, 200, login.body);
});

test('OTP bloquea el sexto intento, rechaza vencidos y no permite reutilizar un código', async () => {
  await saveSetting(ctx.pool, 'security', { twoFactor: true, idleMinutes: 30 });
  try {
    const exhausted = await challengeFor('contenido@mio.test');
    for (let attempt = 0; attempt < 5; attempt++) {
      const response = await ctx.request('POST', '/api/auth/verify', { challenge: exhausted.challenge, code: '000000' });
      assert.equal(response.statusCode, 401, response.body);
    }
    assert.equal((await ctx.request('POST', '/api/auth/verify', exhausted)).statusCode, 401);
    assert.equal((await ctx.ownerPool.query("SELECT attempts FROM login_challenges WHERE user_id='TEST-contenido'")).rows[0].attempts, 5);

    const expired = await challengeFor('contenido@mio.test');
    await ctx.ownerPool.query("UPDATE login_challenges SET expires_at=now()-interval '1 second' WHERE user_id='TEST-contenido'");
    assert.equal((await ctx.request('POST', '/api/auth/verify', expired)).statusCode, 401);

    const fresh = await challengeFor('contenido@mio.test');
    const verified = await ctx.request('POST', '/api/auth/verify', fresh);
    assert.equal(verified.statusCode, 200, verified.body);
    assert.ok(cookieOf(verified));
    assert.equal((await ctx.request('POST', '/api/auth/verify', fresh)).statusCode, 401);
  } finally { await saveSetting(ctx.pool, 'security', { twoFactor: false, idleMinutes: 30 }); }
});

test('enlaces de recuperación vencidos no cambian la contraseña ni aceptan reuso', async () => {
  const value = await recover('consulta@mio.test');
  await ctx.ownerPool.query("UPDATE password_tokens SET expires_at=now()-interval '1 second' WHERE user_id='TEST-consulta' AND used_at IS NULL");
  assert.equal((await ctx.request('POST', '/api/auth/reset', { token: value, password: 'CaducadaQueNoDebeGuardarse!' })).statusCode, 400);
  const login = await ctx.request('POST', '/api/auth/login', { email: 'consulta@mio.test', password });
  assert.equal(login.statusCode, 200, login.body);
  const fresh = await recover('consulta@mio.test');
  assert.equal((await ctx.request('POST', '/api/auth/reset', { token: fresh, password: 'NuevaClaveValidaMio2026!' })).statusCode, 204);
  assert.equal((await ctx.request('POST', '/api/auth/reset', { token: fresh, password: 'OtraClaveValidaMio2026!' })).statusCode, 400);
  assert.equal((await ctx.request('GET', '/api/auth/me', undefined, cookieOf(login))).statusCode, 401);
});

test('cambiar el rol invalida sesiones existentes antes de la siguiente operación', async () => {
  const response = await ctx.request('POST', '/api/auth/login', { email: 'recepcion@mio.test', password });
  assert.equal(response.statusCode, 200, response.body);
  const cookie = cookieOf(response);
  const user = response.json();
  const changed = await ctx.request('PUT', `/api/users/${user.id}`, { ...user, role: 'consulta' }, ctx.cookies.admin);
  assert.equal(changed.statusCode, 200, changed.body);
  assert.equal((await ctx.request('GET', '/api/auth/me', undefined, cookie)).statusCode, 401);
  assert.equal((await ctx.request('POST', '/api/products', {}, cookie)).statusCode, 401);
});
