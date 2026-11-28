import { transaction } from '../db/pool.js';
import { audit, emailSchema, fail, parse, settings, z } from '../lib/core.js';
import { addDays, hour, longDay } from '../lib/dates.js';
import { NOTICE_KINDS } from '../lib/schemas.js';
import { addAlert } from './alerts.js';
import { APPOINTMENT_SELECT, appointmentView } from './appointment-view.js';
import { emailHtml, locationName } from './email-layout.js';
import { appointmentTime, normalizeWhatsApp, noticeValues, pickChannel, renderTemplate, teamWhatsAppKey } from './notices.js';

const BATCH = 20;
const MAX_ATTEMPTS = 5;
const BACKOFF_MINUTES = [1, 5, 15, 60];
const STALLED_MS = 10 * 60_000;
const ACTIVE = ['pendiente', 'confirmada', 'reprogramada'];
const TEAM_FLAGS = { nueva: 'onNew', cambio: 'onChange', cancelada: 'onCancel' };
const TEAM_TITLES = { nueva: 'Nueva cita en MÍO', cambio: 'Cambio en una cita de MÍO', cancelada: 'Cita cancelada en MÍO' };
// Orden posicional para las tres plantillas de equipo aprobadas en Meta.
const TEAM_TEMPLATE = '{paciente} · {servicio} · {fecha} · {hora} · {codigo}';
const SUBJECTS = {
  reserva: 'Recibimos tu reserva en MÍO', confirmada: 'Tu cita en MÍO está confirmada',
  recordatorio: 'Recordatorio de tu cita en MÍO', reprogramada: 'Tu cita en MÍO cambió de horario',
  cancelada: 'Tu cita en MÍO fue cancelada',
};
const bogotaTime = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
});
const noPublish = async () => {};

export function whatsappParams(text, values) {
  const variables = new Map();
  for (const match of String(text).matchAll(/\{([^{}\s]+)\}/g)) {
    const key = match[1];
    if (variables.has(key) || !Object.hasOwn(values, key)) continue;
    const value = String(values[key] ?? '');
    const next = text[match.index + match[0].length];
    variables.set(key, next === '.' && value.endsWith('.') ? value.slice(0, -1) : value);
  }
  return [...variables.values()];
}

function configuredTemplate(config, kind, team) {
  return team
    ? { text: TEAM_TEMPLATE, subject: TEAM_TITLES[kind], template: config.whatsapp[teamWhatsAppKey(kind)] }
    : { text: config.templates[kind], subject: config.subjects[kind] || SUBJECTS[kind], template: config.whatsapp[kind] };
}

function destination(appointment, notice, config, messaging, template) {
  if (notice.audience === 'paciente') {
    if (template || messaging.whatsapp.kind !== 'meta' || !config.channels.whatsapp) return pickChannel(appointment, config);
    const other = pickChannel(appointment, { ...config, channels: { ...config.channels, whatsapp: false } });
    return other.skip && normalizeWhatsApp(appointment.patient.phone)
      ? { skip: 'La plantilla de WhatsApp aún no está configurada.' } : other;
  }
  if (!config.team[TEAM_FLAGS[notice.kind]] || !config.channels[notice.channel]) return { skip: 'Los avisos al equipo están desactivados para este canal.' };
  const recipient = notice.channel === 'email' ? config.team.email : template && normalizeWhatsApp(config.team.whatsapp);
  return recipient ? { channel: notice.channel, recipient } : { skip: 'El canal del equipo no está configurado.' };
}

function canSend(appointment, kind, now) {
  if (kind === 'cancelada') return appointment.status === 'cancelada' ? null : 'La cita ya no está cancelada.';
  if (!ACTIVE.includes(appointment.status) || (kind === 'reserva' && appointment.status !== 'pendiente')) return 'El estado de la cita cambió.';
  return appointmentTime(appointment) <= now ? 'La cita ya pasó.' : null;
}

function emailMessage({ subject, text, values, appointment, contact }) {
  const details = appointment && [values.servicio, values.especialista, values.fecha, values.hora, values.codigo].filter(Boolean).join('\n');
  return {
    subject,
    text: [text, details, `MÍO\n${locationName(contact)}`].filter(Boolean).join('\n\n'),
    html: emailHtml({ title: subject, text, values, appointment, contact }),
  };
}

