import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createPool, transaction } from '../src/db/pool.js';
import { collections, writeCatalog } from '../src/modules/catalog.js';
import { saveSetting, parse } from '../src/lib/core.js';
import { catalogSchemas, seedUserSchema, settingSchemas } from '../src/lib/schemas.js';

/** Carga data/initial.json en una base vacía o añade los ajustes de reservas que falten. */
export async function seed(pool) {
  const seedData = JSON.parse(await fs.readFile(new URL('../data/initial.json', import.meta.url), 'utf8'));
  return transaction(pool, async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(731107)');
    if ((await db.query("SELECT 1 FROM settings WHERE key='content'")).rowCount) {
      for (const key of ['agenda', 'notifications', 'integrations']) {
        await db.query('INSERT INTO settings(key,data) VALUES ($1,$2) ON CONFLICT DO NOTHING', [key, JSON.stringify(parse(settingSchemas[key], seedData[key]))]);
      }
      console.log('El contenido ya está sembrado; se conservan tus cambios.');
      return;
    }
    for (const key of Object.keys(collections)) {
      for (let i = 0; i < seedData[key].length; i++) {
        const item = parse(catalogSchemas[key], seedData[key][i]);
        await writeCatalog(db, key, item);
        await db.query(`UPDATE ${collections[key].table} SET position=$2 WHERE id=$1`, [item.id, i]);
      }
    }
    for (const key of ['content','contact','seo','store','agenda','notifications','integrations']) await saveSetting(db, key, parse(settingSchemas[key], seedData[key]));
    for (const user of seedData.users) {
      const u = parse(seedUserSchema, user);
      await db.query('INSERT INTO users(id,name,email,role,active,owner) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING', [u.id, u.name, u.email, u.role, u.active, u.owner]);
    }
    console.log('Contenido inicial de MÍO cargado. Los usuarios quedan sin contraseña.');
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { loadConfig } = await import('../src/config/env.js');
  const config = loadConfig();
  const pool = createPool(config.DATABASE_ADMIN_URL || config.DATABASE_URL);
  try { await seed(pool); } finally { await pool.end(); }
}
