import nodemailer from 'nodemailer';
import { transaction } from '../db/pool.js';

const REDACTED_BODY = '[Contenido sensible eliminado.]';
export const enqueueMail = (db, to, subject, body, { sensitive = false } = {}) => db.query('INSERT INTO message_outbox(recipient,subject,body,sensitive) VALUES ($1,$2,$3,$4)', [to, subject, body, sensitive]);

export function createSmtpTransport(config) {
  return config.SMTP_HOST ? nodemailer.createTransport({
    host: config.SMTP_HOST, port: config.SMTP_PORT, secure: config.SMTP_SECURE,
    auth: config.SMTP_USER ? { user: config.SMTP_USER, pass: config.SMTP_PASS } : undefined,
    connectionTimeout: 5000, greetingTimeout: 5000, socketTimeout: 10000,
  }) : null;
}

export function createMailWorker(app) {
  const config = app.config;
  const transport = createSmtpTransport(config);
  let timer;
  let running;
  let stopping = false;
  async function deliver() {
    if (!transport || stopping) return;
    for (let i = 0; i < 20 && !stopping; i++) {
      const processed = await transaction(app.pg, async (db) => {
        const { rows } = await db.query('SELECT * FROM message_outbox WHERE sent_at IS NULL AND attempts < 8 AND next_attempt_at <= now() ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED');
        if (!rows.length) return false;
        const mail = rows[0];
        try {
          await transport.sendMail({ from: config.MAIL_FROM, to: mail.recipient, subject: mail.subject, text: mail.body, messageId: `<mio-${mail.id}@mio.local>` });
          await db.query('UPDATE message_outbox SET sent_at=now(),last_error=NULL,body=CASE WHEN sensitive THEN $2 ELSE body END WHERE id=$1', [mail.id, REDACTED_BODY]);
        } catch (err) {
          // El cuerpo sigue disponible mientras queden reintentos. Al llegar
          // al último intento se retira el enlace o código del historial.
          await db.query("UPDATE message_outbox SET attempts=attempts+1,last_error=$2,next_attempt_at=now()+make_interval(secs=>LEAST(3600,30*power(2,attempts))::int),body=CASE WHEN sensitive AND attempts+1>=8 THEN $3 ELSE body END WHERE id=$1", [mail.id, String(err.code || 'SMTP_ERROR'), REDACTED_BODY]);
          app.log.warn({ code: err.code }, 'Correo pendiente de reintento');
        }
        return true;
      });
      if (!processed) break;
    }
  }
  async function tick() {
    if (running) return;
    running = deliver().catch((err) => app.log.error({ err }, 'Error del trabajador de correo'));
    await running;
    running = null;
  }
  return {
    start() { if (!config.MAIL_WORKER_ENABLED || !transport) return; timer = setInterval(tick, 2000); timer.unref(); void tick(); },
    async stop() { stopping = true; clearInterval(timer); await running; transport?.close(); },
    flush: tick,
  };
}
