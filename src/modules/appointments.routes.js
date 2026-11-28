// Rutas de citas del panel. Escriben admin y recepción; consulta solo lee.
import { transaction } from '../db/pool.js';
import { fail, parse, z } from '../lib/core.js';
import { addDays, today } from '../lib/dates.js';
import { isoDate } from '../lib/schemas.js';
import { appointmentInput, createAppointment, getAppointment, listAppointments, rescheduleAppointment, setAppointmentStatus, updateAppointment } from './appointments.js';

const staffOptions = z.object({
  source: z.enum(['admin', 'telefono', 'whatsapp']).default('admin'),
  notify: z.boolean().default(true),
  status: z.enum(['pendiente', 'confirmada']).default('pendiente'),
});
const statusBody = z.object({ status: z.string(), notify: z.boolean().default(false), reason: z.string().max(300).default(''), comment: z.string().max(1000).default('') });
const rescheduleBody = z.object({ date: z.string(), start: z.string(), specialistId: z.string().max(100).nullable().optional(), reason: z.string().max(300).default(''), notify: z.boolean().default(true) });
const rangeQuery = z.object({ from: isoDate.optional(), to: isoDate.optional() });

export const publicBookingInput = appointmentInput.omit({ notes: true }).extend({
  specialistId: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
  patient: appointmentInput.shape.patient.omit({ notes: true }).extend({
    phone: z.string().trim().regex(/^\d{10}$/, 'Escribe un celular de 10 dígitos.'),
  }),
  consent: z.literal(true, 'Autoriza el tratamiento de datos para agendar.'),
});

export async function appointmentRoutes(app) {
  const read = app.requireRoles('admin', 'recepcion', 'consulta');
  const write = app.requireRoles('admin', 'recepcion');

  app.post('/api/public/appointments', { config: { rateLimit: { max: 10, timeWindow: '1 hour' } } }, async (req, reply) => {
    const booking = parse(publicBookingInput, req.body);
    const saved = await transaction(app.pg, (db) => createAppointment(db, booking, { source: 'web', publicRules: true }));
    const { id, code, date, start, minutes, serviceId, specialistId, status, channel, source } = saved;
    return reply.code(201).send({ id, code, date, start, minutes, serviceId, specialistId, status, channel, source });
  });

  app.post('/api/appointments', { preHandler: write }, async (req, reply) => {
    const options = parse(staffOptions, req.body ?? {});
    const saved = await transaction(app.pg, (db) => createAppointment(db, req.body, { ...options, actor: req.user }));
    return reply.code(201).send(saved);
  });

  app.patch('/api/appointments/:id', { preHandler: write }, async (req) => {
    const { notify } = parse(z.object({ notify: z.boolean().default(false) }), req.body ?? {});
    return transaction(app.pg, (db) => updateAppointment(db, req.params.id, req.body ?? {}, { actor: req.user, notify }));
  });

  app.post('/api/appointments/:id/status', { preHandler: write }, async (req) => {
    const body = parse(statusBody, req.body ?? {});
    return transaction(app.pg, (db) => setAppointmentStatus(db, req.params.id, body.status, { ...body, actor: req.user }));
  });

  app.post('/api/appointments/:id/reschedule', { preHandler: write }, async (req) => {
    const body = parse(rescheduleBody, req.body ?? {});
    return transaction(app.pg, (db) => rescheduleAppointment(db, req.params.id, body, { actor: req.user, notify: body.notify }));
  });

  // Rango de citas para periodos anteriores a los 90 días que trae el bootstrap.
  app.get('/api/appointments', { preHandler: read }, async (req) => {
    const { from, to } = parse(rangeQuery, req.query);
    return listAppointments(app.pg, { from: from ?? addDays(today(), -90), to: to ?? null });
  });

  app.get('/api/appointments/:id', { preHandler: read }, async (req) => {
    const appointment = await getAppointment(app.pg, req.params.id);
    if (!appointment) fail(404, 'No encontramos la cita.', 'NOT_FOUND');
    return appointment;
  });
}
