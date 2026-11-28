import argon2 from 'argon2';
import { randomInt } from 'node:crypto';
import { transaction } from '../db/pool.js';
import { audit, emailSchema, fail, hash, parse, passwordSchema, settings, token, userView, z } from '../lib/core.js';
import { enqueueMail } from './mail.js';
import { ROLES } from '../lib/schemas.js';

const loginSchema = z.object({ email: emailSchema, password: z.string().min(1).max(200) }).strict();
const recoverSchema = z.object({ email: emailSchema }).strict();
const resetSchema = z.object({ token: z.string().length(64), password: passwordSchema }).strict();
export const hashPassword = (password) => argon2.hash(password, { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 });
let dummyHash;
const invalidLogin = () => fail(401, 'El correo o la contraseña no coinciden.', 'INVALID_LOGIN');

export async function findSessionUser(db, sessionHash) {
  const result = await db.query(`SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id
    WHERE s.token_hash=$1 AND s.expires_at>now() AND u.active
    AND s.last_seen_at>now()-make_interval(mins=>(SELECT (data->>'idleMinutes')::int FROM settings WHERE key='security'))`, [sessionHash]);
  return result.rows[0];
}

export async function installAuth(app) {
  dummyHash ||= await hashPassword(token());
  const secure = app.config.COOKIE_SECURE;
  const cookieOptions = { httpOnly: true, secure, sameSite: 'strict', path: '/' };
  app.decorate('sessionCookie', secure ? '__Host-mio-sid' : 'mio-sid');
  const deviceCookie = secure ? '__Host-mio-device' : 'mio-device';
  app.decorateRequest('user', null);
  app.decorateRequest('sessionHash', null);
  app.addHook('onRequest', async (req) => {
    const value = req.cookies[app.sessionCookie];
    if (!value || !/^[a-f0-9]{64}$/.test(value)) return;
    const digest = hash(value);
    const user = await findSessionUser(app.pg, digest);
    if (!user) return;
    req.user = userView(user);
    req.sessionHash = digest;
    // Las lecturas automáticas no cuentan como actividad del equipo.
    if (!['/api/bootstrap', '/api/admin/events'].includes(req.routeOptions.url) && req.query?.check !== '1') {
      await app.pg.query("UPDATE sessions SET last_seen_at=now() WHERE token_hash=$1 AND last_seen_at < now()-interval '30 seconds'", [digest]);
    }
  });
  app.decorate('requireRoles', (...roles) => async (req) => {
    if (!req.user) fail(401, 'Ingresa al panel para continuar.', 'UNAUTHORIZED');
    if (!roles.includes(req.user.role)) fail(403, 'Tu rol no tiene permiso para esta acción.', 'FORBIDDEN');
  });
  const cookieSession = async (db, user, reply, trusted = false) => {
    const value = token();
    await db.query('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES ($1,$2,now()+make_interval(hours=>$3))', [hash(value), user.id, app.config.SESSION_TTL_HOURS]);
    await db.query('UPDATE users SET last_login_at=now(),failed_logins=0,locked_until=NULL WHERE id=$1', [user.id]);
    reply.setCookie(app.sessionCookie, value, { ...cookieOptions, maxAge: app.config.SESSION_TTL_HOURS * 3600 });
    if (trusted) {
      const device = token();
      await db.query("INSERT INTO trusted_devices(token_hash,user_id,expires_at) VALUES ($1,$2,now()+interval '30 days')", [hash(device), user.id]);
      reply.setCookie(deviceCookie, device, { ...cookieOptions, maxAge: 30 * 86400 });
    }
    await audit(db, user, 'auth.login');
    return { ...userView(user), lastLogin: new Date().toISOString() };
  };
  const loginLimit = { rateLimit: { max: 15, timeWindow: '15 minutes' } };
  app.post('/api/auth/login', { config: loginLimit }, async (req, reply) => {
    const body = parse(loginSchema, req.body);
    // El resultado inválido se lanza después del commit, para conservar contador y bloqueo.
    const outcome = await transaction(app.pg, async (db) => {
      const user = (await db.query('SELECT * FROM users WHERE lower(email)=$1 FOR UPDATE', [body.email])).rows[0];
      const valid = await argon2.verify(user?.password_hash || dummyHash, body.password);
      if (!user || !user.active || (user.locked_until && user.locked_until > new Date())) return { invalid: true };
      if (!valid) {
        await db.query("UPDATE users SET failed_logins=failed_logins+1,locked_until=CASE WHEN failed_logins>=4 THEN now()+interval '15 minutes' ELSE NULL END WHERE id=$1", [user.id]);
        return { invalid: true };
      }
      const security = await settings(db, 'security');
      const device = req.cookies[deviceCookie];
      const known = device && (await db.query('SELECT 1 FROM trusted_devices WHERE token_hash=$1 AND user_id=$2 AND expires_at>now()', [hash(device), user.id])).rowCount;
      if (security.twoFactor && !known) {
        const challenge = token();
        const code = String(randomInt(100000, 1000000));
        await db.query('DELETE FROM login_challenges WHERE user_id=$1', [user.id]);
        await db.query("INSERT INTO login_challenges(token_hash,user_id,code_hash,expires_at) VALUES ($1,$2,$3,now()+interval '10 minutes')", [hash(challenge), user.id, hash(`${challenge}:${code}`)]);
        await enqueueMail(db, user.email, 'Tu código de acceso a MIO', `Tu código de acceso es ${code}. Vence en 10 minutos. Si no solicitaste este ingreso, ignora este correo.`, { sensitive: true });
        return { challenge, requiresTwoFactor: true };
      }
      return cookieSession(db, user, reply);
    });
    if (outcome.invalid) invalidLogin();
    return outcome;
  });
  app.post('/api/auth/verify', { config: loginLimit }, async (req, reply) => {
    const body = parse(z.object({ challenge: z.string().length(64), code: z.string().regex(/^\d{6}$/) }).strict(), req.body);
    const outcome = await transaction(app.pg, async (db) => {
      const challengeHash = hash(body.challenge);
      // Todo flujo de acceso bloquea primero users y después sus tokens. La
      // lectura inicial solo identifica al usuario; la validez se reevalúa
      // una vez adquiridos ambos bloqueos, incluso si otro login lo reemplazó.
      const candidate = (await db.query('SELECT user_id FROM login_challenges WHERE token_hash=$1', [challengeHash])).rows[0];
      if (!candidate) return { invalid: true };
      const user = (await db.query('SELECT * FROM users WHERE id=$1 AND active FOR UPDATE', [candidate.user_id])).rows[0];
      if (!user) return { invalid: true };
      const challenge = (await db.query('SELECT * FROM login_challenges WHERE token_hash=$1 AND user_id=$2 AND expires_at>now() AND attempts<5 FOR UPDATE', [challengeHash, user.id])).rows[0];
      if (!challenge) return { invalid: true };
      if (challenge.code_hash !== hash(`${body.challenge}:${body.code}`)) {
        await db.query('UPDATE login_challenges SET attempts=attempts+1 WHERE token_hash=$1', [challenge.token_hash]);
        return { invalid: true };
      }
      await db.query('DELETE FROM login_challenges WHERE token_hash=$1', [challenge.token_hash]);
      return cookieSession(db, user, reply, true);
    });
    if (outcome.invalid) fail(401, 'El código no es válido o ya venció.', 'INVALID_CODE');
    return outcome;
  });
  app.get('/api/auth/me', { preHandler: app.requireRoles(...ROLES) }, (req) => req.user);
  app.post('/api/auth/logout', async (req, reply) => {
    if (req.sessionHash) await app.pg.query('DELETE FROM sessions WHERE token_hash=$1', [req.sessionHash]);
    reply.clearCookie(app.sessionCookie, cookieOptions);
    return reply.code(204).send();
  });
  app.post('/api/auth/recover', { config: { rateLimit: { max: 5, timeWindow: '15 minutes' } } }, async (req, reply) => {
    const { email } = parse(recoverSchema, req.body);
    await transaction(app.pg, async (db) => {
      const user = (await db.query('SELECT * FROM users WHERE lower(email)=$1 AND active FOR UPDATE', [email])).rows[0];
      if (!user) return;
      await issuePasswordToken(db, user, app.config, 'reset');
    });
    return reply.code(204).send();
  });
  app.post('/api/auth/reset', { config: loginLimit }, async (req, reply) => {
    const body = parse(resetSchema, req.body);
    const passwordHash = await hashPassword(body.password);
    await transaction(app.pg, async (db) => {
      const tokenHash = hash(body.token);
      const candidate = (await db.query('SELECT user_id FROM password_tokens WHERE token_hash=$1', [tokenHash])).rows[0];
      if (!candidate) fail(400, 'El enlace no es válido o ya venció. Solicita uno nuevo.', 'INVALID_TOKEN');
      const user = (await db.query('SELECT * FROM users WHERE id=$1 AND active FOR UPDATE', [candidate.user_id])).rows[0];
      if (!user) fail(400, 'El enlace no es válido.', 'INVALID_TOKEN');
      const record = (await db.query('SELECT * FROM password_tokens WHERE token_hash=$1 AND user_id=$2 AND expires_at>now() AND used_at IS NULL FOR UPDATE', [tokenHash, user.id])).rows[0];
      if (!record) fail(400, 'El enlace no es válido o ya venció. Solicita uno nuevo.', 'INVALID_TOKEN');
      await db.query('UPDATE users SET password_hash=$2,failed_logins=0,locked_until=NULL,updated_at=now() WHERE id=$1', [user.id, passwordHash]);
      await db.query('UPDATE password_tokens SET used_at=now() WHERE user_id=$1', [user.id]);
      for (const table of ['sessions','trusted_devices','login_challenges']) await db.query(`DELETE FROM ${table} WHERE user_id=$1`, [user.id]);
      await audit(db, user, 'auth.reset');
    });
    reply.clearCookie(app.sessionCookie, cookieOptions);
    return reply.code(204).send();
  });
}

export async function issuePasswordToken(db, user, config, purpose) {
  const value = token();
  await db.query('UPDATE password_tokens SET used_at=now() WHERE user_id=$1 AND used_at IS NULL', [user.id]);
  await db.query('INSERT INTO password_tokens(token_hash,user_id,purpose,expires_at) VALUES ($1,$2,$3,now()+make_interval(mins=>$4))', [hash(value), user.id, purpose, purpose === 'invite' ? 2880 : 30]);
  const url = `${config.publicAppUrl}/admin/restablecer#token=${value}`;
  await enqueueMail(db, user.email, purpose === 'invite' ? 'Tu invitación al panel de MIO' : 'Recupera tu acceso a MIO', `${purpose === 'invite' ? 'Te invitamos al equipo de MIO.' : 'Recibimos una solicitud para recuperar tu acceso.'}\n\nCrea tu contraseña en este enlace:\n${url}\n\nVence en ${purpose === 'invite' ? '48 horas' : '30 minutos'} y solo puede usarse una vez.`, { sensitive: true });
}
