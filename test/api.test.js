import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import sharp from 'sharp';
import { loadConfig } from '../src/config/env.js';
import { createPool } from '../src/db/pool.js';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/modules/auth.js';
import { hash, saveSetting } from '../src/lib/core.js';
import { seed } from '../scripts/seed.js';
import { migrate } from '../src/db/migrate.js';

const origin = 'http://localhost:5173';
const password = 'PruebasMio2026!';
const databaseName = `mio_test_${process.pid}_${Date.now()}`;
let app, pool, admin, config, uploadDir, legalVersions;
let cookies = {};
let requestNumber = 0;
const request = (method, url, payload, cookie, headers = {}) => app.inject({ method, url, payload, remoteAddress: `127.0.0.${(++requestNumber % 200) + 1}`, headers: { origin, ...(cookie ? { cookie } : {}), ...headers } });
const cookieOf = (res, name = 'mio-sid') => res.cookies.filter((c) => c.name === name).map((c) => `${c.name}=${c.value}`).join('; ');
const bootstrap = async (role = 'admin') => (await request('GET', '/api/bootstrap', undefined, cookies[role])).json();
const customer = { name: 'Cliente de Prueba', docType: 'CC', doc: '1234567890', email: 'cliente@mio.test', phone: '3001234567' };
const payload = (productId = 'PR-1001', qty = 1) => ({ customer, delivery: { mode: 'domicilio', address: 'Calle 10 numero 20', city: 'Bogotá', notes: '' }, items: [{ productId, qty }], consent: { terms: true, data: true, ...legalVersions } });
const createOrder = async (body = payload()) => {
  const res = await request('POST', '/api/orders', body);
  assert.equal(res.statusCode, 201, res.body);
  return res.json();
};
const pay = (order, status = 'aprobado') => request('POST', `/api/orders/${order.order.ref}/payments/local`, { status, method: 'PSE' }, undefined, { 'x-order-token': order.accessToken });

before(async () => {
  if (!process.env.DATABASE_ADMIN_URL) throw new Error('Las pruebas necesitan DATABASE_ADMIN_URL para crear una BD temporal independiente.');
  const adminUrl = new URL(process.env.DATABASE_ADMIN_URL);
  admin = new pg.Client({ connectionString: adminUrl.href });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${databaseName}`);
  adminUrl.pathname = `/${databaseName}`;
  pool = createPool(adminUrl.href);
  const init = await fs.readFile(new URL('../docker-mio/init.sql', import.meta.url), 'utf8');
  await pool.query(init.split('-- @section schema')[1]);
  uploadDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mio-api-tests-'));
  config = loadConfig({ ...process.env, NODE_ENV: 'test', DATABASE_URL: adminUrl.href, UPLOAD_DIR: uploadDir, MAIL_WORKER_ENABLED: 'false', SMTP_HOST: '127.0.0.1', LOG_LEVEL: 'silent' });
  await seed(pool, config);
  const legal = (await pool.query("SELECT data->'legal' AS legal FROM settings WHERE key='store'")).rows[0].legal;
  legalVersions = { termsVersion: legal.terminos.updatedAt, dataVersion: legal.datos.updatedAt };
  const passwordHash = await hashPassword(password);
  for (const role of ['admin','contenido','ventas','consulta']) await pool.query('INSERT INTO users(id,name,email,role,password_hash,owner) VALUES ($1,$2,$3,$4,$5,$6)', [`TEST-${role}`, `Prueba ${role}`, `${role}@mio.test`, role, passwordHash, role === 'admin']);
  app = await buildApp({ config, pool });
  await app.ready();
  for (const role of ['admin','contenido','ventas','consulta']) {
    const res = await request('POST','/api/auth/login', { email: `${role}@mio.test`, password });
    assert.equal(res.statusCode,200,res.body);
    cookies[role] = cookieOf(res);
  }
});
after(async () => {
  await app?.close();
  await pool?.end();
  if (admin) { await admin.query(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`); await admin.end(); }
  // Solo se elimina la carpeta temporal creada explícitamente por este archivo.
  if (uploadDir && path.dirname(uploadDir) === os.tmpdir() && path.basename(uploadDir).startsWith('mio-api-tests-')) await fs.rm(uploadDir, { recursive: true });
});

