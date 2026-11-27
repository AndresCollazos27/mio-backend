import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestContext } from './helpers.js';
import { orderViews } from '../src/modules/orders.js';

let context;
before(async () => { context = await createTestContext('business'); });
after(async () => { await context?.close(); });

const customer = { name: 'Prueba de negocio', docType: 'CC', doc: '1234567890', email: 'negocio@mio.test', phone: '3001234567' };
async function createOrder(mode = 'domicilio', customerName = customer.name) {
  const store = (await context.bootstrap()).store;
  const response = await context.request('POST', '/api/orders', {
    customer: { ...customer, name: customerName },
    delivery: { mode, address: mode === 'domicilio' ? 'Calle de prueba 10' : '', city: mode === 'domicilio' ? 'Popayán' : '', notes: '' },
    items: [{ productId: 'PR-1001', qty: 1 }],
    consent: { terms: true, data: true, termsVersion: store.legal.terminos.updatedAt, dataVersion: store.legal.datos.updatedAt },
  });
  assert.equal(response.statusCode, 201, response.body);
  return response.json();
}
const pay = (order, status = 'aprobado') => context.request('POST', `/api/orders/${order.order.ref}/payments/local`, { status, method: 'PSE' }, undefined, { 'x-order-token': order.accessToken });
const shipping = (order, status) => context.request('PATCH', `/api/orders/${order.order.id}/shipping`, { status }, context.cookies.ventas);
async function approve(mode) {
  const order = await createOrder(mode);
  const response = await pay(order);
  assert.equal(response.statusCode, 200, response.body);
  return order;
}
async function waitForSettingsWaiters(number) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const { rows } = await context.ownerPool.query("SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE '%settings%' AND pid<>pg_backend_pid()");
    if (rows[0].count >= number) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`No llegaron ${number} escrituras concurrentes al bloqueo de settings.`);
}

test('domicilios avanzan por preparación y envío; entregado es terminal e idempotente', async () => {
  const order = await approve('domicilio');
  assert.equal((await shipping(order, 'enviado')).statusCode, 409);
  assert.equal((await shipping(order, 'en-preparacion')).statusCode, 200);
  assert.equal((await shipping(order, 'listo')).statusCode, 409);
  assert.equal((await shipping(order, 'enviado')).statusCode, 200);
  assert.equal((await shipping(order, 'pendiente')).statusCode, 409);
  const delivered = await shipping(order, 'entregado');
  assert.equal(delivered.statusCode, 200, delivered.body);
  const beforeRepeat = (await context.pool.query('SELECT count(*)::int AS count FROM message_outbox WHERE subject LIKE $1', [`%${order.order.ref}%`])).rows[0].count;
  const repeated = await shipping(order, 'entregado');
  assert.equal(repeated.statusCode, 200, repeated.body);
  assert.deepEqual(repeated.json().shipping.history, delivered.json().shipping.history);
  const afterRepeat = (await context.pool.query('SELECT count(*)::int AS count FROM message_outbox WHERE subject LIKE $1', [`%${order.order.ref}%`])).rows[0].count;
  assert.equal(afterRepeat, beforeRepeat);
  for (const status of ['pendiente', 'en-preparacion', 'enviado', 'cancelado']) assert.equal((await shipping(order, status)).statusCode, 409, status);
});

test('recogida en sede usa listo y nunca enviado', async () => {
  const order = await approve('sede');
  assert.equal(order.order.shippingFee, 0);
  assert.equal((await shipping(order, 'en-preparacion')).statusCode, 200);
  assert.equal((await shipping(order, 'enviado')).statusCode, 409);
  assert.equal((await shipping(order, 'listo')).statusCode, 200);
  assert.equal((await shipping(order, 'enviado')).statusCode, 409);
  assert.equal((await shipping(order, 'entregado')).statusCode, 200);
  assert.equal((await shipping(order, 'listo')).statusCode, 409);
});