function outgoing({ channel, recipient, meta, values, appointment, contact, messageId, test = false }) {
  const text = renderTemplate(meta.text, values);
  if (channel === 'whatsapp') return { body: text, message: { to: recipient, template: meta.template, params: whatsappParams(meta.text, values) } };
  const subject = `${test ? '[Prueba] ' : ''}${renderTemplate(meta.subject, values)}`;
  const email = emailMessage({ subject, text, values, appointment, contact });
  return { body: email.text, message: { to: recipient, ...email, messageId } };
}

function errorCode(error) {
  const code = String(error?.code || '');
  return /^[A-Z][A-Z_0-9]{1,50}$/.test(code) ? code : 'PROVIDER_ERROR';
}

async function claimDue(pool, now, limit) {
  return (await pool.query(`WITH due AS (
    SELECT id FROM notices WHERE status='pendiente' AND send_after<=$1 AND attempts<$3
    ORDER BY send_after,id LIMIT $2 FOR UPDATE SKIP LOCKED
  )
  UPDATE notices n SET status='enviando',attempts=attempts+1,updated_at=$1
  FROM due WHERE n.id=due.id RETURNING n.id,n.appointment_id,n.attempts`, [now, limit, MAX_ATTEMPTS])).rows;
}

async function finish(db, notice, now, { status, error = null, channel = null, recipient = null, body = null, ref = null, next = null }) {
  await db.query(`UPDATE notices SET status=$2,last_error=$3,channel=COALESCE($4,channel),
    recipient=COALESCE($5,recipient),body=COALESCE($6,body),provider_ref=$7,
    send_after=COALESCE($8,send_after),sent_at=CASE WHEN $2 IN ('enviado','simulado') THEN $9 ELSE sent_at END,updated_at=$9
    WHERE id=$1`, [notice.id, status, error, channel, recipient, body, ref, next, now]);
}

async function reportFailure(db, notice, appointment) {
  await addAlert(db, {
    type: 'sistema', title: 'No se pudo enviar un aviso', body: `Revisa el aviso de la cita ${appointment.code}.`,
    appointmentId: appointment.id, dedupeKey: `aviso-fallido:${notice.id}`,
  });
}

async function deliverClaim({ pool, messaging, log, publish = noPublish }, claim, now) {
  await transaction(pool, async (db) => {
    // Todas las mutaciones de citas toman primero la fila de la cita. Durante
    // el envío conservamos ese orden para que no se despache tras un cambio.
    const [row] = (await db.query(`${APPOINTMENT_SELECT} WHERE a.id=$1 FOR UPDATE OF a`, [claim.appointment_id])).rows;
    if (!row) return;
    const [notice] = (await db.query("SELECT * FROM notices WHERE id=$1 AND status='enviando' AND attempts=$2 FOR UPDATE", [claim.id, claim.attempts])).rows;
    if (!notice) return;
    const appointment = appointmentView(row);
    const notifications = await settings(db, 'notifications');
    const meta = configuredTemplate(notifications, notice.kind, notice.audience === 'equipo');
    const dest = destination(appointment, notice, notifications, messaging, meta.template);
    const skip = canSend(appointment, notice.kind, now) || dest.skip;
    if (skip) {
      await finish(db, notice, now, { status: 'omitido', error: skip });
      await publish(db, ['notices'], { appointmentId: appointment.id });
      return;
    }
    const [contact, { rows: [service] }, { rows: [specialist] }] = await Promise.all([
      settings(db, 'contact'),
      db.query('SELECT name FROM services WHERE id=$1', [appointment.serviceId]),
      db.query("SELECT name,data->>'title' AS title FROM specialists WHERE id=$1", [appointment.specialistId]),
    ]);
    const values = noticeValues(appointment, { service, specialist, contact });
    const { body, message } = outgoing({ ...dest, meta, values, appointment, contact, messageId: `<mio-aviso-${notice.id}@mio.local>` });
    const updates = { ...dest, body };
    let alert = false;
    let result;
    try {
      result = await messaging[dest.channel].send(message);
    } catch (err) {
      const code = errorCode(err);
      const failed = notice.attempts >= MAX_ATTEMPTS;
      const next = failed ? null : new Date(now.getTime() + BACKOFF_MINUTES[notice.attempts - 1] * 60_000);
      await finish(db, notice, now, { ...updates, error: code, status: failed ? 'fallido' : 'pendiente', next });
      if (failed) {
        await reportFailure(db, notice, appointment);
        alert = true;
      }
      log?.warn({ noticeId: notice.id, code }, 'El proveedor rechazó el aviso');
    }
    if (result) {
      await finish(db, notice, now, { ...updates, status: result.simulated ? 'simulado' : 'enviado', ref: result.ref });
      if (notice.kind === 'recordatorio') {
        await addAlert(db, {
          type: 'recordatorio', title: result.simulated ? 'Recordatorio simulado' : 'Recordatorio enviado',
          body: `Cita ${appointment.code}`, appointmentId: appointment.id, dedupeKey: `recordatorio:${notice.id}`,
        });
        alert = true;
      }
    }
    await publish(db, alert ? ['notices', 'alerts'] : ['notices'], { appointmentId: appointment.id });
  });
}

