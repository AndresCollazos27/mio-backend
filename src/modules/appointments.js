// Citas: crear, editar, cambiar de estado y reprogramar sin doble reserva.
// Concurrencia: bloqueo transaccional por especialista y día (la sede cuenta como un especialista más).
import { audit, fail, id, parse, z } from '../lib/core.js';
import { hhmm, isoDate } from '../lib/schemas.js';
import { pickProvider, providersFor, SEDE, serviceConfig, slotsAny, slotsFor } from '../lib/availability.js';
import { hour, shortDay } from '../lib/dates.js';
import { listCollection } from './catalog.js';
import { patientInput, resolvePatient } from './patients.js';
import { APPOINTMENT_SELECT, appointmentView, stamp } from './appointment-view.js';
import { publish } from './events.js';
import { queueAppointmentNotices } from './notices.js';

export const SLOT_TAKEN = 'Ese horario acaba de ocuparse. Elige otro, por favor.';
const CANCELLED = 'La cita está cancelada. Agenda una nueva si el paciente la necesita.';
/** Textos del historial (los mismos del modo demo del panel). */
const STATUS_TEXT = { confirmada: 'Cita confirmada por el consultorio', atendida: 'Marcada como atendida', 'no-asistio': 'Marcada como no asistida', cancelada: 'Cita cancelada', pendiente: 'Cita marcada como pendiente' };

const ref = z.string().min(1).max(100);
const patientWithVisit = patientInput.extend({ firstTime: z.boolean().default(false) });
export const appointmentInput = z.object({
  serviceId: ref,
  specialistId: z.string().max(100).nullable().optional(),
  date: isoDate,
  start: hhmm,
  patient: patientWithVisit,
  reason: z.string().trim().max(1000).default(''),
  channel: z.enum(['whatsapp', 'email']).default('whatsapp'),
  notes: z.string().max(2000).default(''),
});
const appointmentPatch = z.object({
  serviceId: ref.optional(),
  specialistId: z.string().max(100).nullable().optional(),
  date: isoDate.optional(),
  start: hhmm.optional(),
  status: z.enum(['pendiente', 'confirmada', 'reprogramada', 'atendida', 'no-asistio', 'cancelada']).optional(),
  patient: patientWithVisit.optional(),
  reason: z.string().trim().max(1000).optional(),
  channel: z.enum(['whatsapp', 'email']).optional(),
  notes: z.string().max(2000).optional(),
});

/** null, '' o 'sede' → agenda de la sede; 'any' → cualquier especialista; si no, el id. */
const whoFor = (specialistId) => (!specialistId || specialistId === SEDE ? SEDE : specialistId);
const whoOf = (row) => row.specialist_id || SEDE;
const byText = (actor) => (actor?.name ? ` por ${actor.name}` : '');

/** Bloquea las agendas (especialista + día) en un orden fijo, para no trabarse con otra operación. */
export async function lockAgenda(db, keys) {
  const unique = [...new Map(keys.map((k) => [`${k.who || SEDE}|${k.date}`, { who: k.who || SEDE, date: k.date }])).values()]
    .sort((a, b) => (a.who === b.who ? a.date.localeCompare(b.date) : a.who.localeCompare(b.who)));
  for (const k of unique) await db.query("SELECT pg_advisory_xact_lock(hashtext('agenda:' || $1 || ':' || $2))", [k.who, k.date]);
}

/** Citas que ocupan horario ese día, con la forma que usan las reglas de disponibilidad. */
async function dayAppointments(db, date) {
  const { rows } = await db.query("SELECT id, date, start, minutes, service_id, specialist_id, status FROM appointments WHERE date=$1 AND status <> 'cancelada'", [date]);
  return rows.map((r) => ({ id: r.id, date: r.date, start: r.start.slice(0, 5), minutes: r.minutes, serviceId: r.service_id, specialistId: r.specialist_id, status: r.status }));
}

async function loadContext(db, serviceId) {
  const service = (await db.query('SELECT s.id, s.name, s.active AND c.active AS active FROM services s JOIN service_categories c ON c.id=s.category_id WHERE s.id=$1', [serviceId])).rows[0];
  if (!service) fail(400, 'El servicio no existe.', 'VALIDATION');
  const agenda = (await db.query("SELECT data FROM settings WHERE key='agenda' FOR SHARE")).rows[0]?.data;
  return { agenda, service, specialists: await listCollection(db, 'specialists') };
}

