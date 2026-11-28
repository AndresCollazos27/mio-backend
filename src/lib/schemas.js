import { z, emailSchema } from './core.js';

/** Roles del panel; coinciden con PERMISSIONS de Frontend-Mio/src/context/AuthContext.jsx. */
export const ROLES = ['admin','recepcion','contenido','consulta'];

const text = z.string().max(20000);
const short = z.string().max(500);
const name = z.string().trim().min(1).max(200);
const image = z.string().max(2048).refine((s) => /^(https?:\/\/|\/uploads\/images\/|[a-zA-Z0-9_-]+$)/.test(s), 'Usa una imagen subida o una URL HTTP.').nullable();
const link = z.string().max(2048).refine((s) => !s || /^(https?:\/\/|\/[^/\\]|#|agendar$|whatsapp$|tienda$|servicios$|cat:)/.test(s), 'Enlace no válido.');
const identifier = z.string().min(1).max(100).regex(/^[a-zA-Z0-9_-]+$/);
const money = z.number().int().min(0).max(100000000);
const tone = z.enum(['ph1','ph2','ph3','ph4','ph5','ph6']);
const strings = z.array(short).max(100);
const base = { id: identifier.optional(), name, active: z.boolean().default(false), tone: tone.optional() };
const category = z.object({ ...base, active: z.boolean().default(true), short: short.optional(), sub: short.optional(), style: z.enum(['normal','italic']).optional(), image: image.optional() }).strict();
export const catalogSchemas = {
  categories: category,
  productCategories: z.object({ id: identifier.optional(), name, active: z.boolean().default(true) }).strict(),
  services: z.object({
    ...base, slug: z.string().regex(/^[a-z0-9-]+$/).max(220), categoryId: identifier,
    price: money, priceNote: short.default(''), duration: short.default(''), mode: short.default(''), who: short.default(''),
    short: short.default(''), description: text.default(''), includes: strings.default([]), audience: text.default(''), before: text.default(''),
    faqs: z.array(z.object({ q: short, a: text }).strict()).max(50).default([]), photos: z.array(image).max(20).default([]), image: image.default(null),
    cta: short.default('Agendar por WhatsApp'), waMessage: short.default(''), featured: z.boolean().default(false),
  }).strict(),
  specialists: z.object({
    ...base, title: short.default(''), role: short.default(''), registry: short.default(''), bio: text.default(''), studies: strings.default([]),
    services: z.array(identifier).max(100).default([]), instagram: link.default(''), waMessage: short.default(''), photo: image.default(null),
  }).strict(),
  products: z.object({
    ...base, slug: z.string().regex(/^[a-z0-9-]+$/).max(220), categoryId: identifier, short: short.default(''), description: text.default(''),
    usage: text.default(''), price: money, stock: z.number().int().min(0).max(1000000), version: z.number().int().positive().optional(), photos: z.array(image).max(20).default([]), featured: z.boolean().default(false),
  }).strict(),
};

/** Tipos de aviso al paciente; coinciden con las plantillas del panel. */
export const NOTICE_KINDS = ['reserva','confirmada','recordatorio','reprogramada','cancelada'];
export const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Usa la hora en formato HH:MM.');
export const isoDate = z.iso.date('Usa una fecha válida en formato AAAA-MM-DD.')
  .refine((date) => !date.startsWith('0000-'), 'Usa un año válido.');
const range = z.object({ from: hhmm, to: hhmm }).strict().refine((r) => r.from < r.to, 'El bloque debe terminar después de empezar.');
const waTemplate = z.string().max(512).regex(/^[a-z0-9_]*$/, 'Usa el nombre de la plantilla de Meta (minúsculas, números y guion bajo).');

const head = z.object({ eyebrow: short, t1: short, t2: short, text: text }).strict();
const item = z.object({ title: short, text }).strict();
const legal = z.object({ title: short, body: text, updatedAt: short }).strict();
const seoPage = z.object({ label: short, hint: short, slug: short, locked: z.boolean(), title: short, desc: text, index: z.boolean(), image }).strict();
export const settingSchemas = {
  // Secciones de la página de inicio, en el orden del documento «Landing page».
  content: z.object({
    slides: z.array(z.object({ id: identifier, eyebrow: short, label: short, t1: short, t2: short, text, cta: short, link, image, imageMobile: image, tone, active: z.boolean() }).strict()).max(30),
    autoplay: z.boolean(), interval: z.number().min(2).max(60), marquee: strings, marqueeSpeed: z.enum(['lenta','normal','rapida']),
    about: z.object({ kicker: short, sub: short, statement: text, highlights: strings, body: text, teamImage: image, teamAlt: short }).strict(),
    pillars: z.array(item).max(20),
    process: head.extend({ steps: z.array(item).max(20) }).strict(),
    space: head.extend({ videos: z.array(image).max(10), gallery: z.array(z.object({ image, caption: short }).strict()).max(30) }).strict(),
    backing: head.extend({ seals: z.array(z.object({ icon: identifier, title: short, text }).strict()).max(20), mission: text, vision: text, values: z.array(item).max(20) }).strict(),
    faq: head.extend({ items: z.array(z.object({ q: short, a: text }).strict()).max(50) }).strict(),
    closing: z.object({ cta: short, cta2: short, cta2Message: short, showCta2: z.boolean() }).strict(),
    heads: z.object({ servicios: head, especialistas: head, tienda: head, contacto: head }).strict(),
    footer: z.object({ l1: short, l2: short, legal: short }).strict(),
    hidden: z.record(z.string(), z.boolean()), updatedAt: short, updatedBy: short,
  }).strict(),
  contact: z.object({
    sede: short, address: short, photo: image.optional(), city: short, directions: text, mapUrl: link,
    hours: z.array(z.object({ day: short, open: z.boolean(), from: z.string().regex(/^\d{2}:\d{2}$/), to: z.string().regex(/^\d{2}:\d{2}$/) }).strict()).length(7),
    hoursNote: short, phone: short, email: z.union([emailSchema,z.literal('')]),
    whatsapp: z.object({ cc: short, number: short, message: short, ring: short, floating: z.boolean() }).strict(),
    socials: z.array(z.object({ id: identifier, name: short, url: link, active: z.boolean() }).strict()).max(20),
  }).strict(),
  seo: z.object({
    identity: z.object({ name: short, descriptor: short, lema: short }).strict(),
    pages: z.object({ inicio: seoPage, tienda: seoPage, servicio: seoPage, producto: seoPage, legal: seoPage }).strict(),
    analytics: z.object({ ga: short, pixel: short, gsc: short }).strict(),
  }).strict(),
  // La tienda es un catálogo: los productos se compran en la sede, sin pedidos ni pago en línea.
  store: z.object({
    inStore: z.object({ note: text, waMessage: short }).strict(),
    legal: z.object({ terminos: legal, datos: legal }).strict(),
  }).strict(),
  security: z.object({ twoFactor: z.boolean(), idleMinutes: z.union([z.literal(15),z.literal(30),z.literal(60),z.literal(120)]) }).strict(),
  agenda: z.object({
    settings: z.object({ minAdvanceHours: z.number().int().min(0).max(72), maxDaysAhead: z.number().int().min(7).max(180), fewSlots: z.number().int().min(1).max(10), closeOnHolidays: z.boolean() }).strict(),
    services: z.record(identifier, z.object({ minutes: z.number().int().min(5).max(480), buffer: z.number().int().min(0).max(120), cap: z.number().int().min(1).max(99), online: z.boolean() }).strict()),
    // Clave: id del especialista o «sede». Siete días, de domingo (0) a sábado (6).
    schedules: z.record(identifier, z.array(z.object({ open: z.boolean(), blocks: z.array(range).max(10) }).strict()).length(7)),
    closures: z.array(z.object({ id: identifier, date: isoDate, who: identifier, reason: short, from: hhmm.optional(), to: hhmm.optional() }).strict()
      .refine((c) => (c.from === undefined) === (c.to === undefined) && (c.from === undefined || c.from < c.to), 'El bloqueo por horas necesita inicio y fin.')).max(500),
  }).strict(),
  notifications: z.object({
    reminderHours: z.union([z.literal(24), z.literal(48), z.literal(72)]),
    channels: z.object({ whatsapp: z.boolean(), email: z.boolean() }).strict(),
    team: z.object({ email: z.union([emailSchema, z.literal('')]), whatsapp: short, onNew: z.boolean(), onChange: z.boolean(), onCancel: z.boolean(), dailySummary: z.boolean() }).strict(),
    templates: z.object(Object.fromEntries(NOTICE_KINDS.map((k) => [k, text]))).strict(),
    subjects: z.object(Object.fromEntries(NOTICE_KINDS.map((k) => [k, short]))).strict(),
    // Nombre de la plantilla aprobada en Meta por tipo de aviso; vacío = WhatsApp no configurado para ese aviso.
    whatsapp: z.object(Object.fromEntries([...NOTICE_KINDS, 'equipoNueva', 'equipoCambio', 'equipoCancelada'].map((k) => [k, waTemplate]))).strict(),
  }).strict(),
  integrations: z.object({
    paula: z.object({ active: z.boolean(), serviceId: identifier.nullable(), specialistId: identifier.nullable() }).strict(),
  }).strict(),
};

export const userSchema = z.object({
  id: identifier.optional(), name, email: emailSchema, role: z.enum(ROLES),
  active: z.boolean().default(true), owner: z.boolean().optional(), pending: z.boolean().optional(), lastLogin: short.nullable().optional(),
}).strict();

/** Usuario del contenido inicial: sin contraseña; se crea con user:create o con «¿Olvidaste tu contraseña?». */
export const seedUserSchema = z.object({ id: identifier, name, email: emailSchema, role: z.enum(ROLES), active: z.boolean().default(true), owner: z.boolean().default(false) }).strict();
