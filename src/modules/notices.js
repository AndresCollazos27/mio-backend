import { transaction } from '../db/pool.js';
import { audit, emailSchema, parse, saveSetting, settings, z } from '../lib/core.js';
import { hour, longDay } from '../lib/dates.js';
import { settingSchemas } from '../lib/schemas.js';
import { addAlert } from './alerts.js';
import { stamp } from './appointment-view.js';
import { publish } from './events.js';

export const REMINDER_STATUSES = ['pendiente', 'confirmada', 'reprogramada'];
const NOTIFY_TEAM = { nueva: 'onNew', cambio: 'onChange', cancelada: 'onCancel' };
const TEAM_WHATSAPP = { nueva: 'equipoNueva', cambio: 'equipoCambio', cancelada: 'equipoCancelada' };
export const teamWhatsAppKey = (kind) => TEAM_WHATSAPP[kind];
export const appointmentTime = (a) => Date.parse(`${a.date}T${a.start.slice(0, 5)}:00-05:00`);

export function normalizeWhatsApp(value) {
  const digits = String(value ?? '').replace(/\D/g, '');
  const mobile = digits.length === 12 && digits.startsWith('57') ? digits.slice(2) : digits;
  return /^3\d{9}$/.test(mobile) ? `57${mobile}` : null;
}

export function pickChannel(appointment, config) {
  const email = emailSchema.safeParse(appointment.patient.email);
  const recipients = { whatsapp: normalizeWhatsApp(appointment.patient.phone), email: email.success ? email.data : null };
  const preferred = appointment.channel;
  const alternate = preferred === 'email' ? 'whatsapp' : 'email';
  for (const channel of [preferred, alternate]) {
    if (config.channels[channel] && recipients[channel]) return { channel, recipient: recipients[channel] };
  }
  return { skip: config.channels.email || config.channels.whatsapp ? 'No hay un contacto válido para los canales activos.' : 'Los canales de avisos están apagados.' };
}

export function renderTemplate(text = '', values) {
  return text.replace(/\{([a-z]+)\}/g, (token, key) => Object.hasOwn(values, key) ? values[key] : token)
    .replace(/\b([ap])\. m\.\./g, '$1. m.');
}

export function noticeValues(appointment, { service, specialist, contact }) {
  return {
    paciente: appointment.patient.firstName,
    servicio: service?.name || '',
    especialista: specialist ? [specialist.title, specialist.name].filter(Boolean).join(' ') : 'el equipo MÍO',
    fecha: longDay(appointment.date, false).toLowerCase(),
    hora: hour(appointment.start),
    codigo: appointment.code,
    sede: [contact?.sede || 'la sede de MÍO', contact?.address].filter(Boolean).join(', '),
  };
}

async function enqueue(db, appointmentId, kind, { audience = 'paciente', channel = null, recipient = '', skip = null, sendAfter = null } = {}) {
  await db.query(
    `INSERT INTO notices(appointment_id,audience,kind,channel,recipient,status,last_error,send_after)
     VALUES ($1,$2,$3,$4,$5,$6,$7,COALESCE($8,now()))`,
    [appointmentId, audience, kind, channel, recipient, skip ? 'omitido' : 'pendiente', skip, sendAfter],
  );
}

async function omitPending(db, appointmentId, kinds) {
  await db.query(
    `UPDATE notices SET status='omitido', last_error='La cita cambió.', updated_at=now()
     WHERE appointment_id=$1 AND kind=ANY($2::text[]) AND status IN ('pendiente','enviando')`,
    [appointmentId, kinds],
  );
}

export async function syncReminder(db, appointment, reminderHours, now = Date.now(), { replace = false, channel, recipient } = {}) {
  const active = REMINDER_STATUSES.includes(appointment.status);
  if (replace || !active) await omitPending(db, appointment.id, ['recordatorio']);
  if (!active) return;
  const at = appointmentTime(appointment) - reminderHours * 3_600_000;
  if (at <= now) return;
  if (!replace) {
    const { rowCount } = await db.query(
      `SELECT 1 FROM notices WHERE appointment_id=$1 AND kind='recordatorio'
       AND status IN ('pendiente','enviando','enviado','simulado') LIMIT 1`,
      [appointment.id],
    );
    if (rowCount) return;
  }
  await enqueue(db, appointment.id, 'recordatorio', { channel, recipient, sendAfter: new Date(at) });
}

async function recomputeReminders(db, hours) {
  await db.query(
    `WITH reminders AS (
       SELECT id, status=ANY($2::text[]) AS active,
              ((date + start) AT TIME ZONE 'America/Bogota') - make_interval(hours => $1) AS next_at
       FROM appointments
     )
     UPDATE notices n SET send_after=a.next_at,
       status=CASE WHEN a.active AND a.next_at > now() THEN 'pendiente' ELSE 'omitido' END,
       last_error=CASE WHEN a.active AND a.next_at > now() THEN NULL ELSE 'La nueva hora del recordatorio ya pasó o la cita dejó de estar activa.' END,
       updated_at=now()
     FROM reminders a WHERE n.appointment_id=a.id AND n.kind='recordatorio' AND n.status='pendiente'`,
    [hours, REMINDER_STATUSES],
  );
}

