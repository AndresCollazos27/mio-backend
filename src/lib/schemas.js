import { z, emailSchema } from './core.js';

const text = z.string().max(20000);
const short = z.string().max(500);
const name = z.string().trim().min(1).max(200);
const image = z.string().max(2048).refine((s) => /^(https?:\/\/|\/uploads\/images\/|[a-zA-Z0-9_-]+$)/.test(s), 'Usa una imagen subida o una URL HTTP.').nullable();
const link = z.string().max(2048).refine((s) => !s || /^(https?:\/\/|\/[^/\\]|#|whatsapp$|tienda$|servicios$|cat:)/.test(s), 'Enlace no válido.');
const identifier = z.string().min(1).max(100).regex(/^[a-zA-Z0-9_-]+$/);
const money = z.number().int().min(0).max(100000000);
const tone = z.enum(['ph1','ph2','ph3','ph4','ph5','ph6']);
const strings = z.array(short).max(100);
const base = { id: identifier.optional(), name, active: z.boolean().default(false), tone: tone.optional() };
const category = z.object({ ...base, active: z.boolean().default(true), sub: short.optional(), style: z.enum(['normal','italic']).optional(), image: image.optional() }).strict();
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

const head = z.object({ eyebrow: short, t1: short, t2: short, text: text }).strict();
const legal = z.object({ title: short, body: text, required: z.boolean(), updatedAt: short }).strict();
const seoPage = z.object({ label: short, hint: short, slug: short, locked: z.boolean(), title: short, desc: text, index: z.boolean(), image }).strict();
export const settingSchemas = {
  content: z.object({
    slides: z.array(z.object({ id: identifier, eyebrow: short, label: short, t1: short, t2: short, text, cta: short, link, image, imageMobile: image, tone, active: z.boolean() }).strict()).max(30),
    autoplay: z.boolean(), interval: z.number().min(2).max(60), marquee: strings, marqueeSpeed: z.enum(['lenta','normal','rapida']),
    about: z.object({ kicker: short, sub: short, statement: text, highlights: strings, mission: text, vision: text, teamImage: image }).strict(),
    pillars: z.array(z.object({ title: short, text }).strict()).max(20),
    heads: z.object({ servicios: head, especialistas: head, tienda: head, contacto: head }).strict(),
    footer: z.object({ l1: short, l2: short, legal: short, showPayment: z.boolean() }).strict(),
    hidden: z.record(z.string(), z.boolean()), updatedAt: short, updatedBy: short,
  }).strict(),
  contact: z.object({
    sede: short, address: short, city: short, directions: text, mapUrl: link,
    hours: z.array(z.object({ day: short, open: z.boolean(), from: z.string().regex(/^\d{2}:\d{2}$/), to: z.string().regex(/^\d{2}:\d{2}$/) }).strict()).length(7),
    hoursNote: short, phone: short, email: z.union([emailSchema,z.literal('')]), ordersEmail: z.union([emailSchema,z.literal('')]).optional(),
    whatsapp: z.object({ cc: short, number: short, message: short, ring: short, floating: z.boolean() }).strict(),
    socials: z.array(z.object({ id: identifier, name: short, url: link, active: z.boolean() }).strict()).max(20),
  }).strict(),
  seo: z.object({
    identity: z.object({ name: short, descriptor: short, lema: short }).strict(),
    pages: z.object({ inicio: seoPage, tienda: seoPage, servicio: seoPage, producto: seoPage, legal: seoPage, carrito: seoPage }).strict(),
    analytics: z.object({ ga: short, pixel: short, gsc: short }).strict(),
  }).strict(),
  store: z.object({ shippingFee: money, pickupAddress: short, alertsEmail: z.union([emailSchema,z.literal('')]).optional(),
    payment: z.object({ mode: short, methods: short, webhook: short, lastEvent: short.nullable() }).strict().optional(),
    legal: z.object({ terminos: legal, datos: legal }).strict(),
  }).strict(),
  security: z.object({ twoFactor: z.boolean(), idleMinutes: z.union([z.literal(15),z.literal(30),z.literal(60),z.literal(120)]) }).strict(),
};

export const userSchema = z.object({
  id: identifier.optional(), name, email: emailSchema, role: z.enum(['admin','contenido','ventas','consulta']),
  active: z.boolean().default(true), owner: z.boolean().optional(), pending: z.boolean().optional(), lastLogin: short.nullable().optional(),
}).strict();
export const orderSchema = z.object({
  customer: z.object({ name: z.string().trim().min(3).max(200), docType: z.enum(['CC','CE','NIT','PA']), doc: z.string().regex(/^[0-9A-Za-z-]{5,15}$/), email: emailSchema, phone: z.string().max(30).refine((s) => s.replace(/\D/g,'').length >= 10) }).strict(),
  delivery: z.object({ mode: z.enum(['domicilio','sede']), address: short, city: short, notes: text }).strict().superRefine((v, ctx) => {
    if (v.mode === 'domicilio' && (v.address.trim().length < 6 || v.city.trim().length < 3)) ctx.addIssue({ code: 'custom', message: 'Completa dirección y ciudad.' });
  }),
  items: z.array(z.object({ productId: identifier, qty: z.number().int().min(1).max(100) }).strict()).min(1).max(50),
  consent: z.object({ terms: z.boolean(), data: z.boolean(), termsVersion: z.iso.datetime(), dataVersion: z.iso.datetime() }).strict(),
}).strict();
