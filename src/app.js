import fs from 'node:fs/promises';
import path from 'node:path';
import Fastify, { LogController } from 'fastify';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import { AppError, fail } from './lib/core.js';
import { installAuth } from './modules/auth.js';
import { catalogRoutes } from './modules/catalog.js';
import { usersRoutes } from './modules/users.js';
import { bootstrapRoutes } from './modules/bootstrap.js';
import { uploadRoutes } from './modules/uploads.js';
import { patientRoutes } from './modules/patients.js';
import { appointmentRoutes } from './modules/appointments.routes.js';
import { agendaRoutes } from './modules/agenda.js';
import { createEventBus, eventRoutes, publish } from './modules/events.js';
import { authorizeIntegration, integrationRoutes } from './modules/integrations.js';
import { createMailWorker } from './modules/mail.js';
import { alertRoutes } from './modules/alerts.js';
import { notificationRoutes } from './modules/notices.js';
import { createMessaging } from './modules/messaging.js';
import { createNoticeWorker, noticeTestRoutes } from './modules/notices-worker.js';

export async function buildApp({ config, pool, messaging }) {
  const app = Fastify({
    logger: config.isTest ? false : { level: config.LOG_LEVEL, redact: ['req.headers.cookie','req.headers.authorization','res.headers.set-cookie'] },
    trustProxy: config.TRUST_PROXY, bodyLimit: 512 * 1024, forceCloseConnections: true,
    // No registrar URL con parámetros potencialmente sensibles.
    logController: new LogController({ disableRequestLogging: true }),
  });
  app.decorate('config', config);
  app.decorate('pg', pool);
  app.decorate('messaging', messaging ?? createMessaging(config, app.log));
  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) return reply.code(err.status).send({ message: err.message, code: err.code, errors: err.errors });
    if (err.code === '23505') return reply.code(409).send({ message: 'Ya existe un registro con ese correo o identificador.', code: 'CONFLICT' });
    if (err.code === '23503' || err.code === '23001') return reply.code(409).send({ message: 'El registro está relacionado con otros datos. Desactívalo o revisa sus relaciones.', code: 'RELATED_RECORD' });
    if (err.code === '23514') return reply.code(409).send({ message: 'El cambio incumple una regla de inventario o de datos.', code: 'CONSTRAINT' });
    if (err.code === 'FST_REQ_FILE_TOO_LARGE') return reply.code(413).send({ message: `La imagen supera ${config.UPLOAD_MAX_MB} MB.`, code: 'FILE_TOO_LARGE' });
    if (err.statusCode >= 400 && err.statusCode < 500) return reply.code(err.statusCode).send({ message: err.statusCode === 429 ? 'Demasiadas solicitudes. Intenta más tarde.' : 'La solicitud no es válida.', code: err.code || 'BAD_REQUEST' });
    req.log.error({ err }, 'Error de la API');
    return reply.code(500).send({ message: 'Ocurrió un error inesperado. Intenta de nuevo.', code: 'INTERNAL' });
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ message: 'Ruta no encontrada.', code: 'NOT_FOUND' }));
  await app.register(helmet, { contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } }, crossOriginResourcePolicy: { policy: 'same-origin' }, hsts: config.isProd });
  await app.register(rateLimit, { max: config.isTest ? 100000 : 300, timeWindow: '1 minute' });
  await app.register(cookie);
  app.addHook('onRequest', async (req) => {
    if (authorizeIntegration(req)) return;
    if (['GET','HEAD','OPTIONS'].includes(req.method)) return;
    let origin = req.headers.origin;
    if (!origin && req.headers.referer) { try { origin = new URL(req.headers.referer).origin; } catch { /* origen inválido */ } }
    if (!config.allowedOrigins.includes(origin)) fail(403, 'Origen no permitido.', 'ORIGIN_FORBIDDEN');
  });
  app.addHook('onSend', async (req, reply, payload) => {
    if (req.url.startsWith('/api/')) { reply.header('Cache-Control','no-store'); reply.header('Vary','Cookie'); }
    return payload;
  });
  await installAuth(app);
  await app.register(multipart, { limits: { fileSize: config.uploadMaxBytes, files: 1, fields: 2, parts: 3 } });
  const imageDir = path.join(config.uploadDir, 'images');
  await fs.mkdir(imageDir, { recursive: true });
  await app.register(fastifyStatic, { root: imageDir, prefix: '/uploads/images/', index: false, dotfiles: 'deny', immutable: true, maxAge: '365d' });
  app.get('/api/health', async (_req, reply) => {
    try { await pool.query('SELECT 1'); return { service: 'mio-api', status: 'ok', database: 'ok' }; }
    catch { return reply.code(503).send({ status: 'unavailable', database: 'unavailable' }); }
  });
  app.get('/api/openapi.json', async (_req, reply) => reply.type('application/json').send(await fs.readFile(new URL('../docs/openapi.json', import.meta.url), 'utf8')));
  const eventBus = config.EVENTS_ENABLED ? createEventBus({ connectionString: config.DATABASE_URL, log: app.log }) : null;
  app.decorate('eventBus', eventBus);
  for (const routes of [catalogRoutes, usersRoutes, bootstrapRoutes, uploadRoutes, patientRoutes, appointmentRoutes,
    agendaRoutes, integrationRoutes, eventRoutes, alertRoutes, notificationRoutes, noticeTestRoutes]) await app.register(routes);
  const mailWorker = createMailWorker(app);
  const noticeWorker = createNoticeWorker(app, { publish });
  app.decorate('mailWorker', mailWorker);
  app.decorate('noticeWorker', noticeWorker);
  eventBus?.subscribe(({ resources }) => { if (resources.includes('notices')) noticeWorker.poke(); });
  app.addHook('onReady', async () => {
    await eventBus?.start();
    mailWorker.start();
    noticeWorker.start();
  });
  app.addHook('onClose', async () => { await Promise.all([mailWorker.stop(), noticeWorker.stop(), eventBus?.stop()]); });
  return app;
}
