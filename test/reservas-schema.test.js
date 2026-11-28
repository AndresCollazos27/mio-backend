import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import pg from 'pg';
import { migrate } from '../src/db/migrate.js';
import { settingSchemas } from '../src/lib/schemas.js';

// Commit anterior a las reservas: sirve para comprobar que la migración actualiza una base existente.
const BEFORE_RESERVATIONS = 'a1e5367';
const RESERVATION_TABLES = ['appointments', 'notices', 'patients', 'staff_alerts'];

function oldInitSql() {
  try {
    return execFileSync('git', ['show', `${BEFORE_RESERVATIONS}:docker-mio/init.sql`], { cwd: new URL('..', import.meta.url), encoding: 'utf8', maxBuffer: 20e6, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch { return null; }
}

/** Base temporal creada con el SQL indicado (sección schema en adelante), como un volumen nuevo de Docker. */
async function withDatabase(label, sql, fn) {
  const adminUrl = new URL(process.env.DATABASE_ADMIN_URL);
  const name = `mio_test_${label}_${process.pid}_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl.href });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(adminUrl.href);
    url.pathname = `/${name}`;
    const db = new pg.Client({ connectionString: url.href });
    await db.connect();
    try {
      await db.query(sql.split('-- @section schema')[1]);
      await fn(db, url.href);
    } finally { await db.end(); }
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
  }
}

const tablesOf = async (db) => (await db.query("SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name = ANY($1) ORDER BY table_name", [RESERVATION_TABLES])).rows.map((r) => r.table_name);
const setting = async (db, key) => (await db.query('SELECT data FROM settings WHERE key=$1', [key])).rows[0]?.data;

test('init.sql crea las tablas de reservas y siembra agenda, avisos e integración', async () => {
  const sql = await fs.readFile(new URL('../docker-mio/init.sql', import.meta.url), 'utf8');
  await withDatabase('reservas', sql, async (db, url) => {
    assert.deepEqual(await tablesOf(db), RESERVATION_TABLES);
    const agenda = await setting(db, 'agenda');
    const notifications = await setting(db, 'notifications');
    const integrations = await setting(db, 'integrations');
    assert.equal(agenda.services['SV-1013'].online, true);
    assert.equal(agenda.settings.closeOnHolidays, true);
    assert.equal(notifications.team.email, 'administracion@consultoriomio.com');
    assert.equal(notifications.channels.sms, undefined);
    assert.deepEqual(integrations.paula, { active: true, serviceId: 'SV-1013', specialistId: 'SP-1' });
    for (const [key, value] of [['agenda', agenda], ['notifications', notifications], ['integrations', integrations]]) {
      assert.ok(settingSchemas[key].safeParse(value).success, `${key} no cumple su esquema`);
    }
    await migrate(url, { info() {} });
    await migrate(url, { info() {} });
    assert.deepEqual(await tablesOf(db), RESERVATION_TABLES);
  });
});

test('una base anterior a las reservas queda igual tras migrar', { skip: oldInitSql() ? false : 'sin el commit anterior en el historial' }, async () => {
  await withDatabase('reservas_mig', oldInitSql(), async (db, url) => {
    assert.deepEqual(await tablesOf(db), []);
    await migrate(url, { info() {} });
    assert.deepEqual(await tablesOf(db), RESERVATION_TABLES);
    const columns = (await db.query("SELECT column_name FROM information_schema.columns WHERE table_name='patients' AND column_name='previous_contacts'")).rowCount;
    assert.equal(columns, 1);
    await db.query("INSERT INTO settings(key,data) VALUES ('agenda','{}')");
  });
});
