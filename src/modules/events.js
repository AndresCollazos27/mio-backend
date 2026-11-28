import pg from 'pg';
import { fail } from '../lib/core.js';
import { findSessionUser } from './auth.js';

const CHANNEL = 'mio_panel_events';

/** PostgreSQL entrega el aviso al confirmar la transacción. */
export function publish(db, resources, { appointmentId } = {}) {
  return db.query('SELECT pg_notify($1,$2)', [CHANNEL, JSON.stringify({ resources, appointmentId })]);
}

export function createEventBus({ connectionString, log }) {
  const subscribers = new Set();
  let client;
  let retry;
  let stopped = false;
  let delay = 1000;

  async function start() {
    if (client || stopped) return;
    const connection = new pg.Client({ connectionString, application_name: 'mio-events', connectionTimeoutMillis: 5000 });
    client = connection;

    function disconnected(error) {
      if (client !== connection) return;
      client = undefined;
      void connection.end().catch(() => {});
      if (!stopped) {
        log.warn({ code: error?.code }, 'Se perdió la conexión de eventos');
        retry = setTimeout(() => { void start(); }, delay);
        retry.unref();
        delay = Math.min(delay * 2, 30_000);
      }
    }

    connection.on('error', disconnected);
    connection.on('end', disconnected);
    connection.on('notification', ({ payload }) => {
      let change;
      try { change = JSON.parse(payload); } catch { return; }
      if (!Array.isArray(change?.resources)) return;
      for (const notify of subscribers) {
        try { notify(change); } catch (error) { log.warn({ code: error?.code }, 'No se pudo entregar un evento'); }
      }
    });
    try {
      await connection.connect();
      await connection.query(`LISTEN ${CHANNEL}`);
      delay = 1000;
    } catch (error) { disconnected(error); }
  }

  return {
    start,
    subscribe(notify) {
      subscribers.add(notify);
      return () => subscribers.delete(notify);
    },
    async stop() {
      stopped = true;
      clearTimeout(retry);
      const connection = client;
      client = undefined;
      subscribers.clear();
      if (connection) await connection.end().catch(() => {});
    },
  };
}

export async function eventRoutes(app) {
  const roles = ['admin', 'recepcion', 'consulta'];
  app.get('/api/admin/events', {
    preHandler: app.requireRoles(...roles), config: { rateLimit: false },
  }, async (req, reply) => {
    if (!app.eventBus) fail(503, 'Las actualizaciones en tiempo real no están disponibles.', 'EVENTS_UNAVAILABLE');
    reply.hijack();
    const response = reply.raw;
    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    });
    response.write('retry: 5000\n\n');

    const unsubscribe = app.eventBus.subscribe((change) => {
      if (!response.write(`event: change\ndata: ${JSON.stringify(change)}\n\n`)) response.end();
    });
    const ping = setInterval(async () => {
      const user = await findSessionUser(app.pg, req.sessionHash).catch(() => null);
      if (response.writableEnded || response.destroyed) return;
      if (!roles.includes(user?.role)) response.end();
      else response.write(': ping\n\n');
    }, 25_000);
    ping.unref();
    response.once('close', () => {
      clearInterval(ping);
      unsubscribe();
    });
  });
}
