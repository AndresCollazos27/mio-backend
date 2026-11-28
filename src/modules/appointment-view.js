// Forma de una cita para el panel y el sitio (la misma que usa Frontend-Mio/src/services/api.js).
import { iso } from '../lib/dates.js';

const pad = (n) => String(n).padStart(2, '0');
/** Fecha y hora locales 'AAAA-MM-DDTHH:MM', como el historial del panel. */
export const stamp = (d = new Date()) => `${iso(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`;

/** Columnas y unión para leer citas con el documento del paciente. */
export const APPOINTMENT_SELECT = 'SELECT a.*, p.doc_type, p.doc FROM appointments a JOIN patients p ON p.id = a.patient_id';

export function appointmentView(r) {
  return {
    id: r.id,
    code: r.code,
    serviceId: r.service_id,
    specialistId: r.specialist_id,
    date: r.date,
    start: r.start.slice(0, 5),
    minutes: r.minutes,
    status: r.status,
    patient: {
      firstName: r.contact_first_name, lastName: r.contact_last_name, docType: r.doc_type, doc: r.doc,
      phone: r.contact_phone, email: r.contact_email, firstTime: r.first_time,
    },
    patientId: r.patient_id,
    reason: r.reason,
    channel: r.channel,
    source: r.source,
    notes: r.notes,
    cancelReason: r.cancel_reason,
    createdAt: stamp(r.created_at),
    history: r.history,
    needsReview: r.needs_review,
  };
}
