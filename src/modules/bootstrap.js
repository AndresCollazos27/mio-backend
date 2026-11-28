import { settings, userView } from '../lib/core.js';
import { addDays, today } from '../lib/dates.js';
import { publicAgenda } from './agenda.js';
import { busyEntries, listAppointments } from './appointments.js';
import { listCollection } from './catalog.js';
import { integrationView } from './integrations.js';
import { listAlerts } from './alerts.js';
import { noticeLog } from './notices.js';

/** Roles que editan el catálogo de productos; ven también los inactivos. */
const STORE_STAFF = ['admin','recepcion'];

export async function bootstrapRoutes(app) {
  app.get('/api/bootstrap', async (req) => {
    const editorial = ['admin','contenido'].includes(req.user?.role);
    const admin = req.user?.role === 'admin';
    const bookingStaff = ['admin','recepcion','consulta'].includes(req.user?.role);
    const result = { ready: true, users: [], security: { twoFactor: false, idleMinutes: 30 } };
    for (const key of ['content','contact','seo','store']) result[key] = await settings(app.pg, key);
    for (const key of ['categories','services','specialists','productCategories','products']) result[key] = await listCollection(app.pg, key);
    if (!editorial) {
      result.categories = result.categories.filter((v) => v.active);
      result.services = result.services.filter((v) => v.active && result.categories.some((c) => c.id === v.categoryId));
      result.specialists = result.specialists.filter((v) => v.active).map((s) => ({ ...s, services: s.services.filter((serviceId) => result.services.some((v) => v.id === serviceId)) }));
      result.content.slides = result.content.slides.filter((v) => v.active);
    }
    if (!STORE_STAFF.includes(req.user?.role)) {
      result.productCategories = result.productCategories.filter((v) => v.active);
      result.products = result.products.filter((v) => v.active && result.productCategories.some((c) => c.id === v.categoryId));
    }
    const date = today();
    const agenda = await settings(app.pg, 'agenda');
    const notificationSettings = await settings(app.pg, 'notifications');
    result.agenda = bookingStaff ? agenda : publicAgenda(agenda);
    result.notificationSettings = bookingStaff ? notificationSettings : { channels: notificationSettings.channels };
    if (bookingStaff) {
      [result.appointments, result.notifications, result.alerts] = await Promise.all([
        listAppointments(app.pg, { from: addDays(date, -90) }), noticeLog(app.pg), listAlerts(app.pg),
      ]);
    }
    // Visitantes y el rol contenido solo ven ocupaciones anónimas, para que /agendar no ofrezca horas tomadas.
    else result.appointments = await busyEntries(app.pg, date, addDays(date, agenda.settings.maxDaysAhead));
    if (admin) {
      result.users = (await app.pg.query('SELECT * FROM users ORDER BY created_at,id')).rows.map(userView);
      result.security = await settings(app.pg, 'security');
      result.integrations = await integrationView(app.pg);
      result.providers = app.messaging.status();
    }
    return result;
  });
}
