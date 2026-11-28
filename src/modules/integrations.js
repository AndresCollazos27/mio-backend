import { timingSafeEqual } from 'node:crypto';
import { transaction } from '../db/pool.js';
import { dayState, isBookable, serviceConfig, slotsFor } from '../lib/availability.js';
import { audit, fail, hash, parse, saveSetting, settings, z } from '../lib/core.js';
import { addDays, today } from '../lib/dates.js';
import { isoDate, settingSchemas } from '../lib/schemas.js';
import { stamp } from './appointment-view.js';
import { publicBookingInput } from './appointments.routes.js';
import { busyEntries, createAppointment } from './appointments.js';
import { publish } from './events.js';

const paulaRoutes = ['/api/integrations/paula/availability', '/api/integrations/paula/bookings'];
const loopback = ['127.0.0.1', '::ffff:127.0.0.1', '::1'];
const availabilityQuery = z.object({ from: isoDate.optional(), days: z.coerce.number().int().min(1).max(62).default(35) });
export const paulaBookingInput = publicBookingInput.omit({ serviceId: true, specialistId: true });

export function authorizeIntegration(req) {
  if (!paulaRoutes.includes(req.routeOptions.url)) return false;
  const key = req.server.config.PAULA_SITE_KEY;
  if (!key || !loopback.includes(req.raw.socket.remoteAddress)) fail(404, 'Ruta no encontrada.', 'NOT_FOUND');
  const given = /^Bearer ([\x21-\x7e]{1,256})$/i.exec(req.headers.authorization ?? '')?.[1];
  if (!given || !timingSafeEqual(Buffer.from(hash(given), 'hex'), Buffer.from(hash(key), 'hex'))) {
    fail(401, 'Credencial de integración inválida.', 'UNAUTHORIZED');
  }
  return true;
}

/**
 * Cupo del puente por paciente: el backend de la Dra. Paula reenvía la IP de quien reserva (X-Client-IP) y solo se
 * usa si la clave es válida. Así un abuso desde una IP no agota el cupo de todos y apaga la agenda en línea.
 */
export function bridgeClient(req) {
  try {
    if (authorizeIntegration(req)) {
      const ip = String(req.headers['x-client-ip'] ?? '');
      return `paula:${/^[0-9a-f.:]{2,45}$/i.test(ip) ? ip.toLowerCase() : 'sin-ip'}`;
    }
  } catch {
    /* clave inválida o conexión no local: la rechaza el hook de autorización */
  }
  return `paula-anon:${req.raw.socket.remoteAddress}`;
}

/** Contador de ventana fija (en memoria, un solo proceso): true mientras no se pase de `max` en `ms`. */
function windowCounter(max, ms) {
  let start = Date.now();
  let count = 0;
  return () => {
    if (Date.now() - start >= ms) {
      start = Date.now();
      count = 0;
    }
    count += 1;
    return count <= max;
  };
}

export async function integrationView(db, value) {
  const integrations = value ?? await settings(db, 'integrations');
  const { rows: [last] } = await db.query("SELECT code, date, start, status, created_at FROM appointments WHERE source='sitio-paula' ORDER BY created_at DESC, id DESC LIMIT 1");
  const lastBooking = last ? { code: last.code, date: last.date, start: last.start.slice(0, 5), status: last.status, createdAt: stamp(last.created_at) } : null;
  return { ...integrations, lastBooking };
}

async function details(db, { serviceId, specialistId }) {
  const [{ rows: [service] }, { rows: [specialist] }, contact] = await Promise.all([
    db.query('SELECT s.id, s.name, s.active AND c.active AS active FROM services s JOIN service_categories c ON c.id=s.category_id WHERE s.id=$1', [serviceId]),
    db.query(`SELECT sp.name, sp.data->>'title' AS title, sp.active,
      EXISTS (SELECT 1 FROM specialist_services WHERE specialist_id=sp.id AND service_id=$2) AS offers
      FROM specialists sp WHERE sp.id=$1`, [specialistId, serviceId]),
    settings(db, 'contact'),
  ]);
  const sede = { name: 'MÍO', address: contact.address, city: contact.city, mapUrl: contact.mapUrl };
  return { service, specialist, sede };
}

