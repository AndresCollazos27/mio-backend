import pg from 'pg';

// Las fechas (DATE) llegan como texto 'AAAA-MM-DD', igual que en el frontend: sin conversión a medianoche UTC.
pg.types.setTypeParser(1082, (value) => value);
export function createPool(connectionString, { onError = (err) => console.error('Conexión PostgreSQL interrumpida:', err.code || 'CONNECTION_ERROR') } = {}) {
  const pool = new pg.Pool({ connectionString, max: 10, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000 });
  // pg elimina los clientes inactivos rotos; escuchar el evento evita que un
  // reinicio de PostgreSQL termine todo el proceso de la API.
  pool.on('error', onError);
  return pool;
}

export async function transaction(pool, fn) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const result = await fn(db);
    await db.query('COMMIT');
    return result;
  } catch (err) {
    await db.query('ROLLBACK');
    throw err;
  } finally { db.release(); }
}