export async function processDue(ctx, { limit = BATCH, now = new Date() } = {}) {
  const claimed = await claimDue(ctx.pool, now, limit);
  for (const claim of claimed) await deliverClaim(ctx, claim, now);
  return claimed.length;
}

async function recoverStalled({ pool, publish = noPublish }, now) {
  const cutoff = new Date(now.getTime() - STALLED_MS);
  const stalled = (await pool.query("SELECT id,appointment_id FROM notices WHERE status='enviando' AND updated_at<$1", [cutoff])).rows;
  for (const claim of stalled) {
    await transaction(pool, async (db) => {
      const [appointment] = (await db.query('SELECT id,code FROM appointments WHERE id=$1 FOR UPDATE', [claim.appointment_id])).rows;
      if (!appointment) return;
      const [notice] = (await db.query("SELECT * FROM notices WHERE id=$1 AND status='enviando' AND updated_at<$2 FOR UPDATE", [claim.id, cutoff])).rows;
      if (!notice) return;
      if (notice.kind === 'recordatorio') {
        const replacement = (await db.query("SELECT 1 FROM notices WHERE appointment_id=$1 AND kind='recordatorio' AND status='pendiente' LIMIT 1", [appointment.id])).rowCount;
        if (replacement) {
          await finish(db, notice, now, { status: 'omitido', error: 'El recordatorio fue reemplazado.' });
          await publish(db, ['notices'], { appointmentId: appointment.id });
          return;
        }
      }
      const failed = notice.attempts >= MAX_ATTEMPTS;
      await finish(db, notice, now, { status: failed ? 'fallido' : 'pendiente', error: 'ENVIO_INTERRUMPIDO' });
      if (failed) await reportFailure(db, notice, appointment);
      await publish(db, failed ? ['notices', 'alerts'] : ['notices'], { appointmentId: appointment.id });
    });
  }
}

function bogotaParts(now) {
  return Object.fromEntries(bogotaTime.formatToParts(now).map(({ type, value }) => [type, value]));
}

async function dailySummary({ pool, messaging, log, publish = noPublish }, date) {
  await transaction(pool, async (db) => {
    const config = await settings(db, 'notifications');
    if (!config?.team.dailySummary) return;
    const { rows } = await db.query('SELECT status,count(*)::int AS count FROM appointments WHERE date=$1 AND status=ANY($2) GROUP BY status', [date, ACTIVE]);
    const totals = Object.fromEntries(rows.map(({ status, count }) => [status, count]));
    const count = rows.reduce((total, row) => total + row.count, 0);
    const body = count
      ? `Hoy hay ${count === 1 ? '1 cita' : `${count} citas`}. Confirmadas: ${totals.confirmada || 0}. Pendientes: ${totals.pendiente || 0}. Reprogramadas: ${totals.reprogramada || 0}.`
      : 'Hoy no hay citas agendadas.';
    const title = 'Resumen diario de la agenda';
    const alert = await addAlert(db, { type: 'sistema', title, body, dedupeKey: `resumen:${date}` });
    if (!alert) return;
    if (config.channels.email && config.team.email) {
      const contact = await settings(db, 'contact');
      try {
        await messaging.email.send({
          to: config.team.email, ...emailMessage({ subject: title, text: body, contact }),
          messageId: `<mio-resumen-${date}@mio.local>`,
        });
      } catch (err) {
        log?.warn({ date, code: errorCode(err) }, 'Error al enviar el resumen diario');
      }
    }
    await publish(db, ['alerts']);
  });
}