function assertSpecialist(specialists, who) {
  if (who === SEDE) return;
  const sp = specialists.find((s) => s.id === who);
  if (!sp?.active) fail(409, 'Ese especialista no está disponible para agendar.', 'SPECIALIST_UNAVAILABLE');
}

async function assertFree(db, agenda, { serviceId, who, date, start, excludeId, publicView = false }) {
  const appointments = await dayAppointments(db, date);
  const slot = slotsFor({ agenda, appointments, serviceId, who, date, excludeId, publicView }).find((s) => s.time === start);
  if (!slot?.free) fail(409, SLOT_TAKEN, 'SLOT_TAKEN');
}

/** MIO-AAMMDD-HHMM; con -2, -3… si otro especialista tiene una cita a la misma hora. */
async function nextCode(db, date, start) {
  const base = `MIO-${date.slice(2).replace(/-/g, '')}-${start.replace(':', '')}`;
  await db.query("SELECT pg_advisory_xact_lock(hashtext('code:' || $1))", [base]);
  const taken = new Set((await db.query("SELECT code FROM appointments WHERE code = $1 OR code LIKE $1 || '-%'", [base])).rows.map((r) => r.code));
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}

export async function getAppointment(db, appointmentId) {
  const row = (await db.query(`${APPOINTMENT_SELECT} WHERE a.id=$1`, [appointmentId])).rows[0];
  return row ? appointmentView(row) : null;
}

async function findByIntegrationRef(db, integrationRef) {
  const row = (await db.query(`${APPOINTMENT_SELECT} WHERE a.integration_ref=$1`, [integrationRef])).rows[0];
  return row ? appointmentView(row) : null;
}

export async function listAppointments(db, { from = null, to = null } = {}) {
  const { rows } = await db.query(`${APPOINTMENT_SELECT} WHERE ($1::date IS NULL OR a.date >= $1) AND ($2::date IS NULL OR a.date <= $2) ORDER BY a.date, a.start, a.id`, [from, to]);
  return rows.map(appointmentView);
}

/** Ocupaciones anónimas para el sitio público: solo lo que necesitan las reglas de disponibilidad. */
export async function busyEntries(db, from, to) {
  const { rows } = await db.query("SELECT date, start, minutes, service_id, specialist_id FROM appointments WHERE date BETWEEN $1 AND $2 AND status <> 'cancelada' ORDER BY date, start", [from, to]);
  return rows.map((r, i) => ({ id: `b${i + 1}`, date: r.date, start: r.start.slice(0, 5), minutes: r.minutes, serviceId: r.service_id, specialistId: r.specialist_id, busy: true }));
}

async function lockRow(db, appointmentId) {
  const row = (await db.query('SELECT * FROM appointments WHERE id=$1 FOR UPDATE', [appointmentId])).rows[0];
  if (!row) fail(404, 'No encontramos la cita.', 'NOT_FOUND');
  return row;
}

async function appointmentChanged(db, appointmentId, event, { notify, current } = {}) {
  const appointment = await getAppointment(db, appointmentId);
  const previous = current ? appointmentView(current) : null;
  await queueAppointmentNotices(db, appointment, event, { notify, previous });
  const resources = ['appointments', 'notices', 'alerts'];
  if (appointment.source === 'sitio-paula') resources.push('integrations');
  await publish(db, resources, { appointmentId });
  return appointment;
}

/**
 * Crea una cita. specialistId: id, 'sede' (o vacío) o 'any' (cualquiera disponible).
 * publicRules: reserva desde un sitio (solo servicios en línea, ventana y anticipación públicas).
 * integrationRef: clave de idempotencia del sitio de la Dra. Paula; repetirla devuelve la misma cita.
 */
