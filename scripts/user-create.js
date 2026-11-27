import { parseArgs } from 'node:util';
import { loadConfig } from '../src/config/env.js';
import { createPool, transaction } from '../src/db/pool.js';
import { hashPassword } from '../src/modules/auth.js';
import { emailSchema, id, parse, passwordSchema, z } from '../src/lib/core.js';
import { ROLES } from '../src/lib/schemas.js';

const { values } = parseArgs({ options: { email: { type: 'string' }, name: { type: 'string' }, role: { type: 'string', default: 'admin' }, owner: { type: 'boolean', default: false } } });
const data = parse(z.object({ email: emailSchema, name: z.string().min(1), role: z.enum(ROLES), password: passwordSchema }), { ...values, owner: undefined, password: process.env.USER_PASSWORD || process.env.LOCAL_ADMIN_PASSWORD });
const config = loadConfig();
if (config.isProd && process.env.LOCAL_ADMIN_PASSWORD && !process.env.USER_PASSWORD) throw new Error('En producción usa USER_PASSWORD para crear el usuario.');
if (values.owner && values.role !== 'admin') throw new Error('El titular debe ser administrador.');
const pool = createPool(config.DATABASE_ADMIN_URL || config.DATABASE_URL);
try {
  const outcome = await transaction(pool, async (db) => {
    const existing = (await db.query('SELECT id,password_hash FROM users WHERE lower(email)=$1 FOR UPDATE', [data.email])).rows[0];
    // Los usuarios del contenido inicial llegan sin contraseña: este comando les asigna la primera.
    if (existing?.password_hash) return 'kept';
    const passwordHash = await hashPassword(data.password);
    if (existing) {
      await db.query('UPDATE users SET password_hash=$2,updated_at=now() WHERE id=$1', [existing.id, passwordHash]);
      return 'password';
    }
    await db.query('INSERT INTO users(id,name,email,role,password_hash,owner) VALUES ($1,$2,$3,$4,$5,$6)', [id('U'), data.name, data.email, data.role, passwordHash, values.owner]);
    return 'created';
  });
  console.log({
    created: `Usuario ${data.email} creado (${data.role}).`,
    password: `Usuario ${data.email} ya existía sin contraseña; se asignó la contraseña.`,
    kept: 'El usuario ya existe; su contraseña se conserva.',
  }[outcome]);
} finally { await pool.end(); }
