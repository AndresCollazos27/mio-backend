import { loadConfig } from './config/env.js';
import { createPool } from './db/pool.js';
import { buildApp } from './app.js';
process.env.TZ = 'America/Bogota';
const config = loadConfig();
const pool = createPool(config.DATABASE_URL);
const app = await buildApp({ config, pool });
let closing = false;
const shutdown = async () => { if (closing) return; closing = true; try { await app.close(); } finally { await pool.end(); } };
const stop = () => { void shutdown().catch((err) => { app.log.error({ err }, 'No se pudo cerrar la API'); process.exitCode = 1; }); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
try {
  await pool.query('SELECT 1 FROM settings LIMIT 1');
  await app.listen({ host: config.HOST, port: config.PORT });
} catch (err) { app.log.error(err); await shutdown(); process.exitCode = 1; }
