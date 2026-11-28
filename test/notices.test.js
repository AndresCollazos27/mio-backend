import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { saveSetting, settings } from '../src/lib/core.js';
import { addDays, today } from '../src/lib/dates.js';
import { appointmentTime, noticeValues, pickChannel, renderTemplate } from '../src/modules/notices.js';
import { createTestContext } from './helpers.js';

const channels = { whatsapp: true, email: true };
const channelAppointment = (channel, phone, email) => ({ channel, patient: { phone, email } });

test('elige el contacto de la reserva y respeta los canales activos', () => {
  const phone = '+57 (315) 802-6916';
  const email = 'paciente@example.com';
  assert.deepEqual(pickChannel(channelAppointment('email', phone, ''), { channels }), { channel: 'whatsapp', recipient: '573158026916' });
  assert.deepEqual(pickChannel(channelAppointment('whatsapp', '6021234567', email), { channels }), { channel: 'email', recipient: email });
  assert.deepEqual(pickChannel(channelAppointment('whatsapp', phone, email), { channels: { ...channels, whatsapp: false } }), { channel: 'email', recipient: email });
  assert.match(pickChannel(channelAppointment('email', '', ''), { channels }).skip, /contacto válido/);
});

test('las plantillas usan las variables de MÍO sin duplicar el punto de la hora', () => {
  const appointment = { patient: { firstName: 'Ana' }, date: '2026-12-01', start: '08:00', code: 'MIO-261201-0800' };
  const values = noticeValues(appointment, {
    service: { name: 'Consulta de oftalmología' },
    specialist: { title: 'Dra.', name: 'Paula Londoño' },
    contact: { sede: 'Sede Popayán', address: 'Calle 19N # 6A-49' },
  });
  assert.equal(renderTemplate('{paciente}, te esperamos a las {hora}. Código {codigo}.', values), 'Ana, te esperamos a las 8:00 a. m. Código MIO-261201-0800.');
  assert.equal(values.especialista, 'Dra. Paula Londoño');
  assert.equal(values.sede, 'Sede Popayán, Calle 19N # 6A-49');
});