async function paulaSettings(db, lock = false) {
  const { rows: [row] } = await db.query(`SELECT data FROM settings WHERE key='integrations'${lock ? ' FOR SHARE' : ''}`);
  const paula = row?.data?.paula;
  if (!paula?.active) fail(503, 'La agenda en línea de la Dra. Paula está desactivada.', 'INTEGRATION_OFF');
  return paula;
}

export async function integrationRoutes(app) {
  const admin = app.requireRoles('admin');
  const integrationLimit = { keyGenerator: bridgeClient };
  // Techo global de reservas del puente (por si se filtra la clave), muy por encima del uso normal. No es un segundo
  // limitador de @fastify/rate-limit: el plugin corre uno solo por petición y anularía el cupo por paciente.
  const bookingCeiling = windowCounter(600, 3_600_000);

  app.get(paulaRoutes[0], { config: { rateLimit: { ...integrationLimit, max: 600, timeWindow: '1 minute' } } }, async (req) => {
    const { from = today(), days } = parse(availabilityQuery, req.query);
    const paula = await paulaSettings(app.pg);
    const { serviceId, specialistId } = paula;
    const { service, specialist, sede } = await details(app.pg, paula);
    const agenda = await settings(app.pg, 'agenda');
    const result = {
      available: Boolean(isBookable(agenda, service) && specialist?.active && specialist.offers),
      service: service ? { name: service.name, minutes: serviceConfig(agenda, serviceId).minutes } : null,
      specialist: specialist ? { name: specialist.name, title: specialist.title || '' } : null,
      sede,
      days: [],
    };
    if (!result.available) return result;
    const date = today();
    const last = addDays(date, agenda.settings.maxDaysAhead);
    const start = from > date ? from : date;
    if (start > last) return result;
    const end = addDays(from, days - 1);
    const appointments = end >= start ? await busyEntries(app.pg, start, end < last ? end : last) : [];
    const context = { agenda, appointments, serviceId, publicView: true };
    result.days = Array.from({ length: days }, (_, i) => addDays(from, i))
      .filter((day) => day <= last)
      .map((day) => ({
        date: day,
        state: dayState({ ...context, providers: [specialistId], date: day }).state,
        times: slotsFor({ ...context, who: specialistId, date: day }).filter((slot) => slot.free).map((slot) => slot.time),
      }));
    return result;
  });

  app.post(paulaRoutes[1], { config: { rateLimit: { ...integrationLimit, max: 20, timeWindow: '1 hour' } } }, async (req, reply) => {
    if (!bookingCeiling()) fail(429, 'Demasiadas solicitudes. Intenta más tarde.', 'RATE_LIMITED');
    const integrationRef = parse(z.uuid(), req.headers['idempotency-key']).toLowerCase();
    const booking = parse(paulaBookingInput, req.body);
    const result = await transaction(app.pg, async (db) => {
      const { serviceId, specialistId } = await paulaSettings(db, true);
      if (!serviceId || !specialistId) fail(503, 'La agenda en línea de la Dra. Paula requiere configuración.', 'INTEGRATION_OFF');
      const saved = await createAppointment(db, { ...booking, serviceId, specialistId }, { source: 'sitio-paula', publicRules: true, integrationRef });
      const { code, date, start, minutes, status } = saved;
      const { service, specialist, sede } = await details(db, saved);
      return {
        appointment: { code, date, start, minutes, status },
        service: { name: service.name, minutes },
        specialist: { name: specialist.name, title: specialist.title || '' },
        sede,
      };
    });
    return reply.code(201).send(result);
  });

  app.get('/api/integrations', { preHandler: admin }, () => integrationView(app.pg));
  app.put('/api/integrations', { preHandler: admin }, async (req) => {
    const integrations = parse(settingSchemas.integrations, req.body);
    const { active, serviceId, specialistId } = integrations.paula;
    if (active && (!serviceId || !specialistId)) fail(400, 'Elige el servicio y especialista de la integración.', 'VALIDATION');
    return transaction(app.pg, async (db) => {
      await settings(db, 'integrations', true);
      const { service, specialist } = await details(db, integrations.paula);
      if ((serviceId && !service) || (specialistId && !specialist) || (active && !specialist?.offers)) {
        fail(400, 'Elige un especialista que ofrezca el servicio seleccionado.', 'VALIDATION');
      }
      await saveSetting(db, 'integrations', integrations);
      await audit(db, req.user, 'integrations.update');
      await publish(db, ['integrations']);
      return integrationView(db, integrations);
    });
  });
}
