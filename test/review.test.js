import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestContext } from './helpers.js';
import { createPool } from '../src/db/pool.js';

let ctx;
before(async () => { ctx = await createTestContext('review'); });
after(async () => { await ctx?.close(); });

async function newOrder() {
  const store = (await ctx.bootstrap()).store;
  const res = await ctx.request('POST','/api/orders',{
    customer:{name:'Prueba de concurrencia',docType:'CC',doc:'1234567890',email:'revision@mio.test',phone:'3001234567'},
    delivery:{mode:'sede',address:'',city:'',notes:''},items:[{productId:'PR-1001',qty:1}],
    consent:{terms:true,data:true,termsVersion:store.legal.terminos.updatedAt,dataVersion:store.legal.datos.updatedAt},
  });
  assert.equal(res.statusCode,201,res.body);
  return res.json();
}

test('un borrador anterior a una venta no restaura unidades vendidas',async()=>{
  const stale = (await ctx.bootstrap()).products.find(p=>p.id==='PR-1001');
  const order = await newOrder();
  const approved = await ctx.request('POST',`/api/orders/${order.order.ref}/payments/local`,{status:'aprobado',method:'PSE'},undefined,{'x-order-token':order.accessToken});
  assert.equal(approved.statusCode,200,approved.body);
  const saved = await ctx.request('PUT',`/api/products/${stale.id}`,{...stale,name:'Nombre con borrador antiguo'},ctx.cookies.ventas);
  assert.equal(saved.statusCode,409,saved.body);
  assert.equal(saved.json().code,'STALE_PRODUCT');
  const current = (await ctx.bootstrap()).products.find(p=>p.id===stale.id);
  assert.equal(current.stock,stale.stock-1);
  assert.equal(current.name,stale.name);
});
test('dos editores no se pisan y actualizar producto requiere versión leída',async()=>{
  const product=(await ctx.bootstrap()).products.find(p=>p.id==='PR-1002');
  const edits=await Promise.all([
    ctx.request('PUT',`/api/products/${product.id}`,{...product,name:'Primera edición'},ctx.cookies.ventas),
    ctx.request('PUT',`/api/products/${product.id}`,{...product,name:'Segunda edición'},ctx.cookies.admin),
  ]);
  assert.deepEqual(edits.map(r=>r.statusCode).sort(),[200,409]);
  const {version,...withoutVersion}=product;
  assert.equal((await ctx.request('PUT',`/api/products/${product.id}`,withoutVersion,ctx.cookies.ventas)).statusCode,428);
});
test('el enlace Servicios que ofrece el panel permite publicar el carrusel',async()=>{
  const content=(await ctx.bootstrap()).content;
  content.slides[0].link='servicios';
  const res=await ctx.request('PUT','/api/content',content,ctx.cookies.contenido);
  assert.equal(res.statusCode,200,res.body);
  assert.equal(res.json().slides[0].link,'servicios');
});
test('bootstrap limita pedidos sin truncar métricas ni asignar la venta al día de creación',async()=>{
  const order=await newOrder();
  await ctx.ownerPool.query("UPDATE orders SET created_at=now()-interval '2 months',payment_status='aprobado',payment_updated_at=now() WHERE id=$1",[order.order.id]);
  await ctx.ownerPool.query(`INSERT INTO orders(id,ref,access_hash,customer,delivery,subtotal,shipping_fee,total,consent,reservation_expires_at,reservation_active)
    SELECT 'PAGE-'||g,'PAGE-'||g,access_hash,customer,delivery,subtotal,shipping_fee,total,consent,now(),false FROM orders CROSS JOIN generate_series(1,105) g WHERE id=$1`,[order.order.id]);
  const expected=(await ctx.ownerPool.query("SELECT count(*)::int AS total,sum(total) FILTER(WHERE payment_status='aprobado' AND payment_updated_at>=date_trunc('month',now(),'America/Bogota'))::bigint AS month_total FROM orders")).rows[0];
  const state=await ctx.bootstrap();
  assert.equal(state.orders.length,100);
  assert.equal(state.orderSummary.total,expected.total);
  assert.equal(state.orderSummary.monthTotal,Number(expected.month_total));
  assert.ok(state.weeklySales.at(-1)>=order.order.total);
  const publicState=(await ctx.request('GET','/api/bootstrap')).json();
  assert.equal(publicState.orderSummary,null);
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
