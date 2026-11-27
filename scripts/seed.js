import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createPool, transaction } from '../src/db/pool.js';
import { collections, writeCatalog } from '../src/modules/catalog.js';
import { saveSetting, parse } from '../src/lib/core.js';
import { catalogSchemas, settingSchemas } from '../src/lib/schemas.js';

export async function seed(pool, config) {
  const seedData = JSON.parse(await fs.readFile(new URL('../data/initial.json', import.meta.url), 'utf8'));
  return transaction(pool, async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(731107)');
    if ((await db.query("SELECT 1 FROM settings WHERE key='content'")).rowCount) { console.log('El contenido ya está sembrado; se conservan tus cambios.'); return; }
    for (const key of Object.keys(collections)) {
      for (let i = 0; i < seedData[key].length; i++) {
        const item = parse(catalogSchemas[key], seedData[key][i]);
        await writeCatalog(db, key, item);
        await db.query(`UPDATE ${collections[key].table} SET position=$2 WHERE id=$1`, [item.id, i]);
      }
    }
    seedData.store.payment = { mode: config.PAYMENT_MODE === 'local' ? 'local' : 'deshabilitado', methods: config.PAYMENT_MODE === 'local' ? 'Pago local de prueba · sin cobros reales' : 'Pendiente de configuración', webhook: '', lastEvent: null };
    for (const key of ['content','contact','seo','store']) await saveSetting(db, key, parse(settingSchemas[key], seedData[key]));
    console.log('Contenido inicial de MIO cargado. No se importaron pedidos ni contraseñas de demostración.');
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { loadConfig } = await import('../src/config/env.js');
  const config = loadConfig();
  const pool = createPool(config.DATABASE_ADMIN_URL || config.DATABASE_URL);
  try { await seed(pool, config); } finally { await pool.end(); }
}
