import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { loadConfig } from '../src/config/env.js';
import { createPool } from '../src/db/pool.js';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/modules/auth.js';
import { migrate } from '../src/db/migrate.js';
import { ROLES } from '../src/lib/schemas.js';
import { addDays, today, weekday } from '../src/lib/dates.js';
import { colombianHolidays } from '../src/lib/holidays.js';

export const origin = 'http://localhost:5173';
export const password = 'PruebasMio2026!';
export const cookieOf = (res, name = 'mio-sid') => res.cookies.filter((c) => c.name === name).map((c) => `${c.name}=${c.value}`).join('; ');

/** Fecha (AAAA-MM-DD) del día de la semana pedido (0 domingo … 6 sábado), al menos 10 días adelante, sin festivos. */
export function futureDate(day, weeksAhead = 0) {
  let date = addDays(today(), 10 + 7 * weeksAhead);
  while (weekday(date) !== day) date = addDays(date, 1);
  while (colombianHolidays(Number(date.slice(0, 4))).includes(date)) date = addDays(date, 7);
  return date;
}

/** BD efímera independiente por archivo de pruebas. Usa el rol real de la API. */
export async function createTestContext(label = 'review', { env, messaging } = {}) {
  if (!process.env.DATABASE_ADMIN_URL || !process.env.DATABASE_URL) throw new Error('Configura las URL de PostgreSQL para las pruebas.');
  const databaseName = `mio_test_${label}_${process.pid}_${Date.now()}`;
  const ownerUrl = new URL(process.env.DATABASE_ADMIN_URL);
  const admin = new pg.Client({ connectionString: ownerUrl.href });
  await admin.connect();
  let app, pool, ownerPool, uploadDir, created = false;
  const close = async () => {
    await app?.close();
    await pool?.end();
    await ownerPool?.end();
    if (created) await admin.query(`DROP DATABASE ${databaseName} WITH (FORCE)`);
    await admin.end();
    if (uploadDir && path.resolve(path.dirname(uploadDir)) === path.resolve(os.tmpdir()) && path.basename(uploadDir).startsWith('mio-api-tests-')) await fs.rm(uploadDir, { recursive: true });
  };
  try {
    await admin.query(`CREATE DATABASE ${databaseName}`);
    created = true;
    ownerUrl.pathname = `/${databaseName}`;
    ownerPool = createPool(ownerUrl.href);
    const sql = await fs.readFile(new URL('../docker-mio/init.sql', import.meta.url), 'utf8');
    await ownerPool.query(sql.split('-- @section schema')[1]);
    await migrate(ownerUrl.href, { info() {} });
    // init.sql normalmente crea estos permisos mediante psql; las pruebas ejecutan el SQL de esquema con pg.
    await admin.query(`REVOKE ALL ON DATABASE ${databaseName} FROM PUBLIC`);
    await admin.query(`GRANT CONNECT ON DATABASE ${databaseName} TO mio_app`);
    await ownerPool.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC; GRANT USAGE ON SCHEMA public TO mio_app; GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO mio_app; GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO mio_app');
    await ownerPool.query('REVOKE UPDATE,DELETE,TRUNCATE ON audit_log FROM mio_app; REVOKE INSERT,UPDATE,DELETE,TRUNCATE ON schema_migrations FROM mio_app');
    const appUrl = new URL(process.env.DATABASE_URL);
    appUrl.pathname = `/${databaseName}`;
    pool = createPool(appUrl.href);
    const passwordHash = await hashPassword(password);
    // init.sql trae los usuarios del contenido inicial sin contraseña; las pruebas usan los suyos.
    await ownerPool.query('DELETE FROM users');
    for (const role of ROLES) await ownerPool.query('INSERT INTO users(id,name,email,role,password_hash,owner) VALUES ($1,$2,$3,$4,$5,$6)', [`TEST-${role}`, `Prueba ${role}`, `${role}@mio.test`, role, passwordHash, role === 'admin']);
    uploadDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mio-api-tests-'));
    const config = loadConfig({ ...process.env, NODE_ENV: 'test', DATABASE_URL: appUrl.href, DATABASE_ADMIN_URL: ownerUrl.href, UPLOAD_DIR: uploadDir, MAIL_WORKER_ENABLED: 'false', EVENTS_ENABLED: 'false', SMTP_HOST: '127.0.0.1', LOG_LEVEL: 'silent', ...env });
    app = await buildApp({ config, pool, messaging });
    await app.ready();
    let number = 0;
    const request = (method, url, payload, cookie, headers = {}) => app.inject({ method, url, payload, remoteAddress: `127.0.0.${(++number % 200) + 1}`, headers: { origin, ...(cookie ? { cookie } : {}), ...headers } });
    const cookies = {};
    for (const role of ROLES) {
      const res = await request('POST', '/api/auth/login', { email: `${role}@mio.test`, password });
      if (res.statusCode !== 200) throw new Error(`No se pudo preparar el rol ${role}: ${res.body}`);
      cookies[role] = cookieOf(res);
    }
    return { app, pool, ownerPool, config, request, cookies, close, bootstrap: async (role = 'admin') => (await request('GET', '/api/bootstrap', undefined, cookies[role])).json() };
  } catch (err) { await close(); throw err; }
}