test('contenido público sin usuarios, pedidos, hashes ni configuración privada', async () => {
  const res = await request('GET','/api/bootstrap');
  assert.equal(res.statusCode,200,res.body);
  const data = res.json();
  assert.equal(data.services.length,16);
  assert.equal(data.products.length,9);
  assert.deepEqual(data.users,[]);
  assert.deepEqual(data.orders,[]);
  assert.equal(data.store.alertsEmail,undefined);
  assert.equal(data.contact.ordersEmail,undefined);
  assert.ok(data.content.slides.every((s) => s.active));
  assert.equal(res.headers['cache-control'],'no-store');
  assert.ok(!res.body.includes('password_hash'));
});
test('sesión compatible con el frontend, cookie httpOnly y cierre revocable', async () => {
  const login = await request('POST','/api/auth/login',{ email: 'ADMIN@mio.test', password });
  assert.equal(login.json().role,'admin');
  assert.equal(login.json().user,undefined);
  assert.match(login.headers['set-cookie'],/HttpOnly/);
  assert.match(login.headers['set-cookie'],/SameSite=Strict/);
  const cookie = cookieOf(login);
  assert.equal((await request('GET','/api/auth/me',undefined,cookie)).json().email,'admin@mio.test');
  assert.equal((await request('POST','/api/auth/logout',undefined,cookie)).statusCode,204);
  assert.equal((await request('GET','/api/auth/me',undefined,cookie)).statusCode,401);
});
test('bloqueo de intentos fallidos se conserva en la base', async () => {
  await pool.query('INSERT INTO users(id,name,email,role,password_hash) VALUES ($1,$2,$3,$4,$5)', ['LOCK','Bloqueo','lock@mio.test','consulta',await hashPassword(password)]);
  for (let i=0;i<5;i++) assert.equal((await request('POST','/api/auth/login',{ email:'lock@mio.test',password:'incorrecta' })).statusCode,401);
  const row = (await pool.query("SELECT * FROM users WHERE id='LOCK'")).rows[0];
  assert.equal(row.failed_logins,5);
  assert.ok(row.locked_until > new Date());
  assert.equal((await request('POST','/api/auth/login',{ email:'lock@mio.test',password })).statusCode,401);
});
test('CSRF y permisos se aplican en el servidor', async () => {
  assert.equal((await app.inject({ method:'POST',url:'/api/auth/logout' })).statusCode,403);
  assert.equal((await request('POST','/api/auth/logout',undefined,undefined,{origin:'https://otro.test'})).statusCode,403);
  for (const role of ['contenido','ventas','consulta']) assert.equal((await request('GET','/api/users',undefined,cookies[role])).statusCode,403);
  assert.equal((await request('POST','/api/products',{},cookies.contenido)).statusCode,403);
  assert.equal((await request('PUT','/api/contact',{},cookies.ventas)).statusCode,403);
  assert.equal((await request('PATCH','/api/orders/none/shipping',{status:'enviado'},cookies.consulta)).statusCode,403);
  assert.equal((await request('GET','/api/users')).statusCode,401);
});

