import { transaction } from '../db/pool.js';
import { audit, fail, id, parse, userView, z, emailSchema } from '../lib/core.js';
import { userSchema } from '../lib/schemas.js';
import { issuePasswordToken } from './auth.js';

export async function usersRoutes(app) {
  const guard = app.requireRoles('admin');
  const inviteSchema = z.object({ name: z.string().trim().min(1).max(200), email: emailSchema, role: z.enum(['admin','contenido','ventas','consulta']) }).strict();
  const invite = async (req, reply) => {
    const body = parse(inviteSchema, req.body);
    const user = await transaction(app.pg, async (db) => {
      const row = (await db.query('INSERT INTO users(id,name,email,role) VALUES ($1,$2,$3,$4) RETURNING *', [id('U'), body.name, body.email, body.role])).rows[0];
      await issuePasswordToken(db, row, app.config, 'invite');
      await audit(db, req.user, 'users.invite', row.id);
      return userView(row);
    });
    return reply.code(201).send(user);
  };
  app.get('/api/users', { preHandler: guard }, async () => (await app.pg.query('SELECT * FROM users ORDER BY created_at,id')).rows.map(userView));
  app.post('/api/users', { preHandler: guard }, invite);
  app.post('/api/users/invite', { preHandler: guard }, invite);
  app.put('/api/users/:id', { preHandler: guard }, async (req) => {
    const body = parse(userSchema, req.body);
    return transaction(app.pg, async (db) => {
      await db.query('SELECT pg_advisory_xact_lock(731105)');
      const old = (await db.query('SELECT * FROM users WHERE id=$1 FOR UPDATE', [req.params.id])).rows[0];
      if (!old) fail(404, 'No encontramos el usuario.', 'NOT_FOUND');
      if (body.id && body.id !== old.id) fail(400, 'El identificador no coincide.', 'VALIDATION');
      const removingAdmin = old.role === 'admin' && old.active && (!body.active || body.role !== 'admin');
      if ((old.owner || old.id === req.user.id) && (!body.active || body.role !== old.role)) fail(409, 'No puedes desactivar ni cambiar el rol de este administrador.', 'PROTECTED_USER');
      if (removingAdmin && Number((await db.query("SELECT count(*) FROM users WHERE active AND role='admin'")).rows[0].count) <= 1) fail(409, 'Debe quedar un administrador activo.', 'LAST_ADMIN');
      const user = (await db.query('UPDATE users SET name=$2,email=$3,role=$4,active=$5,updated_at=now() WHERE id=$1 RETURNING *', [old.id, body.name, body.email, body.role, body.active])).rows[0];
      if (body.role !== old.role || !body.active || body.email !== old.email) {
        for (const table of ['sessions','trusted_devices','login_challenges','password_tokens']) await db.query(`DELETE FROM ${table} WHERE user_id=$1`, [old.id]);
      }
      await audit(db, req.user, 'users.update', old.id);
      return userView(user);
    });
  });
  app.delete('/api/users/:id', { preHandler: guard }, async (req, reply) => {
    await transaction(app.pg, async (db) => {
      await db.query('SELECT pg_advisory_xact_lock(731105)');
      const old = (await db.query('SELECT * FROM users WHERE id=$1 FOR UPDATE', [req.params.id])).rows[0];
      if (!old) fail(404, 'No encontramos el usuario.', 'NOT_FOUND');
      if (old.owner || old.id === req.user.id) fail(409, 'No puedes eliminar este administrador.', 'PROTECTED_USER');
      if (old.role === 'admin' && old.active && Number((await db.query("SELECT count(*) FROM users WHERE active AND role='admin'")).rows[0].count) <= 1) fail(409, 'Debe quedar un administrador activo.', 'LAST_ADMIN');
      await db.query('DELETE FROM users WHERE id=$1', [old.id]);
      await audit(db, req.user, 'users.delete', old.id);
    });
    return reply.code(204).send();
  });
}
