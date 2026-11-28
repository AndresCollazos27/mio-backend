import { transaction } from '../db/pool.js';
import { audit, fail, parse, z } from '../lib/core.js';
import { stamp } from './appointment-view.js';
import { publish } from './events.js';

function alertView(row) {
  return {
    id: row.id,
    type: row.type,
    title: row.title,
    body: row.body,
    appointmentId: row.appointment_id,
    read: row.read,
    createdAt: stamp(row.created_at),
  };
}

export async function addAlert(db, { type, title, body = '', appointmentId = null, dedupeKey = null }) {
  const { rows } = await db.query(
    `INSERT INTO staff_alerts(type,title,body,appointment_id,dedupe_key) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (dedupe_key) DO NOTHING RETURNING *`,
    [type, title, body, appointmentId, dedupeKey],
  );
  return rows[0] ? alertView(rows[0]) : null;
}

export async function listAlerts(db, limit = 200) {
  const { rows } = await db.query(
    `SELECT * FROM staff_alerts WHERE NOT read OR id IN (
       SELECT id FROM staff_alerts ORDER BY created_at DESC, id DESC LIMIT $1
     ) ORDER BY created_at DESC, id DESC`,
    [limit],
  );
  return { items: rows.map(alertView), unread: rows.filter((row) => !row.read).length };
}

const alertId = z.string().refine((value) => /^[1-9]\d{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n);

export async function alertRoutes(app) {
  const staff = app.requireRoles('admin', 'recepcion', 'consulta');
  app.get('/api/alerts', { preHandler: staff }, () => listAlerts(app.pg));

  app.post('/api/alerts/:id/read', { preHandler: staff }, (req) => {
    const id = parse(alertId, req.params.id);
    return transaction(app.pg, async (db) => {
      const result = await db.query('UPDATE staff_alerts SET read=true WHERE id=$1', [id]);
      if (!result.rowCount) fail(404, 'No encontramos el aviso.', 'NOT_FOUND');
      await audit(db, req.user, 'alerts.read', id);
      await publish(db, ['alerts']);
      return listAlerts(db);
    });
  });

  app.post('/api/alerts/read-all', { preHandler: staff }, (req) => transaction(app.pg, async (db) => {
    const result = await db.query('UPDATE staff_alerts SET read=true WHERE NOT read');
    if (result.rowCount) {
      await audit(db, req.user, 'alerts.readAll');
      await publish(db, ['alerts']);
    }
    return listAlerts(db);
  }));
}
