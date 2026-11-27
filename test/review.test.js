import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestContext } from './helpers.js';
import { createPool } from '../src/db/pool.js';

let ctx;
before(async () => { ctx = await createTestContext('review'); });
after(async () => { await ctx?.close(); });

test('un borrador viejo no pisa el inventario que otra persona ya actualizó',async()=>{
  const stale=(await ctx.bootstrap()).products.find(p=>p.id==='PR-1001');
  const updated=await ctx.request('PUT',`/api/products/${stale.id}`,{...stale,stock:stale.stock-1},ctx.cookies.admin);
  assert.equal(updated.statusCode,200,updated.body);
  const saved=await ctx.request('PUT',`/api/products/${stale.id}`,{...stale,name:'Nombre con borrador antiguo'},ctx.cookies.recepcion);
  assert.equal(saved.statusCode,409,saved.body);
  assert.equal(saved.json().code,'STALE_PRODUCT');
  const current=(await ctx.bootstrap()).products.find(p=>p.id===stale.id);
  assert.equal(current.stock,stale.stock-1);
  assert.equal(current.name,stale.name);
});
test('dos editores no se pisan y actualizar producto requiere versión leída',async()=>{
  const product=(await ctx.bootstrap()).products.find(p=>p.id==='PR-1002');
  const edits=await Promise.all([
    ctx.request('PUT',`/api/products/${product.id}`,{...product,name:'Primera edición'},ctx.cookies.recepcion),
    ctx.request('PUT',`/api/products/${product.id}`,{...product,name:'Segunda edición'},ctx.cookies.admin),
  ]);
  assert.deepEqual(edits.map(r=>r.statusCode).sort(),[200,409]);
  const {version,...withoutVersion}=product;
  assert.equal((await ctx.request('PUT',`/api/products/${product.id}`,withoutVersion,ctx.cookies.recepcion)).statusCode,428);
});
test('el enlace Servicios que ofrece el panel permite publicar el carrusel',async()=>{
  const content=(await ctx.bootstrap()).content;
  content.slides[0].link='servicios';
  const res=await ctx.request('PUT','/api/content',content,ctx.cookies.contenido);
  assert.equal(res.statusCode,200,res.body);
  assert.equal(res.json().slides[0].link,'servicios');
});
test('la API puede insertar auditoría pero no alterar el historial ni migraciones',async()=>{
  await ctx.pool.query("INSERT INTO audit_log(action) VALUES ('review.permission')");
  await assert.rejects(ctx.pool.query("UPDATE audit_log SET action='alterada'"),/permission denied/);
  await assert.rejects(ctx.pool.query('DELETE FROM audit_log'),/permission denied/);
  await assert.rejects(ctx.pool.query("INSERT INTO schema_migrations(version) VALUES ('forbidden')"),/permission denied/);
});
test('la desconexión de un cliente inactivo no emite un error sin manejar',async()=>{
  let observed;
  const pool=createPool('postgres://dummy:dummy@127.0.0.1:1/dummy',{onError:(err)=>{observed=err.code;}});
  assert.doesNotThrow(()=>pool.emit('error',Object.assign(new Error('reinicio'),{code:'57P01'})));
  assert.equal(observed,'57P01');
  await pool.end();
});
