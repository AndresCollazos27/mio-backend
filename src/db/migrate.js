import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import pg from 'pg';

export async function migrate(connectionString, log = console) {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    await client.query('SELECT pg_advisory_lock(731106)');
    const dir = new URL('../../docker-mio/migrations/', import.meta.url);
    const files = (await fs.readdir(dir)).filter((f) => /^\d{3}_[\w-]+\.sql$/.test(f)).sort();
    const applied = new Set((await client.query('SELECT version FROM schema_migrations')).rows.map((r) => r.version));
    for (const file of files) {
      const version = file.replace(/\.sql$/, '');
      if (applied.has(version)) continue;
      await client.query('BEGIN');
      try {
        await client.query(await fs.readFile(new URL(file, dir), 'utf8'));
        await client.query('INSERT INTO schema_migrations(version) VALUES ($1)', [version]);
        await client.query('COMMIT');
        log.info(`Aplicada: ${version}`);
      } catch (err) { await client.query('ROLLBACK'); throw err; }
    }
    log.info('Base de datos al día.');
  } finally { await client.end(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.env.DATABASE_ADMIN_URL) throw new Error('Falta DATABASE_ADMIN_URL.');
  await migrate(process.env.DATABASE_ADMIN_URL);
}
