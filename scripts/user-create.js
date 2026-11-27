import { parseArgs } from 'node:util';
import { loadConfig } from '../src/config/env.js';
import { createPool, transaction } from '../src/db/pool.js';
import { hashPassword } from '../src/modules/auth.js';
import { emailSchema, id, parse, passwordSchema, z } from '../src/lib/core.js';

const { values } = parseArgs({ options: { email: { type: 'string' }, name: { type: 'string' }, role: { type: 'string', default: 'admin' }, owner: { type: 'boolean', default: false } } });
const data = parse(z.object({ email: emailSchema, name: z.string().min(1), role: z.enum(['admin','contenido','ventas','consulta']), password: passwordSchema }), { ...values, owner: undefined, password: process.env.USER_PASSWORD || process.env.LOCAL_ADMIN_PASSWORD });
const config = loadConfig();
if (config.isProd && process.env.LOCAL_ADMIN_PASSWORD && !process.env.USER_PASSWORD) throw new Error('En producción usa USER_PASSWORD para crear el usuario.');
if (values.owner && values.role !== 'admin') throw new Error('El titular debe ser administrador.');
const pool = createPool(config.DATABASE_ADMIN_URL || config.DATABASE_URL);
try {
  const created = await transaction(pool, async (db) => {
    if ((await db.query('SELECT 1 FROM users WHERE lower(email)=$1', [data.email])).rowCount) return false;
    await db.query('INSERT INTO users(id,name,email,role,password_hash,owner) VALUES ($1,$2,$3,$4,$5,$6)', [id('U'), data.name, data.email, data.role, await hashPassword(data.password), values.owner]);
    return true;
  });
  console.log(created ? `Usuario ${data.email} creado (${data.role}).` : 'El usuario ya existe; su contraseña se conserva.');
} finally { await pool.end(); }