const TEAM_ALERT_TITLE = { cambio: 'Cita reprogramada', cancelada: 'Cita cancelada' };

export async function queueAppointmentNotices(db, appointment, event, { notify = false, previous } = {}) {
  const config = (await db.query("SELECT data FROM settings WHERE key='notifications' FOR SHARE")).rows[0]?.data;
  const moved = previous && ['serviceId', 'specialistId', 'date', 'start'].some((key) => previous[key] !== appointment[key]);
  const cancelled = event === 'cancelada';
  const created = event === 'creada';
  const changed = event === 'reprogramada' || moved;
  const teamKind = created ? 'nueva' : cancelled ? 'cancelada' : changed ? 'cambio' : null;

  if (changed || cancelled) await omitPending(db, appointment.id, ['reserva', 'confirmada', 'reprogramada', 'nueva', 'cambio']);
  if (config) {
    const delivery = pickChannel(appointment, config);
    let patientKind = null;
    if (cancelled) patientKind = 'cancelada';
    else if (changed) patientKind = 'reprogramada';
    else if (event === 'confirmada' || (created && appointment.status === 'confirmada')) patientKind = 'confirmada';
    else if (created) patientKind = 'reserva';
    if (notify && patientKind) await enqueue(db, appointment.id, patientKind, delivery);
    if (teamKind && config.team[NOTIFY_TEAM[teamKind]]) {
      if (config.channels.email && config.team.email) await enqueue(db, appointment.id, teamKind, { audience: 'equipo', channel: 'email', recipient: config.team.email });
      const whatsapp = normalizeWhatsApp(config.team.whatsapp);
      if (config.channels.whatsapp && whatsapp && config.whatsapp[teamWhatsAppKey(teamKind)]) {
        await enqueue(db, appointment.id, teamKind, { audience: 'equipo', channel: 'whatsapp', recipient: whatsapp });
      }
    }
    const { channel, recipient } = delivery;
    await syncReminder(db, appointment, config.reminderHours, Date.now(), { replace: Boolean(changed), channel, recipient });
  }

  if (changed || cancelled || (created && ['web', 'sitio-paula'].includes(appointment.source))) {
    const title = TEAM_ALERT_TITLE[teamKind] || (appointment.source === 'sitio-paula' ? 'Nueva cita desde el sitio de la Dra. Paula' : 'Nueva cita agendada en línea');
    await addAlert(db, {
      type: changed ? 'reprogramada' : teamKind,
      title,
      body: `${appointment.code} · ${longDay(appointment.date, false)} · ${hour(appointment.start)}`,
      appointmentId: appointment.id,
    });
  }
}

export async function noticeLog(db, limit = 400, { appointmentId = null, patientId = null } = {}) {
  const { rows } = await db.query(
    `SELECT n.*, CASE WHEN n.status='pendiente' AND n.send_after > now() THEN 'programado'
                      WHEN n.status='enviando' THEN 'pendiente' ELSE n.status END AS display_status
     FROM notices n WHERE ($2::text IS NULL OR n.appointment_id=$2)
       AND ($3::text IS NULL OR EXISTS (SELECT 1 FROM appointments a WHERE a.id=n.appointment_id AND a.patient_id=$3))
     ORDER BY n.created_at DESC, n.id DESC LIMIT $1`,
    [limit, appointmentId, patientId],
  );
  return rows.map((row) => ({
    id: row.id,
    at: stamp(row.sent_at || (row.display_status === 'programado' ? row.send_after : row.updated_at)),
    to: row.audience,
    channel: row.channel,
    type: row.kind,
    appointmentId: row.appointment_id,
    recipient: row.recipient,
    text: row.body,
    status: row.display_status,
    lastError: row.last_error,
  }));
}

export async function notificationRoutes(app) {
  const staff = app.requireRoles('admin', 'recepcion', 'consulta');
  const filterId = z.string().min(1).max(100).optional();
  app.get('/api/notices', { preHandler: staff }, (req) => {
    const filters = parse(z.object({ appointmentId: filterId, patientId: filterId }), req.query);
    return noticeLog(app.pg, 400, filters);
  });

  app.get('/api/notification-settings', { preHandler: staff }, () => settings(app.pg, 'notifications'));

  app.put('/api/notification-settings', { preHandler: app.requireRoles('admin') }, (req) => {
    const value = parse(settingSchemas.notifications, req.body);
    return transaction(app.pg, async (db) => {
      const previous = await settings(db, 'notifications', true);
      await saveSetting(db, 'notifications', value);
      if (previous?.reminderHours !== value.reminderHours) await recomputeReminders(db, value.reminderHours);
      await audit(db, req.user, 'notifications.update');
      await publish(db, ['notificationSettings', 'notices']);
      return value;
    });
  });
}
