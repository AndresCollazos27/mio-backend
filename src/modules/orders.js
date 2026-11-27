import { randomBytes } from 'node:crypto';
import { transaction } from '../db/pool.js';
import { audit, fail, hash, id, parse, settings, token, z } from '../lib/core.js';
import { orderSchema } from '../lib/schemas.js';
import { enqueueMail } from './mail.js';

const SALES = ['admin','ventas','consulta'];
export const orderLock = (db) => db.query('SELECT pg_advisory_xact_lock(731104)');
export async function orderView(db, row, local, preloadedItems) {
  const items = preloadedItems ?? (await db.query('SELECT product_id AS "productId",name,price,qty FROM order_items WHERE order_id=$1 ORDER BY product_id', [row.id])).rows;
  return { id: row.id, ref: row.ref, createdAt: row.created_at.toISOString(), customer: row.customer, delivery: row.delivery,
    items, subtotal: row.subtotal, shippingFee: row.shipping_fee, total: row.total,
    payment: { status: row.payment_status, ref: row.payment_ref, method: row.payment_method, updatedAt: row.payment_updated_at.toISOString(), local },
    shipping: { status: row.shipping_status, history: row.shipping_history } };
}

export async function orderViews(db, rows, local) {
  if (!rows.length) return [];
  const itemsByOrder = new Map(rows.map((row) => [row.id, []]));
  const items = (await db.query('SELECT order_id AS "orderId",product_id AS "productId",name,price,qty FROM order_items WHERE order_id=ANY($1::text[]) ORDER BY order_id,product_id', [rows.map((row) => row.id)])).rows;
  for (const { orderId, ...item } of items) itemsByOrder.get(orderId).push(item);
  return Promise.all(rows.map((row) => orderView(db, row, local, itemsByOrder.get(row.id))));
}

async function releaseReservation(db, order) {
  if (!order.reservation_active) return;
  const lines = (await db.query('SELECT product_id,qty FROM order_items WHERE order_id=$1 ORDER BY product_id', [order.id])).rows;
  for (const line of lines) await db.query('UPDATE products SET reserved=reserved-$2 WHERE id=$1', [line.product_id, line.qty]);
  await db.query('UPDATE orders SET reservation_active=false WHERE id=$1', [order.id]);
  order.reservation_active = false;
}

export async function releaseExpired(db) {
  const rows = (await db.query('SELECT * FROM orders WHERE reservation_active AND reservation_expires_at<=now() ORDER BY id FOR UPDATE')).rows;
  for (const row of rows) await releaseReservation(db, row);
}

async function authorizedOrder(app, req, db, lock = false, allowStaff = true) {
  const row = (await db.query(`SELECT * FROM orders WHERE ref=$1${lock ? ' FOR UPDATE' : ''}`, [req.params.ref])).rows[0];
  const access = req.headers['x-order-token'];
  if (!row || !((allowStaff && SALES.includes(req.user?.role)) || (typeof access === 'string' && access.length === 64 && hash(access) === row.access_hash))) fail(404, 'No encontramos este pedido.', 'NOT_FOUND');
  return row;
}