export async function createAppointment(db, input, { source, actor = null, status = 'pendiente', publicRules = false, integrationRef = null, notify = true } = {}) {
  const data = parse(appointmentInput, input);
  if (integrationRef) {
    await db.query("SELECT pg_advisory_xact_lock(hashtext('integration:paula:' || $1))", [integrationRef]);
    const previous = await findByIntegrationRef(db, integrationRef);
    if (previous) return previous;
  }
  const { agenda, service, specialists } = await loadContext(db, data.serviceId);
  if (publicRules && !(service.active && serviceConfig(agenda, service.id).online)) fail(400, 'Este servicio no se puede agendar en línea.', 'NOT_BOOKABLE');
  const providers = providersFor(service.id, specialists);
  const asked = data.specialistId === 'any' ? 'any' : whoFor(data.specialistId);
  if (asked !== 'any') {
    assertSpecialist(specialists, asked);
    if (publicRules && !providers.includes(asked)) fail(409, 'Ese especialista no está disponible para agendar.', 'SPECIALIST_UNAVAILABLE');
  }
  const candidates = asked === 'any' ? providers : [asked];
  await lockAgenda(db, candidates.map((who) => ({ who, date: data.date })));
  const appointments = await dayAppointments(db, data.date);
  const slot = slotsAny({ agenda, appointments, serviceId: service.id, providers: candidates, date: data.date, publicView: publicRules }).find((s) => s.time === data.start);
  if (!slot?.free) fail(409, SLOT_TAKEN, 'SLOT_TAKEN');
  const who = slot.who.length > 1 ? pickProvider(appointments, slot.who, data.date) : slot.who[0];
  const consentOrigin = publicRules ? (source === 'sitio-paula' ? 'sitio-paula' : 'web') : null;
  const { patient, needsReview } = await resolvePatient(db, data.patient, { trusted: !publicRules, consentOrigin });
  const code = await nextCode(db, data.date, data.start);
  const text = source === 'web' ? 'Cita creada desde la página' : source === 'sitio-paula' ? 'Cita creada desde el sitio de la Dra. Paula' : `Cita creada desde el panel${byText(actor)}`;
  const appointmentId = id('AP');
  const contact = data.patient;
  await db.query(
    `INSERT INTO appointments(id, code, patient_id, service_id, specialist_id, date, start, minutes, status, channel, source, first_time, reason, notes,
       contact_first_name, contact_last_name, contact_phone, contact_email, needs_review, history, integration_ref, created_by, consent_at, consent_origin)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,
       CASE WHEN $23::text IS NULL THEN NULL ELSE now() END,$23)`,
    [appointmentId, code, patient.id, service.id, who === SEDE ? null : who, data.date, data.start, serviceConfig(agenda, service.id).minutes, status, data.channel, source,
      contact.firstTime, data.reason, data.notes, contact.firstName, contact.lastName, contact.phone,
      contact.email, needsReview, JSON.stringify([{ at: stamp(), text }]), integrationRef, actor?.id || null, consentOrigin],
  );
  await audit(db, actor, 'appointments.create', appointmentId);
  return appointmentChanged(db, appointmentId, 'creada', { notify: publicRules || notify });
}

/** Edita datos de la cita. Si cambia servicio, especialista, fecha u hora, vuelve a revisar el horario. */
export async function updateAppointment(db, appointmentId, patch, { actor = null, notify = false } = {}) {
  const current = await lockRow(db, appointmentId);
  if (current.status === 'cancelada') fail(409, CANCELLED, 'APPOINTMENT_CANCELLED');
  const p = parse(appointmentPatch, patch);
  if (p.status && p.status !== current.status && ['cancelada', 'reprogramada'].includes(p.status)) fail(400, 'Para cancelar o reprogramar usa las opciones de la cita.', 'VALIDATION');
  const next = {
    serviceId: p.serviceId ?? current.service_id,
    who: p.specialistId === undefined ? whoOf(current) : whoFor(p.specialistId),
    date: p.date ?? current.date,
    start: p.start ?? current.start.slice(0, 5),
  };
  const moved = next.serviceId !== current.service_id || next.who !== whoOf(current) || next.date !== current.date || next.start !== current.start.slice(0, 5);
  const { agenda, specialists } = await loadContext(db, next.serviceId);
  if (moved) {
    if (next.who === 'any') fail(400, 'Elige el especialista de la cita.', 'VALIDATION');
    if (next.who !== whoOf(current)) assertSpecialist(specialists, next.who);
    await lockAgenda(db, [{ who: whoOf(current), date: current.date }, { who: next.who, date: next.date }]);
    await assertFree(db, agenda, { ...next, serviceId: next.serviceId, excludeId: appointmentId });
  }
  let patientId = current.patient_id;
  let contact = { firstName: current.contact_first_name, lastName: current.contact_last_name, phone: current.contact_phone, email: current.contact_email, firstTime: current.first_time };
  if (p.patient) {
    patientId = (await resolvePatient(db, p.patient, { trusted: true })).patient.id;
    contact = p.patient;
  }
  const minutes = next.serviceId !== current.service_id ? serviceConfig(agenda, next.serviceId).minutes : current.minutes;
  const history = [...current.history, { at: stamp(), text: `Cita editada${byText(actor)}` }];
  await db.query(
    `UPDATE appointments SET service_id=$2, specialist_id=$3, date=$4, start=$5, minutes=$6, status=$7, patient_id=$8, contact_first_name=$9, contact_last_name=$10,
       contact_phone=$11, contact_email=$12, first_time=$13, reason=$14, channel=$15, notes=$16, needs_review=$17, history=$18, updated_at=now() WHERE id=$1`,
    [appointmentId, next.serviceId, next.who === SEDE ? null : next.who, next.date, next.start, minutes, p.status ?? current.status, patientId, contact.firstName, contact.lastName,
      contact.phone, contact.email, contact.firstTime, p.reason ?? current.reason, p.channel ?? current.channel, p.notes ?? current.notes, p.patient ? false : current.needs_review, JSON.stringify(history)],
  );
  await audit(db, actor, 'appointments.update', appointmentId);
  const event = p.status === 'confirmada' && current.status !== p.status ? 'confirmada' : 'editada';
  return appointmentChanged(db, appointmentId, event, { notify, current });
}

