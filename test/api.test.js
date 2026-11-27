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
import { ROLES } from '../src/lib/schemas.js';

const origin = 'http://localhost:5173';
const password = 'PruebasMio2026!';
const databaseName = `mio_test_${process.pid}_${Date.now()}`;
let app, pool, admin, config, uploadDir;
let cookies = {};
let requestNumber = 0;
const request = (method, url, payload, cookie, headers = {}) => app.inject({ method, url, payload, remoteAddress: `127.0.0.${(++requestNumber % 200) + 1}`, headers: { origin, ...(cookie ? { cookie } : {}), ...headers } });
const cookieOf = (res, name = 'mio-sid') => res.cookies.filter((c) => c.name === name).map((c) => `${c.name}=${c.value}`).join('; ');
const bootstrap = async (role = 'admin') => (await request('GET', '/api/bootstrap', undefined, cookies[role])).json();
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
  // init.sql trae los usuarios del contenido inicial sin contraseña; las pruebas usan los suyos.
  await pool.query('DELETE FROM users');
  const passwordHash = await hashPassword(password);
  for (const role of ROLES) await pool.query('INSERT INTO users(id,name,email,role,password_hash,owner) VALUES ($1,$2,$3,$4,$5,$6)', [`TEST-${role}`, `Prueba ${role}`, `${role}@mio.test`, role, passwordHash, role === 'admin']);
  app = await buildApp({ config, pool });
  await app.ready();
  for (const role of ROLES) {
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

test('contenido público sin usuarios, hashes ni configuración privada', async () => {
  const res = await request('GET','/api/bootstrap');
  assert.equal(res.statusCode,200,res.body);
  const data = res.json();
  assert.equal(data.services.length,22);
  assert.equal(data.products.length,9);
  assert.deepEqual(data.users,[]);
  assert.equal(data.orders,undefined);
  assert.equal(data.security.twoFactor,false);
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
  for (const role of ['contenido','recepcion','consulta']) assert.equal((await request('GET','/api/users',undefined,cookies[role])).statusCode,403);
  assert.equal((await request('POST','/api/products',{},cookies.contenido)).statusCode,403);
  assert.equal((await request('PUT','/api/contact',{},cookies.recepcion)).statusCode,403);
  assert.equal((await request('PUT','/api/store',{},cookies.recepcion)).statusCode,403);
  assert.equal((await request('POST','/api/orders',{})).statusCode,404);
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
  const res=await request('PUT','/api/product-categories/creada-en-front',{id:'creada-en-front',name:'Creada en front',active:true},cookies.recepcion);
  assert.equal(res.statusCode,200,res.body);
  assert.equal((await request('DELETE','/api/product-categories/creada-en-front',undefined,cookies.recepcion)).statusCode,204);
});
test('reordenar exige una lista completa sin duplicados', async () => {
  const ids=(await bootstrap()).categories.map(c=>c.id).reverse();
  assert.equal((await request('PUT','/api/service-categories/order',{ids},cookies.contenido)).statusCode,204);
  assert.deepEqual((await bootstrap()).categories.map(c=>c.id),ids);
  assert.equal((await request('PUT','/api/service-categories/order',{ids:[ids[0],ids[0]]},cookies.contenido)).statusCode,409);
});
test('entradas malformadas, precios negativos y campos privilegiados se rechazan', async () => {
  const product=(await bootstrap()).products[0];
  assert.equal((await request('PUT',`/api/products/${product.id}`,{...product,price:-1},cookies.recepcion)).statusCode,400);
  assert.equal((await request('PUT','/api/store',{...(await bootstrap()).store,shippingFee:12000},cookies.admin)).statusCode,400);
  assert.equal((await request('PUT','/api/contact',{...(await bootstrap()).contact,mapUrl:'javascript:alert(1)'},cookies.contenido)).statusCode,400);
  assert.equal((await request('POST','/api/users/invite',{name:'Mal',email:'mal@mio.test',role:'admin',owner:true},cookies.admin)).statusCode,400);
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
  assert.equal((await request('POST','/api/uploads',multipart(Buffer.from('<svg></svg>'),'image/png'),cookies.recepcion,{'content-type':'multipart/form-data; boundary=mio-test'})).statusCode,400);
  assert.equal((await request('POST','/api/uploads',multipart(Buffer.alloc(config.uploadMaxBytes+1)),cookies.admin,{'content-type':'multipart/form-data; boundary=mio-test'})).statusCode,413);
});
test('invitación, enlace de un solo uso y revocación de sesiones al recuperar', async () => {
  const invite=await request('POST','/api/users/invite',{name:'Invitada',email:'invitada@mio.test',role:'recepcion'},cookies.admin);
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
test('producción no arranca sin cookies seguras', () => {
  assert.throws(()=>loadConfig({...process.env,NODE_ENV:'production',COOKIE_SECURE:'false',PUBLIC_APP_URL:'https://mio.test',ALLOWED_ORIGINS:'https://mio.test'}),/Producción requiere/);
});
test('el contenido inicial trae la sede, sus fotos y los usuarios del equipo sin contraseña', async () => {
  const data=(await request('GET','/api/bootstrap')).json();
  assert.ok(data.content.space.gallery.length>0);
  assert.ok(data.content.space.gallery.every((g)=>g.image));
  assert.deepEqual(data.content.space.videos,['sede-recepcion','sede-sala']);
  for (const key of ['process','backing','faq','closing']) assert.ok(data.content[key],key);
  assert.equal(data.content.slides[0].link,'agendar');
  assert.ok(data.specialists.some((s)=>s.photo==='equipo-paula'));
  assert.ok(data.store.inStore.waMessage.includes('{producto}'));
  // Base nueva creada solo con init.sql, como un volumen de Docker recién creado.
  const name=`mio_seed_${process.pid}_${Date.now()}`;
  try {
    await admin.query(`CREATE DATABASE ${name}`);
    const url=new URL(config.DATABASE_URL); url.pathname=`/${name}`;
    const db=new pg.Client({connectionString:url.href});
    await db.connect();
    try {
      await db.query((await fs.readFile(new URL('../docker-mio/init.sql', import.meta.url), 'utf8')).split('-- @section schema')[1]);
      const users=(await db.query('SELECT email,role,owner,password_hash FROM users ORDER BY id')).rows;
      assert.deepEqual(users.map((u)=>u.role),['admin','recepcion','contenido','consulta']);
      assert.ok(users.every((u)=>u.password_hash===null));
      assert.equal(users.filter((u)=>u.owner).length,1);
    } finally { await db.end(); }
  } finally { await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); }
});
