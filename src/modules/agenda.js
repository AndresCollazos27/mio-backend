import { transaction } from '../db/pool.js';
import { audit, fail, parse, saveSetting, settings } from '../lib/core.js';
import { settingSchemas } from '../lib/schemas.js';
import { publish } from './events.js';

export function publicAgenda(agenda) {
  const closures = agenda.closures.map(({ reason, ...closure }) => ({
    ...closure, reason: closure.who === 'todos' ? reason : '',
  }));
  return { ...agenda, closures };
}

/**
 * Al borrar un servicio o un especialista, lo quita de la agenda (configuración, horario y cierres) y, si era el de
 * la integración con el sitio de la Dra. Paula, apaga la integración. Sin esto, PUT /api/agenda rechazaría para
 * siempre la referencia que el panel ya no muestra. Corre en la misma transacción que el borrado.
 */
export async function forgetInAgenda(db, key, itemId) {
  const agenda = await settings(db, 'agenda', true);
  if (agenda) {
    const next = structuredClone(agenda);
    if (key === 'services') delete next.services[itemId];
    else {
      delete next.schedules[itemId];
      next.closures = next.closures.filter((closure) => closure.who !== itemId);
    }
    await saveSetting(db, 'agenda', next);
  }
  const integrations = await settings(db, 'integrations', true);
  const field = key === 'services' ? 'serviceId' : 'specialistId';
  if (integrations?.paula?.[field] === itemId) {
    await saveSetting(db, 'integrations', { ...integrations, paula: { ...integrations.paula, active: false, [field]: null } });
  }
  await publish(db, ['agenda']);
}

export async function agendaRoutes(app) {
  app.get('/api/agenda', { preHandler: app.requireRoles('admin', 'recepcion', 'consulta') }, () => settings(app.pg, 'agenda'));

  app.put('/api/agenda', { preHandler: app.requireRoles('admin') }, async (req) => {
    const agenda = parse(settingSchemas.agenda, req.body);
    return transaction(app.pg, async (db) => {
      await settings(db, 'agenda', true);
      const serviceIds = Object.keys(agenda.services);
      const specialistIds = [...new Set([
        ...Object.keys(agenda.schedules).filter((who) => who !== 'sede'),
        ...agenda.closures.map((closure) => closure.who).filter((who) => who !== 'todos' && who !== 'sede'),
      ])];
      const services = await db.query('SELECT id FROM services WHERE id = ANY($1::text[]) FOR KEY SHARE', [serviceIds]);
      const specialists = await db.query('SELECT id FROM specialists WHERE id = ANY($1::text[]) FOR KEY SHARE', [specialistIds]);
      if (services.rowCount !== serviceIds.length) fail(400, 'La agenda incluye un servicio que ya no existe.', 'VALIDATION');
      if (specialists.rowCount !== specialistIds.length) fail(400, 'La agenda incluye un especialista que ya no existe.', 'VALIDATION');
      await saveSetting(db, 'agenda', agenda);
      await audit(db, req.user, 'agenda.update');
      await publish(db, ['agenda']);
      return agenda;
    });
  });
}
