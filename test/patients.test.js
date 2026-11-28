import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestContext } from './helpers.js';
import { transaction } from '../src/db/pool.js';
import { namesLookAlike } from '../src/lib/text.js';
import { normalizeDoc, resolvePatient } from '../src/modules/patients.js';

let ctx;
before(async () => { ctx = await createTestContext('patients'); });
after(async () => { await ctx?.close(); });

const resolve = (input, options) => transaction(ctx.pool, (db) => resolvePatient(db, input, options));
const person = (patch = {}) => ({ firstName: 'Laura Marcela', lastName: 'Martínez Ruiz', docType: 'CC', doc: '52000111', phone: '3001112233', email: 'laura@correo.com', ...patch });
const row = async (id) => (await ctx.pool.query('SELECT * FROM patients WHERE id=$1', [id])).rows[0];

test('namesLookAlike tolera un solo nombre, otro orden y tildes, pero no nombres distintos', () => {
  assert.equal(namesLookAlike('Laura Marcela Martínez', 'laura martinez'), true);
  assert.equal(namesLookAlike('Martínez Laura', 'Laura Martínez'), true);
  assert.equal(namesLookAlike('Laura Martínez', 'Pedro Gómez'), false);
  assert.equal(namesLookAlike('María de la Cruz', 'Juan de la Torre'), false);
});

test('la primera reserva crea al paciente con su autorización', async () => {
  const { patient, needsReview } = await resolve(person(), { trusted: false, consentOrigin: 'web' });
  assert.equal(needsReview, false);
  assert.equal(patient.firstName, 'Laura Marcela');
  const saved = await row(patient.id);
  assert.ok(saved.consent_at instanceof Date);
  assert.equal(saved.consent_origin, 'web');
});

test('mismo documento con un solo nombre o en otro orden no pide revisión y toma el celular nuevo', async () => {
  const first = await resolve(person({ doc: '52000222' }), { trusted: false, consentOrigin: 'web' });
  const again = await resolve(person({ doc: '52000222', firstName: 'Laura', lastName: 'Martínez', phone: '3109998877', email: '' }), { trusted: false, consentOrigin: 'web' });
  assert.equal(again.patient.id, first.patient.id);
  assert.equal(again.needsReview, false);
  assert.equal(again.patient.phone, '3109998877');
  assert.equal(again.patient.email, 'laura@correo.com', 'un correo vacío no borra el anterior');
  assert.equal(again.patient.firstName, 'Laura Marcela', 'los nombres guardados no cambian');
  assert.deepEqual((await row(first.patient.id)).previous_contacts.map((c) => c.phone), ['3001112233']);
  const reversed = await resolve(person({ doc: '52000222', firstName: 'Martínez', lastName: 'Laura' }), { trusted: false, consentOrigin: 'sitio-paula' });
  assert.equal(reversed.needsReview, false);
});

test('nombres que no se parecen piden revisión y no tocan al paciente', async () => {
  const first = await resolve(person({ doc: '52000333' }), { trusted: false, consentOrigin: 'web' });
  const other = await resolve(person({ doc: '52000333', firstName: 'Pedro', lastName: 'Gómez', phone: '3205556677' }), { trusted: false, consentOrigin: 'web' });
  assert.equal(other.needsReview, true);
  assert.equal(other.patient.id, first.patient.id);
  assert.equal((await row(first.patient.id)).phone, '3001112233');
});

test('el documento se normaliza', async () => {
  assert.equal(normalizeDoc(' 1.061.369-741 '), '1061369741');
  assert.equal(normalizeDoc('ab-123'), 'AB123');
  const first = await resolve(person({ doc: '1.061.369.741' }), { trusted: false, consentOrigin: 'web' });
  const again = await resolve(person({ doc: '1061 369741' }), { trusted: false, consentOrigin: 'web' });
  assert.equal(again.patient.id, first.patient.id);
  assert.equal(first.patient.doc, '1061369741');
});

test('el panel actualiza al paciente', async () => {
  const { patient } = await resolve(person({ doc: '52000444' }), { trusted: false, consentOrigin: 'web' });
  const res = await ctx.request('PUT', `/api/patients/${patient.id}`, { ...patient, email: 'nuevo@correo.com', notes: 'Prefiere la mañana' }, ctx.cookies.recepcion);
  assert.equal(res.statusCode, 200, res.body);
  const read = (await ctx.request('GET', `/api/patients/${patient.id}`, undefined, ctx.cookies.recepcion)).json();
  assert.equal(read.patient.email, 'nuevo@correo.com');
  assert.equal(read.patient.notes, 'Prefiere la mañana');
  assert.deepEqual(read.appointments, []);
  const trusted = await resolve(person({ doc: '52000444', firstName: 'Ana', lastName: 'Ruiz' }), { trusted: true });
  assert.equal(trusted.patient.firstName, 'Ana', 'lo escrito por el equipo actualiza al paciente');
});

test('buscar por nombre, documento o celular, paginado', async () => {
  for (const [doc, firstName, phone] of [['7001', 'Tomás', '3011234501'], ['7002', 'Tomasa', '3011234502'], ['7003', 'Isabel', '3155550003']]) {
    await resolve(person({ doc, firstName, lastName: 'Arboleda', phone }), { trusted: true });
  }
  const search = async (q, extra = '') => (await ctx.request('GET', `/api/patients?q=${encodeURIComponent(q)}${extra}`, undefined, ctx.cookies.consulta)).json();
  assert.deepEqual((await search('tomas')).items.map((p) => p.doc).sort(), ['7001', '7002']);
  assert.deepEqual((await search('7003')).items.map((p) => p.firstName), ['Isabel']);
  assert.deepEqual((await search('315 555')).items.map((p) => p.doc), ['7003']);
  assert.equal((await search('%')).total, 0, 'los comodines se buscan como texto');
  const page = await search('arboleda', '&limit=1&offset=1');
  assert.equal(page.items.length, 1);
  assert.equal(page.total, 3);
});

test('contenido recibe 403 y consulta solo lee', async () => {
  const { patient } = await resolve(person({ doc: '52000555' }), { trusted: true });
  assert.equal((await ctx.request('GET', '/api/patients', undefined, ctx.cookies.contenido)).statusCode, 403);
  assert.equal((await ctx.request('GET', `/api/patients/${patient.id}`, undefined, ctx.cookies.consulta)).statusCode, 200);
  assert.equal((await ctx.request('PUT', `/api/patients/${patient.id}`, patient, ctx.cookies.consulta)).statusCode, 403);
  assert.equal((await ctx.request('GET', '/api/patients')).statusCode, 401);
});
