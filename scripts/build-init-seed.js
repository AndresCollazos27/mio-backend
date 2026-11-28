import fs from 'node:fs/promises';
import { collections } from '../src/modules/catalog.js';
import { catalogSchemas, seedUserSchema, settingSchemas } from '../src/lib/schemas.js';
import { parse } from '../src/lib/core.js';

// initial.json es el contenido base (textos, fotos, servicios, especialistas, productos y usuarios).
// Este comando lo incorpora al SQL de Docker, que se ejecuta una vez al crear el volumen.
const seed = JSON.parse(await fs.readFile(new URL('../data/initial.json', import.meta.url), 'utf8'));
seed.security = { twoFactor: false, idleMinutes: 30 };
const quote = (v) => v === null ? 'NULL' : typeof v === 'boolean' || typeof v === 'number' ? String(v) : `'${String(v).replaceAll("'", "''")}'`;
const lines = ['-- Generado por npm run db:init:generate a partir de data/initial.json.', '-- Los usuarios quedan sin contraseña: la primera se asigna con npm run user:create o con «¿Olvidaste tu contraseña?».'];
const insert = (table, row) => lines.push(`INSERT INTO ${table}(${Object.keys(row).join(',')}) VALUES (${Object.values(row).map(quote).join(',')});`);
for (const key of ['security','content','contact','seo','store','agenda','notifications','integrations']) insert('settings', { key, data: JSON.stringify(parse(settingSchemas[key], seed[key])) });
for (const [key, def] of Object.entries(collections)) {
  for (let position=0;position<seed[key].length;position++) {
    const item = parse(catalogSchemas[key], seed[key][position]);
    const { id, name, active, categoryId, slug, price, stock, services, version: _version, ...data } = item;
    const row = { id, name, active, position, data: JSON.stringify(data) };
    if (key==='services' || key==='products') Object.assign(row,{ category_id:categoryId, slug, price });
    if (key==='products') row.stock=stock;
    insert(def.table,row);
    if (key==='specialists') for (const serviceId of services) insert('specialist_services',{specialist_id:id,service_id:serviceId});
  }
}
for (const user of seed.users) {
  const { id, name, email, role, active, owner } = parse(seedUserSchema, user);
  insert('users', { id, name, email, role, active, owner });
}
const sqlPath = new URL('../docker-mio/init.sql', import.meta.url);
const schema = (await fs.readFile(sqlPath, 'utf8')).split('-- @section seed')[0];
await fs.writeFile(sqlPath, `${schema}-- @section seed\n${lines.join('\n')}\n`);
console.log('init.sql actualizado con todo el contenido inicial.');