test('el ingreso local acepta ambas direcciones del frontend y rechaza orígenes ajenos', async () => {
  for (const origin of ['http://localhost:5173','http://127.0.0.1:5173','http://localhost:4173','http://127.0.0.1:4173']) {
    const res = await request('POST','/api/auth/login',{ email: 'admin@mio.test', password },undefined,{ origin });
    assert.equal(res.statusCode,200,`${origin}: ${res.body}`);
    assert.ok(cookieOf(res));
    assert.equal((await request('POST','/api/auth/logout',undefined,cookieOf(res),{ origin })).statusCode,204);
  }
  for (const origin of ['https://otro.test','http://localhost.evil.test:5173','http://127.0.0.1:5174']) {
    assert.equal((await request('POST','/api/auth/login',{ email: 'admin@mio.test', password },undefined,{ origin })).statusCode,403);
  }
});
test('configuraciones del sitio publican y sobreviven una segunda instancia', async () => {
  const s = await bootstrap();
  for (const key of ['content','contact','seo','store','security']) {
    const body = structuredClone(s[key]);
    if (key==='contact') body.city='Popayán';
    if (key==='content') body.marqueeSpeed='lenta';
    const res=await request('PUT',`/api/${key}`,body,cookies.admin);
    assert.equal(res.statusCode,200,`${key}: ${res.body}`);
  }
  const second=await buildApp({config,pool});
  await second.ready();
  assert.equal((await second.inject({url:'/api/bootstrap'})).json().contact.city,'Popayán');
  await second.close();
});
test('CRUD de servicios, categorías y especialistas mantiene relaciones', async () => {
  let res=await request('POST','/api/service-categories',{id:'test-cat',name:'Prueba',active:true},cookies.contenido);
  assert.equal(res.statusCode,201,res.body);
  const service={...(await bootstrap()).services[0],id:undefined,name:'Servicio prueba',slug:'servicio-prueba',categoryId:'test-cat',active:false};
  res=await request('POST','/api/services',service,cookies.contenido);
  assert.equal(res.statusCode,201,res.body);
  const saved=res.json();
  assert.equal((await request('GET','/api/bootstrap')).json().services.some(s=>s.id===saved.id),false);
  const specialist={...(await bootstrap()).specialists[0],id:undefined,name:'Especialista prueba',services:[saved.id]};
  res=await request('POST','/api/specialists',specialist,cookies.contenido);
  assert.equal(res.statusCode,201,res.body);
  const sp=res.json();
  assert.deepEqual(sp.services,[saved.id]);
  assert.equal((await request('DELETE','/api/service-categories/test-cat',undefined,cookies.contenido)).statusCode,409);
  assert.equal((await request('DELETE',`/api/services/${saved.id}`,undefined,cookies.contenido)).statusCode,204);
  assert.deepEqual((await bootstrap()).specialists.find(s=>s.id===sp.id).services,[]);
  assert.equal((await request('DELETE',`/api/specialists/${sp.id}`,undefined,cookies.contenido)).statusCode,204);
  assert.equal((await request('DELETE','/api/service-categories/test-cat',undefined,cookies.contenido)).statusCode,204);
});
test('categoría de producto admite el PUT que usa el frontend al crear', async () => {
  const res=await request('PUT','/api/product-categories/creada-en-front',{id:'creada-en-front',name:'Creada en front',active:true},cookies.ventas);
  assert.equal(res.statusCode,200,res.body);
  assert.equal((await request('DELETE','/api/product-categories/creada-en-front',undefined,cookies.ventas)).statusCode,204);
});
test('reordenar exige una lista completa sin duplicados', async () => {
  const ids=(await bootstrap()).categories.map(c=>c.id).reverse();
  assert.equal((await request('PUT','/api/service-categories/order',{ids},cookies.contenido)).statusCode,204);
  assert.deepEqual((await bootstrap()).categories.map(c=>c.id),ids);
  assert.equal((await request('PUT','/api/service-categories/order',{ids:[ids[0],ids[0]]},cookies.contenido)).statusCode,409);
});
test('entradas malformadas, precios negativos y campos privilegiados se rechazan', async () => {
  const product=(await bootstrap()).products[0];
  assert.equal((await request('PUT',`/api/products/${product.id}`,{...product,price:-1},cookies.ventas)).statusCode,400);
  assert.equal((await request('POST','/api/orders',{...payload(),total:1})).statusCode,400);
  assert.equal((await request('POST','/api/orders',{...payload(),consent:{terms:false,data:true}})).statusCode,400);
  assert.equal((await request('PUT','/api/contact',{...(await bootstrap()).contact,mapUrl:'javascript:alert(1)'},cookies.contenido)).statusCode,400);
  assert.equal((await request('POST','/api/users/invite',{name:'Mal',email:'mal@mio.test',role:'admin',owner:true},cookies.admin)).statusCode,400);
});
test('pedidos calculan precios y envío en el servidor; acceso privado por token', async () => {
  const result=await createOrder();
  assert.equal(result.order.subtotal,38000);
  assert.equal(result.order.shippingFee,12000);
  assert.equal(result.order.total,50000);
  assert.equal((await request('GET',`/api/orders/${result.order.ref}`)).statusCode,404);
  assert.equal((await request('GET',`/api/orders/${result.order.ref}`,undefined,undefined,{'x-order-token':'0'.repeat(64)})).statusCode,404);
  assert.equal((await request('GET',`/api/orders/${result.order.ref}`,undefined,undefined,{'x-order-token':result.accessToken})).statusCode,200);
  assert.equal((await request('GET',`/api/orders/${result.order.ref}`,undefined,cookies.contenido)).statusCode,404);
  assert.equal((await request('GET',`/api/orders/${result.order.ref}`,undefined,cookies.consulta)).statusCode,200);
  await pay(result,'rechazado');
});
test('aprobar el mismo pago en paralelo descuenta una sola vez y envía notificaciones', async () => {
  const beforeStock=Number((await pool.query("SELECT stock FROM products WHERE id='PR-1001'")).rows[0].stock);
  const order=await createOrder();
  const responses=await Promise.all([pay(order),pay(order),pay(order)]);
  for(const res of responses) assert.equal(res.statusCode,200,res.body);
  assert.equal((await pool.query("SELECT stock FROM products WHERE id='PR-1001'")).rows[0].stock,beforeStock-1);
  assert.equal(Number((await pool.query('SELECT count(*) FROM payment_events WHERE order_id=$1',[order.order.id])).rows[0].count),1);
  assert.equal((await pay(order,'rechazado')).statusCode,409);
  const shipping=await request('PATCH',`/api/orders/${order.order.id}/shipping`,{status:'en-preparacion'},cookies.ventas);
  assert.equal(shipping.statusCode,200,shipping.body);
  assert.equal(shipping.json().shipping.history.at(-1).status,'en-preparacion');
  assert.ok(Number((await pool.query('SELECT count(*) FROM message_outbox WHERE subject LIKE $1',[`%${order.order.ref}%`])).rows[0].count)>=3);
});
test('compras simultáneas por la última unidad no generan sobreventa', async () => {
  await pool.query("UPDATE products SET stock=1,reserved=0 WHERE id='PR-1009'");
  const responses=await Promise.all([request('POST','/api/orders',payload('PR-1009')),request('POST','/api/orders',payload('PR-1009'))]);
  assert.deepEqual(responses.map(r=>r.statusCode).sort(),[201,409]);
  const product=(await pool.query("SELECT * FROM products WHERE id='PR-1009'")).rows[0];
  assert.equal(product.stock,1);
  assert.equal(product.reserved,1);
  const saved=responses.find(r=>r.statusCode===201).json();
  assert.equal((await pay(saved,'rechazado')).statusCode,200);
  assert.equal((await pool.query("SELECT reserved FROM products WHERE id='PR-1009'")).rows[0].reserved,0);
});
test('duplicados de un producto se agregan antes de validar stock', async () => {
  const body=payload('PR-1009');
  body.items.push({...body.items[0]});
  assert.equal((await request('POST','/api/orders',body)).statusCode,409);
});
test('pago pendiente conserva stock físico; expirar y rechazar liberan reserva', async () => {
  const order=await createOrder(payload('PR-1009'));
  assert.equal((await pay(order,'pendiente')).statusCode,200);
  assert.equal((await pool.query("SELECT stock FROM products WHERE id='PR-1009'")).rows[0].stock,1);
  const product=(await bootstrap()).products.find(p=>p.id==='PR-1009');
  assert.equal((await request('PUT','/api/products/PR-1009',{...product,stock:0},cookies.ventas)).statusCode,409);
  await pool.query("UPDATE orders SET reservation_expires_at=now()-interval '1 minute' WHERE id=$1",[order.order.id]);
  await request('GET','/api/bootstrap');
  assert.equal((await pool.query("SELECT reserved FROM products WHERE id='PR-1009'")).rows[0].reserved,0);
  const another=await createOrder(payload('PR-1009'));
  assert.equal((await pay(order)).statusCode,409);
  assert.equal((await pay(another,'rechazado')).statusCode,200);
  assert.equal((await pay(another)).statusCode,409);
});
test('no se puede despachar un pedido pendiente de pago', async () => {
  const order=await createOrder();
  assert.equal((await request('PATCH',`/api/orders/${order.order.id}/shipping`,{status:'enviado'},cookies.ventas)).statusCode,409);
  await pay(order,'rechazado');
});
test('imágenes verificadas por bytes, convertidas a WebP y servidas', async () => {
  const image=await sharp({create:{width:10,height:10,channels:3,background:'#4a3b32'}}).png().toBuffer();
  const multipart=(buffer,type='image/png')=>Buffer.concat([Buffer.from(`--mio-test\r\nContent-Disposition: form-data; name="file"; filename="test.png"\r\nContent-Type: ${type}\r\n\r\n`),buffer,Buffer.from('\r\n--mio-test--\r\n')]);
  const res=await request('POST','/api/uploads',multipart(image),cookies.contenido,{'content-type':'multipart/form-data; boundary=mio-test'});
  assert.equal(res.statusCode,201,res.body);
  assert.match(res.json().url,/\.webp$/);
  const read=await request('GET',res.json().url);
  assert.equal(read.statusCode,200);
  assert.match(read.headers['content-type'],/image\/webp/);
  assert.equal((await request('POST','/api/uploads',multipart(Buffer.from('<svg></svg>'),'image/png'),cookies.ventas,{'content-type':'multipart/form-data; boundary=mio-test'})).statusCode,400);
  assert.equal((await request('POST','/api/uploads',multipart(Buffer.alloc(config.uploadMaxBytes+1)),cookies.admin,{'content-type':'multipart/form-data; boundary=mio-test'})).statusCode,413);
});
test('invitación, enlace de un solo uso y revocación de sesiones al recuperar', async () => {
  const invite=await request('POST','/api/users/invite',{name:'Invitada',email:'invitada@mio.test',role:'ventas'},cookies.admin);
  assert.equal(invite.statusCode,201,invite.body);
  assert.equal(invite.json().pending,true);
  assert.equal(invite.json().token,undefined);
  let mail=(await pool.query("SELECT * FROM message_outbox WHERE recipient='invitada@mio.test' ORDER BY id DESC LIMIT 1")).rows[0];
  const inviteToken=mail.body.match(/#token=([a-f0-9]{64})/)[1];
  assert.equal((await request('POST','/api/auth/reset',{token:inviteToken,password})).statusCode,204);
  assert.equal((await request('POST','/api/auth/reset',{token:inviteToken,password})).statusCode,400);
  const login=await request('POST','/api/auth/login',{email:'invitada@mio.test',password});
  assert.equal(login.statusCode,200,login.body);
  const cookie=cookieOf(login);
  assert.equal((await request('POST','/api/auth/recover',{email:'invitada@mio.test'})).statusCode,204);
  assert.equal((await request('POST','/api/auth/recover',{email:'noexiste@mio.test'})).statusCode,204);
  mail=(await pool.query("SELECT * FROM message_outbox WHERE recipient='invitada@mio.test' ORDER BY id DESC LIMIT 1")).rows[0];
  const resetToken=mail.body.match(/#token=([a-f0-9]{64})/)[1];
  assert.equal((await request('POST','/api/auth/reset',{token:resetToken,password:'NuevaPrueba2026!'})).statusCode,204);
  assert.equal((await request('GET','/api/auth/me',undefined,cookie)).statusCode,401);
});
test('desactivar usuarios revoca acceso y el titular queda protegido', async () => {
  const login=await request('POST','/api/auth/login',{email:'invitada@mio.test',password:'NuevaPrueba2026!'});
  const user=login.json();
  const cookie=cookieOf(login);
  assert.equal((await request('PUT',`/api/users/${user.id}`,{...user,active:false},cookies.admin)).statusCode,200);
  assert.equal((await request('GET','/api/auth/me',undefined,cookie)).statusCode,401);
  assert.equal((await request('DELETE','/api/users/TEST-admin',undefined,cookies.admin)).statusCode,409);
  const owner=(await bootstrap()).users.find(u=>u.owner);
  assert.equal((await request('PUT','/api/users/TEST-admin',{...owner,role:'consulta'},cookies.admin)).statusCode,409);
});
test('sesión vence por inactividad y las consultas automáticas no la prolongan', async () => {
  const login=await request('POST','/api/auth/login',{email:'consulta@mio.test',password});
  const cookie=cookieOf(login);
  const digest=hash(login.cookies.find(c=>c.name==='mio-sid').value);
  await pool.query("UPDATE sessions SET last_seen_at=now()-interval '31 minutes' WHERE token_hash=$1",[digest]);
  assert.equal((await request('GET','/api/auth/me?check=1',undefined,cookie)).statusCode,401);
});
test('verificación en dos pasos exige código, limita intentos y recuerda dispositivo', async () => {
  await saveSetting(pool,'security',{twoFactor:true,idleMinutes:30});
  const login=await request('POST','/api/auth/login',{email:'contenido@mio.test',password});
  assert.equal(login.json().requiresTwoFactor,true);
  assert.equal(cookieOf(login),'');
  const challenge=login.json().challenge;
  const mail=(await pool.query("SELECT * FROM message_outbox WHERE recipient='contenido@mio.test' ORDER BY id DESC LIMIT 1")).rows[0];
  const code=mail.body.match(/\b\d{6}\b/)[0];
  assert.equal((await request('POST','/api/auth/verify',{challenge,code:'000000'})).statusCode,401);
  const verified=await request('POST','/api/auth/verify',{challenge,code});
  assert.equal(verified.statusCode,200,verified.body);
  assert.equal(verified.json().role,'contenido');
  assert.equal((await request('POST','/api/auth/verify',{challenge,code})).statusCode,401);
  const trusted=cookieOf(verified,'mio-device');
  const again=await request('POST','/api/auth/login',{email:'contenido@mio.test',password},trusted);
  assert.equal(again.json().role,'contenido');
  await saveSetting(pool,'security',{twoFactor:false,idleMinutes:30});
});
test('migraciones y semilla son idempotentes y conservan contenido editado', async () => {
  await migrate(config.DATABASE_URL,{info:()=>{}});
  await migrate(config.DATABASE_URL,{info:()=>{}});
  await seed(pool,config);
  assert.equal((await bootstrap()).contact.city,'Popayán');
});
test('el rol de aplicación no puede crear tablas ni leer secretos del sistema', async () => {
  const url=new URL(process.env.DATABASE_URL);
  url.pathname=`/${databaseName}`;
  // El dueño concede CONNECT únicamente a esta BD temporal para probar el rol real.
  await admin.query(`GRANT CONNECT ON DATABASE ${databaseName} TO mio_app`);
  const client=new pg.Client({connectionString:url.href});
  await client.connect();
  try {
    await assert.rejects(client.query('CREATE TABLE public.forbidden_test(id int)'),/permission denied/);
    await assert.rejects(client.query('SELECT rolpassword FROM pg_authid'),/permission denied/);
  } finally { await client.end(); }
});
test('el modo de pago local no arranca con configuración de producción', () => {
  assert.throws(()=>loadConfig({...process.env,NODE_ENV:'production',COOKIE_SECURE:'true',PUBLIC_APP_URL:'https://mio.test',PAYMENT_MODE:'local'}),/Producción requiere/);
});