test('cancelar entrega es terminal y no hace un reembolso o reposición implícita', async () => {
  const order = await approve('domicilio');
  const beforeCancel = (await context.pool.query("SELECT stock FROM products WHERE id='PR-1001'")).rows[0].stock;
  const cancelled = await shipping(order, 'cancelado');
  assert.equal(cancelled.statusCode, 200, cancelled.body);
  assert.equal(cancelled.json().payment.status, 'aprobado');
  for (const status of ['pendiente', 'en-preparacion', 'enviado', 'entregado']) assert.equal((await shipping(order, status)).statusCode, 409, status);
  assert.equal((await shipping(order, 'cancelado')).statusCode, 200);
  assert.equal((await context.pool.query("SELECT stock FROM products WHERE id='PR-1001'")).rows[0].stock, beforeCancel);
});

test('reintentos de pendiente y aprobación simultánea no descuentan ni notifican dos veces', async () => {
  const beforeStock = (await context.pool.query("SELECT stock FROM products WHERE id='PR-1001'")).rows[0].stock;
  const order = await createOrder();
  const pending1 = await pay(order, 'pendiente');
  const pending2 = await pay(order, 'pendiente');
  assert.equal(pending1.statusCode, 200, pending1.body);
  assert.equal(pending2.statusCode, 200, pending2.body);
  assert.equal(pending1.json().payment.ref, pending2.json().payment.ref);
  assert.equal((await context.pool.query("SELECT stock FROM products WHERE id='PR-1001'")).rows[0].stock, beforeStock);
  const approvals = await Promise.all([pay(order), pay(order), pay(order)]);
  for (const response of approvals) assert.equal(response.statusCode, 200, response.body);
  assert.equal((await context.pool.query("SELECT stock FROM products WHERE id='PR-1001'")).rows[0].stock, beforeStock - 1);
  assert.equal((await context.pool.query("SELECT count(*)::int AS count FROM payment_events WHERE order_id=$1 AND status='aprobado'", [order.order.id])).rows[0].count, 1);
  assert.equal((await context.pool.query("SELECT count(*)::int AS count FROM message_outbox WHERE subject=$1 AND recipient=$2", [`MIO · Pago aprobado · ${order.order.ref}`, customer.email])).rows[0].count, 1);
  assert.equal((await pay(order, 'rechazado')).statusCode, 409);
});

test('el evento de pago conserva cambios de tienda que terminan antes de su escritura', async () => {
  const order = await createOrder();
  const blocker = await context.ownerPool.connect();
  let pendingPayment;
  try {
    await blocker.query('BEGIN');
    await blocker.query("SELECT data FROM settings WHERE key='store' FOR UPDATE");
    pendingPayment = Promise.resolve(pay(order, 'pendiente'));
    await waitForSettingsWaiters(1);
    await blocker.query("UPDATE settings SET data=jsonb_set(data,'{shippingFee}','34567'::jsonb) WHERE key='store'");
    await blocker.query('COMMIT');
    const response = await pendingPayment;
    assert.equal(response.statusCode, 200, response.body);
    const store = (await context.pool.query("SELECT data FROM settings WHERE key='store'")).rows[0].data;
    assert.equal(store.shippingFee, 34567);
    assert.ok(store.payment.lastEvent);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
    await pendingPayment;
  }
  await pay(order, 'rechazado');
});