describe('avisos de citas y campana', () => {
  let ctx;
  let originalSettings;

  before(async () => {
    ctx = await createTestContext('notices');
    originalSettings = await settings(ctx.ownerPool, 'notifications');
    await saveSetting(ctx.ownerPool, 'agenda', {
      settings: { minAdvanceHours: 0, maxDaysAhead: 60, fewSlots: 3, closeOnHolidays: false },
      services: { 'SV-1013': { minutes: 30, buffer: 5, cap: 8, online: true } },
      schedules: { 'SP-1': Array.from({ length: 7 }, () => ({ open: true, blocks: [{ from: '08:00', to: '12:00' }] })) },
      closures: [],
    });
  });
  after(async () => { await ctx?.close(); });

  async function book(days, { publicBooking = false, patient, notify = true } = {}) {
    const data = {
      serviceId: 'SV-1013', specialistId: 'SP-1', date: addDays(today(), days), start: '08:00', channel: 'email',
      patient: { firstName: 'Ana', lastName: 'Ríos', docType: 'CC', doc: `700${days}`, phone: '3158026916', email: 'paciente@example.com', ...patient },
    };
    const res = publicBooking
      ? await ctx.request('POST', '/api/public/appointments', { ...data, consent: true })
      : await ctx.request('POST', '/api/appointments', { ...data, notify }, ctx.cookies.recepcion);
    assert.equal(res.statusCode, 201, res.body);
    return res.json();
  }

  async function forAppointment(id) {
    return (await ctx.ownerPool.query('SELECT * FROM notices WHERE appointment_id=$1 ORDER BY id', [id])).rows;
  }

  function saveNotifications(value, role = 'admin') {
    return ctx.request('PUT', '/api/notification-settings', value, ctx.cookies[role]);
  }

  test('la reserva pública encola el aviso y programa el recordatorio 24 horas antes', async () => {
    const appointment = await book(10, { publicBooking: true, patient: { email: '' } });
    const notices = await forAppointment(appointment.id);
    const reserve = notices.find((n) => n.kind === 'reserva');
    const reminder = notices.find((n) => n.kind === 'recordatorio');
    assert.equal(reserve.channel, 'whatsapp');
    assert.equal(reserve.recipient, '573158026916');
    assert.equal(reserve.body, '');
    assert.equal(reminder.send_after.getTime(), appointmentTime(appointment) - 24 * 3_600_000);
    assert.ok(notices.some((n) => n.kind === 'nueva' && n.recipient === originalSettings.team.email));

    const bootstrap = await ctx.bootstrap('consulta');
    assert.ok(bootstrap.notifications.some((n) => n.id === reminder.id && n.status === 'programado'));
    assert.ok(bootstrap.alerts.items.some((a) => a.appointmentId === appointment.id && a.title === 'Nueva cita agendada en línea'));
    const response = await ctx.request('GET', `/api/notices?appointmentId=${appointment.id}`, undefined, ctx.cookies.recepcion);
    assert.equal(response.statusCode, 200, response.body);
    assert.ok(response.json().every((n) => n.appointmentId === appointment.id));
  });

  test('una cita próxima omite el aviso sin contacto y no programa recordatorio', async () => {
    const appointment = await book(0, { patient: { email: '', phone: '' } });
    const notices = await forAppointment(appointment.id);
    assert.ok(!notices.some((n) => n.kind === 'recordatorio'));
    const reserve = notices.find((n) => n.kind === 'reserva');
    assert.equal(reserve.status, 'omitido');
    assert.match(reserve.last_error, /contacto válido/);
  });

  test('un cambio de horario invalida el recordatorio reclamado y cancelar invalida el nuevo', async () => {
    const appointment = await book(12);
    const original = (await forAppointment(appointment.id)).find((n) => n.kind === 'recordatorio');
    await ctx.ownerPool.query("UPDATE notices SET status='enviando' WHERE id=$1", [original.id]);
    const moved = await ctx.request('POST', `/api/appointments/${appointment.id}/reschedule`, { date: appointment.date, start: '08:35', notify: true }, ctx.cookies.recepcion);
    assert.equal(moved.statusCode, 200, moved.body);
    let reminders = (await forAppointment(appointment.id)).filter((n) => n.kind === 'recordatorio');
    assert.equal(reminders.find((n) => n.id === original.id).status, 'omitido');
    assert.equal(reminders.filter((n) => n.status === 'pendiente').length, 1);
    const pending = reminders.find((n) => n.status === 'pendiente');
    assert.equal(pending.send_after.getTime(), appointmentTime(moved.json()) - 24 * 3_600_000);

    const confirmed = await ctx.request('POST', `/api/appointments/${appointment.id}/status`, { status: 'confirmada', notify: true }, ctx.cookies.recepcion);
    assert.equal(confirmed.statusCode, 200, confirmed.body);
    reminders = (await forAppointment(appointment.id)).filter((n) => n.kind === 'recordatorio');
    assert.equal(reminders.find((n) => n.status === 'pendiente').id, pending.id);
    const cancelled = await ctx.request('POST', `/api/appointments/${appointment.id}/status`, { status: 'cancelada', notify: true }, ctx.cookies.recepcion);
    assert.equal(cancelled.statusCode, 200, cancelled.body);
    const notices = await forAppointment(appointment.id);
    assert.ok(notices.filter((n) => n.kind === 'recordatorio').every((n) => n.status === 'omitido'));
    assert.ok(notices.some((n) => n.kind === 'cancelada' && n.audience === 'paciente'));
  });

  test('guardar ajustes recalcula los recordatorios y respeta los canales configurados para el equipo', async () => {
    const appointment = await book(15, { notify: false });
    const value = {
      ...originalSettings, reminderHours: 48,
      team: { ...originalSettings.team, onNew: false, whatsapp: '3158026916' },
      whatsapp: { ...originalSettings.whatsapp, equipoCambio: 'equipo_cambio' },
    };
    assert.equal((await saveNotifications(value, 'recepcion')).statusCode, 403);
    const saved = await saveNotifications(value);
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal(saved.json().reminderHours, 48);
    const reminder = (await forAppointment(appointment.id)).find((n) => n.kind === 'recordatorio');
    assert.equal(reminder.send_after.getTime(), appointmentTime(appointment) - 48 * 3_600_000);

    const next = await book(16, { notify: false });
    assert.ok(!(await forAppointment(next.id)).some((n) => n.kind === 'nueva' || n.kind === 'reserva'));
    const moved = await ctx.request('POST', `/api/appointments/${next.id}/reschedule`, { date: next.date, start: '08:35', notify: false }, ctx.cookies.recepcion);
    assert.equal(moved.statusCode, 200, moved.body);
    const notices = await forAppointment(next.id);
    assert.deepEqual(notices.filter((n) => n.audience === 'equipo' && n.kind === 'cambio').map((n) => n.channel).sort(), ['email', 'whatsapp']);
    assert.ok(!notices.some((n) => n.kind === 'reprogramada' && n.audience === 'paciente'));
    assert.equal((await saveNotifications(originalSettings)).statusCode, 200);
  });

  test('la lectura de la campana se comparte con los otros roles del equipo', async () => {
    const appointment = await book(20, { publicBooking: true });
    const list = await ctx.request('GET', '/api/alerts', undefined, ctx.cookies.admin);
    assert.equal(list.statusCode, 200, list.body);
    const { items, unread } = list.json();
    const alert = items.find((a) => a.appointmentId === appointment.id);
    assert.equal(alert.read, false);
    assert.ok(unread > 0);
    const read = await ctx.request('POST', `/api/alerts/${alert.id}/read`, undefined, ctx.cookies.consulta);
    assert.equal(read.statusCode, 200, read.body);
    assert.equal(read.json().unread, unread - 1);
    assert.equal((await ctx.bootstrap('recepcion')).alerts.items.find((a) => a.id === alert.id).read, true);
    const all = await ctx.request('POST', '/api/alerts/read-all', undefined, ctx.cookies.recepcion);
    assert.equal(all.statusCode, 200, all.body);
    assert.equal(all.json().unread, 0);
    assert.equal((await ctx.request('GET', '/api/alerts', undefined, ctx.cookies.contenido)).statusCode, 403);
  });
});
