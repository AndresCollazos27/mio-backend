// Pacientes: una persona por tipo y número de documento, sin ser estrictos con nombres y contactos.
import { transaction } from '../db/pool.js';
import { audit, emailSchema, fail, id, parse, z } from '../lib/core.js';
import { likeEscape, namesLookAlike, stripAccents } from '../lib/text.js';
import { APPOINTMENT_SELECT, appointmentView } from './appointment-view.js';
import { publish } from './events.js';

export const DOC_TYPES = ['CC', 'TI', 'CE', 'PA'];
export const normalizeDoc = (doc) => String(doc ?? '').replace(/[.\s-]/g, '').toUpperCase();
const digits = (v) => String(v ?? '').replace(/\D/g, '');

export const patientInput = z.object({
  firstName: z.string().trim().min(1, 'Escribe los nombres.').max(100),
  lastName: z.string().trim().max(100).default(''),
  docType: z.enum(DOC_TYPES),
  doc: z.string().max(30).transform(normalizeDoc).pipe(z.string().regex(/^[0-9A-Z]{4,20}$/, 'Revisa el número de documento.')),
  phone: z.string().trim().max(30).default(''),
  email: z.union([emailSchema, z.literal('')]).default(''),
  notes: z.string().max(2000).optional(),
});

export const patientView = (r) => ({
  id: r.id, firstName: r.first_name, lastName: r.last_name, docType: r.doc_type, doc: r.doc,
  phone: r.phone, email: r.email, notes: r.notes, createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString(),
});

/** Guarda el contacto anterior si cambió, y escribe los datos nuevos. */
async function updateContact(db, current, { firstName, lastName, phone, email, notes }, extra = {}) {
  const changed = phone !== current.phone || email !== current.email;
  const previous = changed ? [...current.previous_contacts, { at: new Date().toISOString(), phone: current.phone, email: current.email }].slice(-20) : current.previous_contacts;
  const { rows } = await db.query(
    `UPDATE patients SET first_name=$2, last_name=$3, phone=$4, email=$5, notes=$6, previous_contacts=$7,
       consent_at=COALESCE($8, consent_at), consent_origin=COALESCE($9, consent_origin), updated_at=now()
     WHERE id=$1 RETURNING *`,
    [current.id, firstName, lastName, phone, email, notes ?? current.notes, JSON.stringify(previous), extra.consentAt ?? null, extra.consentOrigin ?? null],
  );
  return rows[0];
}

/**
 * Busca al paciente por documento o lo crea. Devuelve { patient, needsReview }.
 * - trusted (lo escribe el equipo): actualiza todos los datos.
 * - reserva en línea con nombres parecidos: toma el celular y el correo más recientes.
 * - reserva en línea con nombres que no se parecen: no toca al paciente y pide revisión.
 */
export async function resolvePatient(db, input, { trusted = false, consentOrigin = null } = {}) {
  const p = parse(patientInput, input);
  const select = () => db.query('SELECT * FROM patients WHERE doc_type=$1 AND doc=$2 FOR UPDATE', [p.docType, p.doc]);
  let found = (await select()).rows[0];
  if (!found) {
    const { rows } = await db.query(
      `INSERT INTO patients(id,first_name,last_name,doc_type,doc,phone,email,notes,consent_at,consent_origin)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,CASE WHEN $9::text IS NULL THEN NULL ELSE now() END,$9) ON CONFLICT (doc_type,doc) DO NOTHING RETURNING *`,
      [id('PA'), p.firstName, p.lastName, p.docType, p.doc, p.phone, p.email, p.notes ?? '', consentOrigin],
    );
    if (rows[0]) return { patient: patientView(rows[0]), needsReview: false };
    found = (await select()).rows[0];
  }
  const consent = consentOrigin ? { consentAt: new Date(), consentOrigin } : {};
  if (trusted) return { patient: patientView(await updateContact(db, found, p, consent)), needsReview: false };
  if (!namesLookAlike(`${found.first_name} ${found.last_name}`, `${p.firstName} ${p.lastName}`)) {
    return { patient: patientView(found), needsReview: true };
  }
  const next = { firstName: found.first_name, lastName: found.last_name, phone: p.phone || found.phone, email: p.email || found.email };
  return { patient: patientView(await updateContact(db, found, next, consent)), needsReview: false };
}


export async function patientRoutes(app) {
  const read = app.requireRoles('admin', 'recepcion', 'consulta');
  const write = app.requireRoles('admin', 'recepcion');
  const listQuery = z.object({ q: z.string().max(200).default(''), limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0) });

  app.get('/api/patients', { preHandler: read }, async (req) => {
    const { q, limit, offset } = parse(listQuery, req.query);
    const term = stripAccents(q.trim().toLowerCase());
    const phone = digits(q);
    const where = `$1 = '' OR translate(lower(first_name || ' ' || last_name), 'áéíóúüñ', 'aeiouun') LIKE $2 ESCAPE '\\'
      OR doc LIKE $3 ESCAPE '\\' OR ($4 <> '' AND regexp_replace(phone, '\\D', '', 'g') LIKE '%' || $4 || '%')`;
    const params = [term, `%${likeEscape(term)}%`, `%${likeEscape(normalizeDoc(q))}%`, phone.length >= 3 ? phone : ''];
    const total = Number((await app.pg.query(`SELECT count(*) FROM patients WHERE ${where}`, params)).rows[0].count);
    const items = (await app.pg.query(`SELECT * FROM patients WHERE ${where} ORDER BY lower(first_name), lower(last_name), id LIMIT $5 OFFSET $6`, [...params, limit, offset])).rows.map(patientView);
    return { items, total, limit, offset };
  });

  app.get('/api/patients/:id', { preHandler: read }, async (req) => {
    const row = (await app.pg.query('SELECT * FROM patients WHERE id=$1', [req.params.id])).rows[0];
    if (!row) fail(404, 'No encontramos al paciente.', 'NOT_FOUND');
    const appointments = (await app.pg.query(`${APPOINTMENT_SELECT} WHERE a.patient_id=$1 ORDER BY a.date DESC, a.start DESC`, [row.id])).rows.map(appointmentView);
    return { patient: patientView(row), appointments };
  });

  app.put('/api/patients/:id', { preHandler: write }, async (req) => {
    const body = parse(patientInput, req.body);
    return transaction(app.pg, async (db) => {
      // Las operaciones de citas toman primero la cita y después el paciente.
      const reviewed = await db.query('UPDATE appointments SET needs_review=false WHERE patient_id=$1 AND needs_review', [req.params.id]);
      const current = (await db.query('SELECT * FROM patients WHERE id=$1 FOR UPDATE', [req.params.id])).rows[0];
      if (!current) fail(404, 'No encontramos al paciente.', 'NOT_FOUND');
      if (body.docType !== current.doc_type || body.doc !== current.doc) {
        await db.query('UPDATE patients SET doc_type=$2, doc=$3 WHERE id=$1', [current.id, body.docType, body.doc]);
      }
      const saved = await updateContact(db, current, body);
      await audit(db, req.user, 'patients.update', current.id);
      if (reviewed.rowCount || body.docType !== current.doc_type || body.doc !== current.doc) await publish(db, ['appointments']);
      return patientView({ ...saved, doc_type: body.docType, doc: body.doc });
    });
  });
}
