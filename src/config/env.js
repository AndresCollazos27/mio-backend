import path from 'node:path';
import { z } from 'zod';

const flag = (fallback) => z.enum(['true', 'false']).default(String(fallback)).transform((v) => v === 'true');
const databaseUrl = z.url().refine((value) => {
  try { return ['postgres:', 'postgresql:'].includes(new URL(value).protocol); } catch { return false; }
}, 'Usa una URL postgres:// o postgresql://.');
const publicAppUrl = z.url().refine((value) => {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash && url.pathname === '/';
  } catch { return false; }
}, 'Usa el origen HTTP(S) del frontend, sin credenciales, ruta, parámetros ni fragmento.').transform((value) => new URL(value).origin);
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('127.0.0.1'), PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  DATABASE_URL: databaseUrl, DATABASE_ADMIN_URL: databaseUrl.optional(),
  PUBLIC_APP_URL: publicAppUrl.default('http://localhost:5173'), ALLOWED_ORIGINS: z.string().optional(),
  TRUST_PROXY: flag(false), COOKIE_SECURE: flag(false), SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(72).default(12),
  UPLOAD_DIR: z.string().default('uploads'), UPLOAD_MAX_MB: z.coerce.number().min(1).max(20).default(5),
  SMTP_HOST: z.string().optional(), SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(1025), SMTP_SECURE: flag(false),
  SMTP_USER: z.string().optional(), SMTP_PASS: z.string().optional(), MAIL_FROM: z.string().default('MÍO <no-reply@mio.test>'),
  MAIL_WORKER_ENABLED: flag(true), LOG_LEVEL: z.enum(['silent','error','warn','info','debug']).default('info'),
  EVENTS_ENABLED: flag(true),
  WHATSAPP_TOKEN: z.string().optional(), WHATSAPP_PHONE_NUMBER_ID: z.string().regex(/^\d+$/).optional(),
  WHATSAPP_API_VERSION: z.string().regex(/^v\d+\.\d+$/).default('v23.0'), WHATSAPP_LANG: z.string().default('es'),
  PAULA_SITE_KEY: z.string().min(32).max(256).regex(/^[\x21-\x7e]+$/).optional(),
});

export function loadConfig(source = process.env) {
  const result = envSchema.safeParse(Object.fromEntries(Object.entries(source).filter(([, v]) => v !== '' && v !== undefined)));
  if (!result.success) throw new Error(`Configuración inválida: ${result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  const e = result.data;
  if (e.NODE_ENV === 'production' && (!e.COOKIE_SECURE || !e.PUBLIC_APP_URL.startsWith('https://'))) {
    throw new Error('Producción requiere HTTPS y COOKIE_SECURE=true.');
  }
  const allowedOrigins = (e.ALLOWED_ORIGINS || new URL(e.PUBLIC_APP_URL).origin).split(',').map((entry) => {
    try {
      const url = new URL(entry.trim());
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash || (e.NODE_ENV === 'production' && url.protocol !== 'https:')) throw new Error('invalid');
      return url.origin;
    } catch {
      throw new Error('ALLOWED_ORIGINS debe contener orígenes HTTP(S) exactos, sin credenciales, rutas, parámetros ni fragmentos; en producción solo HTTPS.');
    }
  });
  return {
    ...e,
    isProd: e.NODE_ENV === 'production', isTest: e.NODE_ENV === 'test',
    allowedOrigins: [...new Set(allowedOrigins)],
    uploadDir: path.resolve(e.UPLOAD_DIR), uploadMaxBytes: e.UPLOAD_MAX_MB * 1048576,
    publicAppUrl: e.PUBLIC_APP_URL.replace(/\/$/, ''),
  };
}
