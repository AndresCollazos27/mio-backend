import { randomBytes, createHash } from 'node:crypto';
import { z } from 'zod';
export { z };
export class AppError extends Error {
  constructor(status, message, code = 'BAD_REQUEST', errors) { super(message); Object.assign(this, { status, code, errors }); }
}
export const fail = (status, message, code) => { throw new AppError(status, message, code); };
export function parse(schema, data) {
  const result = schema.safeParse(data);
  if (!result.success) throw new AppError(400, 'Revisa los datos enviados.', 'VALIDATION', result.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })));
  return result.data;
}
export const token = () => randomBytes(32).toString('hex');
export const hash = (value) => createHash('sha256').update(value).digest('hex');
export const id = (prefix) => `${prefix}-${randomBytes(10).toString('hex')}`;
export const emailSchema = z.email().max(254).transform((s) => s.toLowerCase());
export const passwordSchema = z.string().min(10, 'Usa al menos 10 caracteres.').max(200);
export const audit = (db, user, action, resource = null) => db.query('INSERT INTO audit_log(user_id,action,resource) VALUES ($1,$2,$3)', [user?.id || null, action, resource]);
export const settings = async (db, key, lock = false) => (await db.query(`SELECT data FROM settings WHERE key=$1${lock ? ' FOR UPDATE' : ''}`, [key])).rows[0]?.data;
export const saveSetting = (db, key, data) => db.query('INSERT INTO settings(key,data) VALUES ($1,$2) ON CONFLICT(key) DO UPDATE SET data=EXCLUDED.data, updated_at=now()', [key, JSON.stringify(data)]);
export const userView = (u) => ({ id: u.id, name: u.name, email: u.email, role: u.role, active: u.active, owner: u.owner, pending: !u.password_hash, lastLogin: u.last_login_at?.toISOString() || null });