export async function runScheduled(ctx, now = new Date()) {
  await recoverStalled(ctx, now);
  const { year, month, day, hour } = bogotaParts(now);
  if (Number(hour) >= 7) await dailySummary(ctx, `${year}-${month}-${day}`);
}

export function createNoticeWorker(app, { publish = noPublish } = {}) {
  const ctx = { pool: app.pg, messaging: app.messaging, log: app.log, publish };
  let timer;
  let running;
  let enabled = false;
  let again = false;
  let lastScheduled = 0;
  function schedule(ms) {
    clearTimeout(timer);
    timer = setTimeout(tick, ms);
    timer.unref();
  }
  async function tick() {
    if (!enabled) return;
    running = (async () => {
      if (Date.now() - lastScheduled >= 60_000) {
        await runScheduled(ctx);
        lastScheduled = Date.now();
      }
      while (enabled && await processDue(ctx) === BATCH) { /* sigamos con el siguiente lote */ }
    })().catch((err) => app.log.error({ code: errorCode(err) }, 'Error del trabajador de avisos'));
    await running;
    running = null;
    if (enabled) schedule(again ? 25 : 10_000);
    again = false;
  }
  return {
    start() {
      if (!app.config.MAIL_WORKER_ENABLED || enabled) return;
      enabled = true;
      schedule(25);
    },
    poke() {
      if (!enabled) return;
      if (running) again = true;
      else schedule(25);
    },
    async stop() {
      enabled = false;
      clearTimeout(timer);
      await running;
      await app.messaging.close?.();
    },
  };
}

const testPayload = z.object({
  kind: z.enum(NOTICE_KINDS),
  channel: z.enum(['email', 'whatsapp']),
  to: z.string().trim().min(1).max(254),
}).strict();

export async function noticeTestRoutes(app) {
  app.post('/api/notification-settings/test', {
    preHandler: app.requireRoles('admin'),
    config: { rateLimit: { max: 10, timeWindow: '1 hour' } },
  }, async (req) => {
    const { kind, channel, to } = parse(testPayload, req.body);
    const recipient = channel === 'email' ? emailSchema.safeParse(to).data : normalizeWhatsApp(to);
    if (!recipient) fail(400, 'Escribe un destinatario válido.', 'VALIDATION');
    const [config, contact] = await Promise.all([settings(app.pg, 'notifications'), settings(app.pg, 'contact')]);
    const meta = configuredTemplate(config, kind, false);
    if (channel === 'whatsapp' && app.messaging.whatsapp.kind === 'meta' && !meta.template) {
      fail(400, 'Configura el nombre de la plantilla de WhatsApp antes de enviar la prueba.', 'TEMPLATE_REQUIRED');
    }
    const { year, month, day } = bogotaParts(new Date());
    const appointment = { date: addDays(`${year}-${month}-${day}`, 1), start: '09:30', minutes: 30 };
    const values = {
      paciente: req.user.name, servicio: 'Consulta de oftalmología', especialista: 'Profesional de MÍO',
      fecha: longDay(appointment.date), hora: hour(appointment.start), codigo: 'MIO-PRUEBA', sede: locationName(contact),
    };
    const { message } = outgoing({ channel, recipient, meta, values, appointment, contact, test: true });
    let result;
    try { result = await app.messaging[channel].send(message); }
    catch (err) {
      req.log.warn({ channel, code: errorCode(err) }, 'El proveedor rechazó el aviso de prueba');
      fail(502, 'No se pudo enviar el aviso de prueba.', 'PROVIDER_ERROR');
    }
    await audit(app.pg, req.user, 'notifications.test', `${kind}:${channel}`);
    return { status: result.simulated ? 'simulado' : 'enviado' };
  });
}