test('guardar tienda mientras llega un pago conserva tanto configuración como último evento', async () => {
  const order = await createOrder();
  const store = (await context.bootstrap()).store;
  const changedStore = { ...store, pickupAddress: 'Dirección guardada durante el pago' };
  const previousEvent = store.payment.lastEvent;
  const blocker = await context.ownerPool.connect();
  let pendingPayment, pendingSave;
  try {
    await blocker.query('BEGIN');
    await blocker.query("SELECT data FROM settings WHERE key='store' FOR UPDATE");
    pendingPayment = Promise.resolve(pay(order, 'pendiente'));
    await waitForSettingsWaiters(1);
    pendingSave = Promise.resolve(context.request('PUT', '/api/store', changedStore, context.cookies.admin));
    await waitForSettingsWaiters(2);
    await blocker.query('COMMIT');
    const [paymentResponse, saveResponse] = await Promise.all([pendingPayment, pendingSave]);
    assert.equal(paymentResponse.statusCode, 200, paymentResponse.body);
    assert.equal(saveResponse.statusCode, 200, saveResponse.body);
    const saved = (await context.pool.query("SELECT data FROM settings WHERE key='store'")).rows[0].data;
    assert.equal(saved.pickupAddress, changedStore.pickupAddress);
    assert.equal(saved.shippingFee, store.shippingFee);
    assert.notEqual(saved.payment.lastEvent, previousEvent);
    assert.equal(saved.payment.lastEvent, saveResponse.json().payment.lastEvent);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
    await Promise.allSettled([pendingPayment, pendingSave].filter(Boolean));
  }
  await pay(order, 'rechazado');
});

test('listar varias órdenes carga sus líneas en una consulta y conserva asociaciones', async () => {
  const rows = (await context.pool.query('SELECT * FROM orders ORDER BY created_at DESC')).rows;
  assert.ok(rows.length >= 3);
  let lineQueries = 0;
  const trackingDb = { query: (...args) => { lineQueries++; return context.pool.query(...args); } };
  const orders = await orderViews(trackingDb, rows, true);
  assert.equal(lineQueries, 1);
  assert.equal(orders.length, rows.length);
  assert.deepEqual(orders.map((order) => order.id), rows.map((row) => row.id));
  for (const order of orders) {
    assert.deepEqual(order.items, [{ productId: 'PR-1001', name: 'Lágrimas artificiales sin conservantes 10 ml', price: 38000, qty: 1 }]);
    assert.equal(order.items[0].orderId, undefined);
  }
  assert.deepEqual(await orderViews(trackingDb, [], true), []);
  assert.equal(lineQueries, 1);
});

test('bootstrap privado evita una consulta adicional de líneas por cada pedido', async () => {
  const originalQuery = context.pool.query;
  let lineQueries = 0;
  context.pool.query = function (...args) {
    if (typeof args[0] === 'string' && /FROM\s+order_items\b/i.test(args[0])) lineQueries++;
    return originalQuery.apply(this, args);
  };
  try {
    const data = await context.bootstrap();
    assert.ok(data.orders.length >= 3);
    assert.equal(lineQueries, 1);
  } finally { context.pool.query = originalQuery; }
});

test('historial pagina con filtros combinados y conserva total aun en una página vacía', async () => {
  const query = '/api/orders?pay=aprobado&ship=entregado&range=hoy&q=Prueba&limit=1';
  const first = await context.request('GET', `${query}&offset=0`, undefined, context.cookies.ventas);
  const second = await context.request('GET', `${query}&offset=1`, undefined, context.cookies.consulta);
  const empty = await context.request('GET', `${query}&offset=2`, undefined, context.cookies.admin);
  for (const response of [first, second, empty]) {
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().total, 2);
    assert.equal(response.json().limit, 1);
  }
  assert.equal(first.json().items.length, 1);
  assert.equal(second.json().items.length, 1);
  assert.notEqual(first.json().items[0].id, second.json().items[0].id);
  assert.deepEqual(empty.json().items, []);
});

test('búsqueda trata %, _ y barra inversa como texto literal y permite buscar referencia', async () => {
  const order = await createOrder('domicilio', 'Prueba con %_\\ literal');
  for (const q of ['%', '_', '\\', order.order.ref]) {
    const response = await context.request('GET', `/api/orders?q=${encodeURIComponent(q)}`, undefined, context.cookies.ventas);
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().total, 1, q);
    assert.equal(response.json().items[0].id, order.order.id);
  }
  await pay(order, 'rechazado');
});

