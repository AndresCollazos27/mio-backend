import { transaction } from '../db/pool.js';
import { settings, userView } from '../lib/core.js';
import { listCollection } from './catalog.js';
import { orderLock, orderViews, releaseExpired } from './orders.js';

export async function bootstrapRoutes(app) {
  app.get('/api/bootstrap', async (req) => {
    await transaction(app.pg, async (db) => { await orderLock(db); await releaseExpired(db); });
    const editorial = ['admin','contenido'].includes(req.user?.role);
    const sales = ['admin','ventas','consulta'].includes(req.user?.role);
    const admin = req.user?.role === 'admin';
    const result = { ready: true, orders: [], orderSummary: null, users: [], weeklySales: Array(8).fill(0), security: { twoFactor: false, idleMinutes: 30 } };
    for (const key of ['content','contact','seo','store']) result[key] = await settings(app.pg, key);
    result.store.payment = { ...result.store.payment, mode: app.config.PAYMENT_MODE === 'local' ? 'local' : 'deshabilitado', methods: app.config.PAYMENT_MODE === 'local' ? 'Pago local de prueba · sin cobros reales' : 'Pendiente de configuración' };
    for (const key of ['categories','services','specialists','productCategories','products']) result[key] = await listCollection(app.pg, key, key === 'products' && sales);
    if (!editorial) {
      result.categories = result.categories.filter((v) => v.active);
      result.services = result.services.filter((v) => v.active && result.categories.some((c) => c.id === v.categoryId));
      result.specialists = result.specialists.filter((v) => v.active).map((s) => ({ ...s, services: s.services.filter((serviceId) => result.services.some((v) => v.id === serviceId)) }));
      result.content.slides = result.content.slides.filter((v) => v.active);
    }
    if (!['admin','ventas'].includes(req.user?.role)) {
      result.productCategories = result.productCategories.filter((v) => v.active);
      result.products = result.products.filter((v) => v.active && result.productCategories.some((c) => c.id === v.categoryId));
    }
    if (sales) {
      // El inicio muestra una ventana reciente; el historial completo se consulta paginado.
      const rows = (await app.pg.query('SELECT * FROM orders ORDER BY created_at DESC,id DESC LIMIT 100')).rows;
      result.orders = await orderViews(app.pg, rows, app.config.PAYMENT_MODE === 'local');
      const stats = (await app.pg.query(`SELECT count(*)::int AS total,
        COALESCE(sum(total) FILTER(WHERE payment_status='aprobado' AND payment_updated_at>=date_trunc('month',now(),'America/Bogota')),0)::bigint AS month_total,
        count(*) FILTER(WHERE payment_status='aprobado' AND payment_updated_at>=date_trunc('month',now(),'America/Bogota'))::int AS month_count,
        count(*) FILTER(WHERE payment_status='aprobado' AND payment_updated_at>=now()-interval '7 days')::int AS week_count,
        count(*) FILTER(WHERE payment_status='aprobado' AND shipping_status IN ('pendiente','en-preparacion','listo'))::int AS to_ship,
        count(*) FILTER(WHERE payment_status='aprobado' AND shipping_status IN ('pendiente','en-preparacion','listo') AND delivery->>'mode'='sede')::int AS pickup
        FROM orders`)).rows[0];
      result.orderSummary = { total: stats.total, monthTotal: Number(stats.month_total), monthCount: stats.month_count, weekCount: stats.week_count, toShipCount: stats.to_ship, pickup: stats.pickup };
      const weeks = (await app.pg.query(`SELECT w.week,COALESCE(sum(o.total),0)::bigint AS total FROM
        generate_series(date_trunc('week',now(),'America/Bogota')-interval '7 weeks',date_trunc('week',now(),'America/Bogota'),interval '1 week') w(week)
        LEFT JOIN orders o ON o.payment_status='aprobado' AND o.payment_updated_at>=w.week AND o.payment_updated_at<w.week+interval '1 week'
        GROUP BY w.week ORDER BY w.week`)).rows;
      result.weeklySales = weeks.map((w) => Number(w.total));
    }
    if (admin) {
      result.users = (await app.pg.query('SELECT * FROM users ORDER BY created_at,id')).rows.map(userView);
      result.security = await settings(app.pg, 'security');
    }
    if (!admin) delete result.store.alertsEmail;
    if (!editorial) delete result.contact.ordersEmail;
    if (!['admin','ventas'].includes(req.user?.role)) {
      result.store.payment = { mode: result.store.payment.mode, methods: result.store.payment.methods };
    }
    return result;
  });
}
