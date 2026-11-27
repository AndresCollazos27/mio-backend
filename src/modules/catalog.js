import { transaction } from '../db/pool.js';
import { audit, fail, id, parse, saveSetting, settings, z } from '../lib/core.js';
import { catalogSchemas, settingSchemas } from '../lib/schemas.js';

export const collections = {
  categories: { path: 'service-categories', table: 'service_categories', prefix: 'CT', roles: ['admin','contenido'] },
  services: { path: 'services', table: 'services', prefix: 'SV', roles: ['admin','contenido'] },
  specialists: { path: 'specialists', table: 'specialists', prefix: 'SP', roles: ['admin','contenido'] },
  productCategories: { path: 'product-categories', table: 'product_categories', prefix: 'PC', roles: ['admin','ventas'] },
  products: { path: 'products', table: 'products', prefix: 'PR', roles: ['admin','ventas'] },
};

export function catalogView(key, row, staff = true) {
  const item = { ...row.data, id: row.id, name: row.name, active: row.active };
  if (key === 'products' || key === 'services') Object.assign(item, { categoryId: row.category_id, slug: row.slug, price: row.price });
  if (key === 'products') Object.assign(item, { stock: staff ? row.stock : row.stock - row.reserved, version: row.version });
  if (key === 'specialists') item.services = row.services || [];
  return item;
}

export async function listCollection(db, key, staff = true) {
  const def = collections[key];
  const extra = key === 'specialists' ? ",COALESCE((SELECT jsonb_agg(service_id ORDER BY service_id) FROM specialist_services WHERE specialist_id=t.id),'[]') AS services" : '';
  return (await db.query(`SELECT t.*${extra} FROM ${def.table} t ORDER BY position,id`)).rows.map((row) => catalogView(key, row, staff));
}

export async function writeCatalog(db, key, item, existingId = null) {
  const { table, prefix } = collections[key];
  const itemId = existingId || item.id || id(prefix);
  if (existingId && item.id && item.id !== existingId) fail(400, 'El identificador no coincide.', 'VALIDATION');
  const { id: _id, categoryId, name, active, slug, price, stock, services, version, ...data } = item;
  if (existingId) {
    const current = (await db.query(`SELECT * FROM ${table} WHERE id=$1 FOR UPDATE`, [existingId])).rows[0];
    if (!current && !['categories','productCategories'].includes(key)) fail(404, 'No encontramos el registro.', 'NOT_FOUND');
    if (key === 'products' && version === undefined) fail(428, 'Recarga el producto antes de guardarlo.', 'VERSION_REQUIRED');
    if (key === 'products' && current && current.version !== version) fail(409, 'El producto cambió mientras lo editabas. Descarta el borrador y vuelve a editar para conservar el inventario actual.', 'STALE_PRODUCT');
    if (key === 'products' && current && stock < current.reserved) fail(409, `Hay ${current.reserved} unidades reservadas en pagos pendientes.`, 'STOCK_RESERVED');
  }
  const columns = ['id','name','active','data'];
  const values = [itemId, name, active, JSON.stringify(data)];
  if (key === 'products' || key === 'services') { columns.push('category_id','slug','price'); values.push(categoryId, slug, price); }
  if (key === 'products') { columns.push('stock'); values.push(stock); }
  const update = existingId ? `ON CONFLICT(id) DO UPDATE SET ${columns.filter((c) => c !== 'id').map((c) => `${c}=EXCLUDED.${c}`).join(',')}` : '';
  const row = (await db.query(`INSERT INTO ${table}(${columns.join(',')}) VALUES (${values.map((_,i) => `$${i+1}`).join(',')}) ${update} RETURNING *`, values)).rows[0];
  if (key === 'specialists') {
    await db.query('DELETE FROM specialist_services WHERE specialist_id=$1', [itemId]);
    for (const serviceId of [...new Set(services)]) await db.query('INSERT INTO specialist_services(specialist_id,service_id) VALUES ($1,$2)', [itemId, serviceId]);
    row.services = services;
  }
  return catalogView(key, row);
}

