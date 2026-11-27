import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadConfig } from '../src/config/env.js';

const base = { DATABASE_URL: 'postgres://example:example@127.0.0.1/example' };
const production = { ...base, NODE_ENV: 'production', COOKIE_SECURE: 'true', PAYMENT_MODE: 'disabled', PUBLIC_APP_URL: 'https://mio.test' };

test('configuración local válida normaliza y elimina orígenes repetidos', () => {
  const config = loadConfig({ ...base, ALLOWED_ORIGINS: 'http://localhost:5173/, http://localhost:4173, http://localhost:5173' });
  assert.deepEqual(config.allowedOrigins, ['http://localhost:5173', 'http://localhost:4173']);
  assert.equal(config.PAYMENT_MODE, 'local');
});

test('la configuración local distribuida admite localhost y 127.0.0.1 en desarrollo y preview', () => {
  const example = readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
  const origins = example.match(/^ALLOWED_ORIGINS=(.+)$/m)[1].trim();
  const config = loadConfig({ ...base, ALLOWED_ORIGINS: origins });
  assert.deepEqual(new Set(config.allowedOrigins), new Set(['http://localhost:5173','http://127.0.0.1:5173','http://localhost:4173','http://127.0.0.1:4173']));
  assert.ok(!config.allowedOrigins.includes('http://localhost.evil.test:5173'));
  assert.ok(!config.allowedOrigins.includes('http://127.0.0.1:5174'));
});

test('solo admite esquemas de conexión PostgreSQL', () => {
  for (const key of ['DATABASE_URL', 'DATABASE_ADMIN_URL']) {
    for (const value of ['https://mio.test/database', 'file:///database', 'invalid']) assert.throws(() => loadConfig({ ...base, [key]: value }), /Configuración inválida/);
    for (const value of ['postgres://example:example@localhost/example', 'postgresql://example:example@localhost/example?sslmode=require']) assert.doesNotThrow(() => loadConfig({ ...base, [key]: value }));
  }
});

test('la URL pública no permite enlaces de recuperación mal formados', () => {
  for (const value of ['ftp://mio.test', 'https://user:pass@mio.test', 'https://mio.test/admin', 'https://mio.test?token=1', 'https://mio.test#token=1']) {
    assert.throws(() => loadConfig({ ...base, PUBLIC_APP_URL: value }), /PUBLIC_APP_URL/);
  }
  assert.equal(loadConfig({ ...base, PUBLIC_APP_URL: 'http://localhost:5173/' }).publicAppUrl, 'http://localhost:5173');
});

test('la lista CSRF rechaza orígenes opacos, rutas y credenciales', () => {
  for (const value of ['null', '*', 'https://mio.test/path', 'https://user:pass@mio.test', 'https://mio.test?x=1', 'https://mio.test#x', 'file://mio.test', 'https://mio.test,']) {
    assert.throws(() => loadConfig({ ...base, ALLOWED_ORIGINS: value }), /ALLOWED_ORIGINS/);
  }
});

test('producción exige orígenes HTTPS y mantiene deshabilitado el pago local', () => {
  assert.deepEqual(loadConfig(production).allowedOrigins, ['https://mio.test']);
  assert.equal(loadConfig({ ...production, PUBLIC_APP_URL: 'HTTPS://MIO.TEST/' }).publicAppUrl, 'https://mio.test');
  assert.throws(() => loadConfig({ ...production, ALLOWED_ORIGINS: 'http://mio.test' }), /ALLOWED_ORIGINS/);
  assert.throws(() => loadConfig({ ...production, ALLOWED_ORIGINS: 'null' }), /ALLOWED_ORIGINS/);
  assert.throws(() => loadConfig({ ...production, PAYMENT_MODE: 'local' }), /Producción requiere/);
  assert.throws(() => loadConfig({ ...production, COOKIE_SECURE: 'false' }), /Producción requiere/);
  assert.throws(() => loadConfig({ ...production, PUBLIC_APP_URL: 'http://mio.test' }), /Producción requiere/);
});

test('SMTP usa un puerto entero dentro del rango TCP', () => {
  for (const value of ['-1', '0', '65536', '1025.5', 'no-port']) assert.throws(() => loadConfig({ ...base, SMTP_PORT: value }), /SMTP_PORT/);
  for (const value of ['1', '1025', '65535']) assert.equal(loadConfig({ ...base, SMTP_PORT: value }).SMTP_PORT, Number(value));
});