/** Confirmar, marcar atendida o no asistió, volver a pendiente o cancelar. Una cita cancelada no cambia más. */
export async function setAppointmentStatus(db, appointmentId, status, { actor = null, reason = '', comment = '', notify = false } = {}) {
  const value = parse(z.enum(['pendiente', 'confirmada', 'atendida', 'no-asistio', 'cancelada']), status);
  const current = await lockRow(db, appointmentId);
  if (current.status === 'cancelada') fail(409, CANCELLED, 'APPOINTMENT_CANCELLED');
  const text = `${STATUS_TEXT[value]}${reason ? ` · ${reason}` : ''}${comment ? ` («${comment}»)` : ''}${actor?.name ? ` · ${actor.name}` : ''}`;
  await db.query('UPDATE appointments SET status=$2, cancel_reason=$3, history=$4, updated_at=now() WHERE id=$1',
    [appointmentId, value, value === 'cancelada' ? reason : current.cancel_reason, JSON.stringify([...current.history, { at: stamp(), text }])]);
  await audit(db, actor, `appointments.${value}`, appointmentId);
  const event = ['confirmada', 'cancelada'].includes(value) && value !== current.status ? value : 'editada';
  return appointmentChanged(db, appointmentId, event, { notify, current });
}

/** Mueve la cita a otro día u hora (y opcionalmente a otro especialista). */
export async function rescheduleAppointment(db, appointmentId, { date, start, specialistId, reason = '' }, { actor = null, notify = true } = {}) {
  const target = parse(z.object({ date: isoDate, start: hhmm }), { date, start });
  const current = await lockRow(db, appointmentId);
  if (['cancelada', 'atendida', 'no-asistio'].includes(current.status)) fail(409, 'Esta cita ya no se puede reprogramar.', 'NOT_RESCHEDULABLE');
  const who = specialistId === undefined ? whoOf(current) : whoFor(specialistId);
  if (who === 'any') fail(400, 'Elige el especialista de la cita.', 'VALIDATION');
  const oldStart = current.start.slice(0, 5);
  if (target.date === current.date && target.start === oldStart && who === whoOf(current)) fail(400, 'Elige un horario distinto al actual.', 'VALIDATION');
  const { agenda, specialists } = await loadContext(db, current.service_id);
  if (who !== whoOf(current)) assertSpecialist(specialists, who);
  await lockAgenda(db, [{ who: whoOf(current), date: current.date }, { who, date: target.date }]);
  await assertFree(db, agenda, { serviceId: current.service_id, who, date: target.date, start: target.start, excludeId: appointmentId });
  const text = `Reprogramada del ${shortDay(current.date).toLowerCase()}, ${hour(oldStart)} al ${shortDay(target.date).toLowerCase()}, ${hour(target.start)}${reason ? ` · ${reason}` : ''}${actor?.name ? ` · ${actor.name}` : ''}`;
  await db.query("UPDATE appointments SET date=$2, start=$3, specialist_id=$4, status='reprogramada', history=$5, updated_at=now() WHERE id=$1",
    [appointmentId, target.date, target.start, who === SEDE ? null : who, JSON.stringify([...current.history, { at: stamp(), text }])]);
  await audit(db, actor, 'appointments.reschedule', appointmentId);
  return appointmentChanged(db, appointmentId, 'reprogramada', { notify, current });
}