export async function catalogRoutes(app) {
  for (const [key, def] of Object.entries(collections)) {
    const guard = app.requireRoles(...def.roles);
    const base = `/api/${def.path}`;
    app.get(base, { preHandler: guard }, () => listCollection(app.pg, key));
    app.post(base, { preHandler: guard }, async (req, reply) => {
      const body = parse(catalogSchemas[key], req.body);
      const result = await transaction(app.pg, async (db) => {
        const saved = await writeCatalog(db, key, body);
        await audit(db, req.user, `${key}.create`, saved.id);
        return saved;
      });
      return reply.code(201).send(result);
    });
    app.put(`${base}/order`, { preHandler: guard }, async (req, reply) => {
      const { ids } = parse(z.object({ ids: z.array(z.string().min(1).max(100)).max(1000) }).strict(), req.body);
      await transaction(app.pg, async (db) => {
        await db.query(`LOCK TABLE ${def.table} IN SHARE ROW EXCLUSIVE MODE`);
        const rows = (await db.query(`SELECT id FROM ${def.table}`)).rows;
        if (new Set(ids).size !== ids.length || ids.length !== rows.length || rows.some((r) => !ids.includes(r.id))) fail(409, 'La lista cambió. Recarga antes de ordenar.', 'ORDER_CONFLICT');
        for (let i = 0; i < ids.length; i++) await db.query(`UPDATE ${def.table} SET position=$2 WHERE id=$1`, [ids[i], i]);
        await audit(db, req.user, `${key}.reorder`);
      });
      return reply.code(204).send();
    });
    app.put(`${base}/:id`, { preHandler: guard }, async (req) => {
      const body = parse(catalogSchemas[key], req.body);
      return transaction(app.pg, async (db) => {
        const saved = await writeCatalog(db, key, body, req.params.id);
        await audit(db, req.user, `${key}.update`, saved.id);
        return saved;
      });
    });
    app.delete(`${base}/:id`, { preHandler: guard }, async (req, reply) => {
      await transaction(app.pg, async (db) => {
        const result = await db.query(`DELETE FROM ${def.table} WHERE id=$1`, [req.params.id]);
        if (!result.rowCount) fail(404, 'No encontramos el registro.', 'NOT_FOUND');
        await audit(db, req.user, `${key}.delete`, req.params.id);
      });
      return reply.code(204).send();
    });
  }
  for (const key of ['content','contact','seo','store','security']) {
    const roles = ['store','security'].includes(key) ? ['admin'] : ['admin','contenido'];
    app.put(`/api/${key}`, { preHandler: app.requireRoles(...roles) }, async (req) => {
      const body = parse(settingSchemas[key], req.body);
      if (key === 'security' && body.twoFactor && !app.config.SMTP_HOST) fail(409, 'Configura el correo antes de activar la verificación en dos pasos.', 'SMTP_REQUIRED');
      return transaction(app.pg, async (db) => {
        const previous = await settings(db, key, true);
        if (key === 'content') Object.assign(body, { updatedAt: new Date().toISOString(), updatedBy: req.user.name });
        if (key === 'store') {
          body.payment = previous.payment;
          for (const doc of ['terminos','datos']) {
            const value = body.legal[doc];
            const old = previous.legal[doc];
            const changed = ['title','body','required'].some((field) => value[field] !== old[field]);
            value.updatedAt = changed ? new Date(Math.max(Date.now(), (Date.parse(old.updatedAt) || 0) + 1)).toISOString() : old.updatedAt;
          }
        }
        if (key === 'contact' && !body.ordersEmail) body.ordersEmail = previous.ordersEmail;
        await saveSetting(db, key, body);
        await audit(db, req.user, `${key}.update`);
        return body;
      });
    });
  }
}
