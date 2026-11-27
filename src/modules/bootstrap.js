import { settings, userView } from '../lib/core.js';
import { listCollection } from './catalog.js';

/** Roles que editan el catálogo de productos; ven también los inactivos. */
const STORE_STAFF = ['admin','recepcion'];

export async function bootstrapRoutes(app) {
  app.get('/api/bootstrap', async (req) => {
    const editorial = ['admin','contenido'].includes(req.user?.role);
    const admin = req.user?.role === 'admin';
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
    if (admin) {
      result.users = (await app.pg.query('SELECT * FROM users ORDER BY created_at,id')).rows.map(userView);
      result.security = await settings(app.pg, 'security');
    }
    return result;
  });
}