test('filtros por fechas distinguen hoy, últimos 7 días y últimos 30 días', async () => {
  const order = await createOrder('domicilio', 'Prueba de fechas pasadas');
  await context.ownerPool.query("UPDATE orders SET created_at=now()-interval '20 days' WHERE id=$1", [order.order.id]);
  for (const [range, total] of [['todo', 1], ['hoy', 0], ['7', 0], ['30', 1]]) {
    const response = await context.request('GET', `/api/orders?q=${encodeURIComponent(order.order.ref)}&range=${range}`, undefined, context.cookies.ventas);
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().total, total, range);
  }
  for (const query of ['range=ayer', 'pay=inexistente', 'ship=inexistente', 'limit=201', 'offset=-1']) {
    assert.equal((await context.request('GET', `/api/orders?${query}`, undefined, context.cookies.ventas)).statusCode, 400, query);
  }
  await pay(order, 'rechazado');
});

test('checkout rechaza aceptaciones faltantes o versiones legales antiguas sin reservar stock', async () => {
  const store = (await context.bootstrap()).store;
  const input = {
    customer,
    delivery: { mode: 'sede', address: '', city: '', notes: '' },
    items: [{ productId: 'PR-1001', qty: 1 }],
    consent: { terms: true, data: true, termsVersion: store.legal.terminos.updatedAt, dataVersion: store.legal.datos.updatedAt },
  };
  const beforeStock = (await context.pool.query("SELECT stock,reserved FROM products WHERE id='PR-1001'")).rows[0];
  for (const patch of [{ terms: false }, { data: false }]) {
    const response = await context.request('POST', '/api/orders', { ...input, consent: { ...input.consent, ...patch } });
    assert.equal(response.statusCode, 400, response.body);
    assert.equal(response.json().code, 'CONSENT_REQUIRED');
  }
  const staleVersion = new Date(Date.parse(store.legal.terminos.updatedAt) - 1000).toISOString();
  const changed = await context.request('POST', '/api/orders', { ...input, consent: { ...input.consent, termsVersion: staleVersion } });
  assert.equal(changed.statusCode, 409, changed.body);
  assert.equal(changed.json().code, 'LEGAL_CHANGED');
  assert.deepEqual((await context.pool.query("SELECT stock,reserved FROM products WHERE id='PR-1001'")).rows[0], beforeStock);
});

test('documentos configurados opcionales no obligan a declarar una aceptación que no ocurrió', async () => {
  const original = (await context.bootstrap()).store;
  const changed = { ...original, legal: { terminos: { ...original.legal.terminos, required: false }, datos: { ...original.legal.datos, required: false } } };
  const saved = await context.request('PUT', '/api/store', changed, context.cookies.admin);
  assert.equal(saved.statusCode, 200, saved.body);
  let order;
  try {
    const current = (await context.bootstrap()).store;
    const response = await context.request('POST', '/api/orders', {
      customer, delivery: { mode: 'sede', address: '', city: '', notes: '' }, items: [{ productId: 'PR-1001', qty: 1 }],
      consent: { terms: false, data: false, termsVersion: current.legal.terminos.updatedAt, dataVersion: current.legal.datos.updatedAt },
    });
    assert.equal(response.statusCode, 201, response.body);
    order = response.json();
    const consent = (await context.pool.query('SELECT consent FROM orders WHERE id=$1', [order.order.id])).rows[0].consent;
    assert.equal(consent.terms, false);
    assert.equal(consent.data, false);
    assert.equal(consent.termsVersion, current.legal.terminos.updatedAt);
  } finally {
    const current = (await context.bootstrap()).store;
    const restored = await context.request('PUT', '/api/store', { ...current, legal: original.legal }, context.cookies.admin);
    assert.equal(restored.statusCode, 200, restored.body);
    if (order) await pay(order, 'rechazado');
  }
});

