import { randomUUID } from 'node:crypto';
import path from 'node:path';
import sharp from 'sharp';
import { fileTypeFromBuffer } from 'file-type';
import { audit, fail } from '../lib/core.js';

export async function uploadRoutes(app) {
  app.post('/api/uploads', { preHandler: app.requireRoles('admin','contenido','recepcion'), config: { rateLimit: { max: 30, timeWindow: '15 minutes' } } }, async (req, reply) => {
    const file = await req.file();
    if (!file || file.fieldname !== 'file') fail(400, 'Selecciona una imagen.', 'BAD_FILE');
    const buffer = await file.toBuffer();
    const type = await fileTypeFromBuffer(buffer);
    if (!type || !['image/jpeg','image/png','image/webp','image/avif'].includes(type.mime)) fail(400, 'Sube una imagen JPG, PNG, WebP o AVIF.', 'BAD_FILE');
    const name = `${randomUUID()}.webp`;
    try {
      await sharp(buffer, { limitInputPixels: 40000000, failOn: 'error' }).rotate().resize({ width: 2000, height: 2000, fit: 'inside', withoutEnlargement: true }).webp({ quality: 85 }).toFile(path.join(app.config.uploadDir, 'images', name));
    } catch { fail(400, 'No pudimos procesar la imagen.', 'BAD_FILE'); }
    await audit(app.pg, req.user, 'uploads.create', name);
    return reply.code(201).send({ url: `/uploads/images/${name}` });
  });
}