export async function ordersRoutes(app) {
  const local = app.config.PAYMENT_MODE === 'local';
  app.post('/api/orders', { config: { rateLimit: { max: 20, timeWindow: '1 hour' } } }, async (req, reply) => {
    if (!local) fail(503, 'El pago en línea todavía no está disponible.', 'PAYMENTS_DISABLED');
    const body = parse(orderSchema, req.body);
    const result = await transaction(app.pg, async (db) => {
      await orderLock(db);
      await releaseExpired(db);
      const quantities = new Map();
      for (const line of body.items) quantities.set(line.productId, (quantities.get(line.productId) || 0) + line.qty);
      if ([...quantities.values()].some((n) => n > 100)) fail(400, 'La cantidad máxima por producto es 100.', 'VALIDATION');
      const lines = [];
      for (const [productId, qty] of [...quantities.entries()].sort(([a],[b]) => a.localeCompare(b))) {
        const p = (await db.query('SELECT p.*,c.active AS category_active FROM products p JOIN product_categories c ON c.id=p.category_id WHERE p.id=$1 FOR UPDATE OF p', [productId])).rows[0];
        if (!p?.active || !p.category_active) fail(409, 'Uno de los productos ya no está disponible.', 'PRODUCT_UNAVAILABLE');
        if (p.stock - p.reserved < qty) fail(409, `Quedan ${p.stock - p.reserved} unidades disponibles de «${p.name}».`, 'INSUFFICIENT_STOCK');
        lines.push({ productId, qty, name: p.name, price: p.price });
      }
      const store = await settings(db, 'store');
      if (store.legal.terminos.required && !body.consent.terms) fail(400, 'Debes aceptar los términos y condiciones para continuar.', 'CONSENT_REQUIRED');
      if (store.legal.datos.required && !body.consent.data) fail(400, 'Debes autorizar el tratamiento de datos para continuar.', 'CONSENT_REQUIRED');
      if (body.consent.termsVersion !== store.legal.terminos.updatedAt || body.consent.dataVersion !== store.legal.datos.updatedAt) {
        fail(409, 'Los textos legales cambiaron. Recarga y revisa la versión actual antes de continuar.', 'LEGAL_CHANGED');
      }
      const subtotal = lines.reduce((sum, l) => sum + l.price * l.qty, 0);
      const fee = body.delivery.mode === 'domicilio' ? store.shippingFee : 0;
      if (subtotal + fee > 2000000000) fail(400, 'El total excede el máximo permitido.', 'VALIDATION');
      const orderId = id('OR');
      const accessToken = token();
      const ref = `MIO-${new Date().getFullYear()}-${randomBytes(10).toString('hex').toUpperCase()}`;
      const at = new Date().toISOString();
      const consent = { ...body.consent, at, termsVersion: store.legal.terminos.updatedAt, dataVersion: store.legal.datos.updatedAt };
      const row = (await db.query(`INSERT INTO orders(id,ref,access_hash,customer,delivery,subtotal,shipping_fee,total,shipping_history,reservation_expires_at,consent)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,now()+make_interval(mins=>$10),$11) RETURNING *`,
      [orderId, ref, hash(accessToken), body.customer, body.delivery, subtotal, fee, subtotal + fee, JSON.stringify([{ status: 'pendiente', at }]), app.config.ORDER_RESERVATION_MINUTES, consent])).rows[0];
      for (const line of lines) {
        await db.query('INSERT INTO order_items(order_id,product_id,name,price,qty) VALUES ($1,$2,$3,$4,$5)', [orderId, line.productId, line.name, line.price, line.qty]);
        await db.query('UPDATE products SET reserved=reserved+$2 WHERE id=$1', [line.productId, line.qty]);
      }
      await audit(db, null, 'orders.create', orderId);
      return { order: await orderView(db, row, local), checkoutUrl: `/pago/${ref}`, accessToken };
    });
    return reply.code(201).send(result);
  });
  app.get('/api/orders/:ref', async (req) => orderView(app.pg, await authorizedOrder(app, req, app.pg), local));
  app.get('/api/orders', { preHandler: app.requireRoles(...SALES) }, async (req) => {
    const { limit, offset, q, range, pay, ship } = parse(z.object({
      limit: z.coerce.number().int().min(1).max(200).default(100),
      offset: z.coerce.number().int().min(0).default(0),
      q: z.string().trim().max(200).default(''),
      range: z.enum(['todo', 'hoy', '7', '30']).default('todo'),
      pay: z.enum(['todos', 'pendiente', 'aprobado', 'rechazado', 'anulado', 'error']).default('todos'),
      ship: z.enum(['todos', 'pendiente', 'en-preparacion', 'enviado', 'listo', 'entregado', 'cancelado']).default('todos'),
    }).strict(), req.query);
    const conditions = [];
    const values = [];
    const parameter = (value) => { values.push(value); return `$${values.length}`; };
    if (q) {
      const search = parameter(`%${q.replace(/[\\%_]/g, '\\$&')}%`);
      conditions.push(`(ref ILIKE ${search} OR customer->>'name' ILIKE ${search})`);
    }
    if (range === 'hoy') conditions.push("created_at >= date_trunc('day', now())");
    else if (range !== 'todo') conditions.push(`created_at >= now()-make_interval(days=>${parameter(Number(range))}::int)`);
    if (pay !== 'todos') conditions.push(`payment_status=${parameter(pay)}`);
    if (ship !== 'todos') conditions.push(`shipping_status=${parameter(ship)}`);
    const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
    const rowValues = [...values, limit, offset];
    const [countResult, rowsResult] = await Promise.all([
      app.pg.query(`SELECT count(*) AS total FROM orders${where}`, values),
      app.pg.query(`SELECT * FROM orders${where} ORDER BY created_at DESC,id DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`, rowValues),
    ]);
    return { items: await orderViews(app.pg, rowsResult.rows, local), total: Number(countResult.rows[0].total), limit, offset };
  });
  app.post('/api/orders/:ref/payments/local', { config: { rateLimit: { max: 30, timeWindow: '15 minutes' } } }, async (req) => {
    if (!local || app.config.isProd) fail(404, 'Ruta no encontrada.', 'NOT_FOUND');
    const body = parse(z.object({ status: z.enum(['aprobado','pendiente','rechazado','anulado','error']), method: z.enum(['Tarjeta','PSE','Billetera digital']).default('Tarjeta') }).strict(), req.body);
    return transaction(app.pg, async (db) => {
      await orderLock(db);
      await releaseExpired(db);
      const row = await authorizedOrder(app, req, db, true, false);
      if (row.payment_status !== 'pendiente') {
        if (row.payment_status !== body.status) fail(409, 'El pago ya tiene un resultado definitivo.', 'PAYMENT_FINAL');
        return orderView(db, row, local);
      }
      if (body.status === 'aprobado') {
        const lines = (await db.query('SELECT * FROM order_items WHERE order_id=$1 ORDER BY product_id', [row.id])).rows;
        for (const line of lines) {
          const p = (await db.query('SELECT * FROM products WHERE id=$1 FOR UPDATE', [line.product_id])).rows[0];
          const available = p.stock - p.reserved + (row.reservation_active ? line.qty : 0);
          if (available < line.qty) fail(409, 'Venció la reserva y ya no hay unidades suficientes. Crea otro pedido.', 'RESERVATION_EXPIRED');
          await db.query('UPDATE products SET stock=stock-$2,reserved=reserved-$3 WHERE id=$1', [p.id, line.qty, row.reservation_active ? line.qty : 0]);
        }
        await db.query('UPDATE orders SET reservation_active=false WHERE id=$1', [row.id]);
        row.reservation_active = false;
      } else if (body.status !== 'pendiente') await releaseReservation(db, row);
      const eventId = id('LOCAL');
      const finalRef = row.payment_ref || eventId;
      const failed = ['rechazado','anulado','error'].includes(body.status);
      const history = failed ? [...row.shipping_history, { status: 'cancelado', at: new Date().toISOString() }] : row.shipping_history;
      const updated = (await db.query(`UPDATE orders SET payment_status=$2,payment_ref=$3,payment_method=$4,payment_updated_at=now(),shipping_status=$5,shipping_history=$6 WHERE id=$1 RETURNING *`,
        [row.id, body.status, finalRef, body.method, failed ? 'cancelado' : row.shipping_status, JSON.stringify(history)])).rows[0];
      await db.query('INSERT INTO payment_events(id,order_id,status) VALUES ($1,$2,$3)', [eventId, row.id, body.status]);
      // Modificar solo el campo del evento evita pisar cambios concurrentes del panel.
      const store = (await db.query("UPDATE settings SET data=jsonb_set(data,'{payment,lastEvent}',to_jsonb($1::text),true),updated_at=now() WHERE key='store' RETURNING data", [new Date().toISOString()])).rows[0].data;
      if (body.status !== row.payment_status) {
        await enqueueMail(db, row.customer.email, `MIO · Pago ${body.status} · ${row.ref}`, `Hola ${row.customer.name},\n\nEl pago de prueba de tu pedido ${row.ref} está ${body.status}.\nTotal: $${row.total.toLocaleString('es-CO')} COP.\n\nEste es un pago local de prueba; no se realizó ningún cobro real.`);
        if (body.status === 'aprobado' && store.alertsEmail) await enqueueMail(db, store.alertsEmail, `MIO · Nuevo pedido aprobado · ${row.ref}`, `Pedido ${row.ref}\nCliente: ${row.customer.name}\nTotal: $${row.total.toLocaleString('es-CO')} COP\nConsulta el pedido en ${app.config.publicAppUrl}/admin/compras?ref=${row.ref}`);
      }
      await audit(db, req.user, `payments.local.${body.status}`, row.id);
      return orderView(db, updated, local);
    });
  });
  app.patch('/api/orders/:id/shipping', { preHandler: app.requireRoles('admin','ventas') }, async (req) => {
    const { status } = parse(z.object({ status: z.enum(['pendiente','en-preparacion','enviado','listo','entregado','cancelado']) }).strict(), req.body);
    return transaction(app.pg, async (db) => {
      const row = (await db.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [req.params.id])).rows[0];
      if (!row) fail(404, 'No encontramos el pedido.', 'NOT_FOUND');
      if (row.payment_status !== 'aprobado') fail(409, 'La entrega solo se puede cambiar con un pago aprobado.', 'PAYMENT_REQUIRED');
      if (row.shipping_status === status) return orderView(db, row, local);
      if (status === 'enviado' && row.delivery.mode !== 'domicilio') fail(409, 'Este pedido se recoge en sede.', 'INVALID_SHIPPING');
      if (status === 'listo' && row.delivery.mode !== 'sede') fail(409, 'Este pedido se entrega a domicilio.', 'INVALID_SHIPPING');
      const transitions = {
        pendiente: ['en-preparacion','cancelado'],
        'en-preparacion': [row.delivery.mode === 'sede' ? 'listo' : 'enviado','cancelado'],
        enviado: ['entregado','cancelado'],
        listo: ['entregado','cancelado'],
        entregado: [],
        cancelado: [],
      };
      if (!transitions[row.shipping_status]?.includes(status)) fail(409, 'Ese cambio no sigue el estado actual de la entrega.', 'INVALID_SHIPPING_TRANSITION');
      const history = [...row.shipping_history, { status, at: new Date().toISOString() }];
      const updated = (await db.query('UPDATE orders SET shipping_status=$2,shipping_history=$3 WHERE id=$1 RETURNING *', [row.id, status, JSON.stringify(history)])).rows[0];
      await enqueueMail(db, row.customer.email, `MIO · Entrega ${status} · ${row.ref}`, `Hola ${row.customer.name},\n\nTu pedido ${row.ref} cambió a: ${status}.\nGracias por comprar en MIO.`);
      await audit(db, req.user, `shipping.${status}`, row.id);
      return orderView(db, updated, local);
    });
  });
}
