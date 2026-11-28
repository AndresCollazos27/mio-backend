# Backend MÍO

API en JavaScript ESM con Fastify 5, PostgreSQL 18, Argon2id y validación Zod. Sigue la organización y decisiones de seguridad del backend de Paula Londoño, adaptadas al CMS y al catálogo de MÍO. La tienda es un catálogo: los productos se compran en la sede, sin pedidos ni pago en línea.

## Ejecución

Desde la carpeta superior, `start.ps1` prepara y levanta el conjunto completo. Para iniciar manualmente:

```powershell
npm ci
docker compose --env-file docker-mio/.env -f docker-mio/docker-compose.yml up -d --wait
npm run db:migrate
npm run db:seed
npm run dev
```

Copia los `.env.example` al preparar otro entorno y configura contraseñas coincidentes entre `DATABASE_URL`, `DATABASE_ADMIN_URL` y `docker-mio/.env`. No copies credenciales del proyecto de referencia. El puerto local de la API es **3001**, porque Windows rechazó 8080 en esta máquina.

## Estructura

```text
src/app.js                 Construcción de la API para servidor y pruebas
src/server.js              Arranque y cierre de conexiones
src/config/env.js          Variables validadas y controles de producción
src/db/                    Pool, transacciones y migrador
src/lib/                   Validación, esquemas, errores, utilidades y auditoría
src/modules/auth.js        Sesión, bloqueo, recuperación, OTP y dispositivos
src/modules/users.js       Roles, invitaciones y revocación de acceso
src/modules/catalog.js     CRUD, orden y configuración del sitio
src/modules/bootstrap.js   Datos públicos y del panel según permisos
src/modules/uploads.js     Verificación y conversión de imágenes
src/modules/mail.js        Cola SMTP de los correos de acceso
src/modules/appointments.js Reservas y cambios de citas
src/modules/notices-worker.js Envío de avisos de citas y recordatorios
docker-mio/init.sql        Roles, esquema y TODO el contenido inicial (fotos, servicios, usuarios…)
docker-mio/migrations/     Cambios incrementales NNN_nombre.sql
data/initial.json          Fuente del contenido base (se toma de Frontend-Mio/src/data/seed.js)
docs/openapi.json          Contrato generado de la API
scripts/                   Semilla, administrador y generación de SQL/documentación
test/api.test.js           Pruebas de integración con PostgreSQL real
```

## Contrato y permisos

`docs/openapi.json` describe los endpoints, cuerpos, cookies, errores y efectos de cada operación. Se sirve en `/api/openapi.json`. Regenera con `npm run docs` al cambiar esquemas.

- `/api/bootstrap`: datos públicos activos; con sesión agrega lo permitido por rol. Nunca expone hashes o tokens.
- `/api/auth/*`: login, logout, sesión, recuperación, restablecimiento y verificación por código.
- `/api/services`, `/service-categories`, `/specialists`: editan `admin` y `contenido`.
- `/api/products`, `/product-categories`: editan `admin` y `recepcion`.
- `/api/content`, `/contact`, `/seo`: editan `admin` y `contenido`.
- `/api/store`, `/security`, `/users`: solo `admin`.
- `/api/uploads`: `admin`, `contenido`, `recepcion`; máximo 5 MB por defecto.
- `POST /api/public/appointments` recibe reservas en línea. `/api/appointments` y `/api/patients` se consultan con los roles `admin`, `recepcion` y `consulta`. Escriben `admin` y `recepcion`.
- `/api/agenda` y `/api/notification-settings` se modifican con rol `admin`. `/api/admin/events` mantiene actualizado el panel de reservas.

Roles: `admin`, `recepcion`, `contenido` y `consulta`, igual que la matriz `PERMISSIONS` del frontend.

Las escrituras del sitio y del panel requieren `Origin` incluido en `ALLOWED_ORIGINS`. Vite redirige `/api` y `/uploads` a la API para mantener el mismo origen en el navegador. En producción Nginx conserva ese origen. El backend de Paula llama a las dos rutas privadas por loopback con `Authorization: Bearer` y la clave compartida, y en cada reserva envía la IP del paciente (`X-Client-IP`): el cupo es de 20 reservas por hora por paciente y 600 por hora en total, así un abuso desde una IP no apaga la agenda en línea de los demás.

En local se permiten explícitamente `http://localhost:5173` y `http://127.0.0.1:5173`, además de ambas direcciones en el puerto 4173 para preview. Si cambias `ALLOWED_ORIGINS` en `.env`, reinicia la API. En producción define el origen HTTPS de MÍO.

## Usuarios y correo

```powershell
$env:USER_PASSWORD = 'Una clave larga elegida por ti'
npm run user:create -- --email persona@ejemplo.com --name 'Nombre' --role admin
Remove-Item Env:USER_PASSWORD
```

Si el usuario ya existe sin contraseña (los del contenido inicial), el script le asigna la primera; si ya tiene, la conserva. El titular se crea con `--owner` y debe ser `admin`. Las invitaciones del panel se activan mediante un enlace de un solo uso, válido por 48 h; la recuperación vence en 30 min. Restablecer contraseña, cambiar rol o desactivar acceso revoca sesiones.

`SMTP_HOST=127.0.0.1`, `SMTP_PORT=1025` entrega los mensajes en Mailpit durante el desarrollo. Se consultan en http://localhost:8025. El worker de acceso procesa `message_outbox` cada dos segundos y reintenta hasta ocho veces. Los avisos de citas se guardan en `notices` en la misma transacción que la cita. Su worker hace hasta cinco intentos y registra el resultado en el panel.

La verificación en dos pasos está desactivada al instalar y se puede activar en Usuarios. En equipos nuevos pide código por correo: 10 min, 5 intentos; luego reconoce ese dispositivo durante 30 días. El tiempo de inactividad del panel se aplica en el servidor; la actualización automática del contenido no lo prolonga.

## Base de datos y migraciones

El proyecto Docker `consultorio-mio`, los contenedores `mio-db` y `mio-mail`, y los volúmenes `consultorio_mio_pgdata` / `consultorio_mio_maildata` son exclusivos de MÍO. Los puertos se publican en `127.0.0.1`.

`init.sql` es la **base**: roles, tablas, índices, relaciones, permisos y todo el contenido inicial (textos de la página de inicio, fotos de la sede y del equipo, categorías, servicios, especialistas, productos y los usuarios del equipo). Solo corre con un volumen nuevo. Los usuarios quedan **sin contraseña**: la primera se asigna con `npm run user:create` o con «¿Olvidaste tu contraseña?» (en local el correo llega a Mailpit). La API usa `mio_app` con permisos de datos; el dueño `mio_owner` se usa para inicialización, scripts, migraciones y pruebas.

Al cambiar el contenido inicial, edita `data/initial.json` y ejecuta `npm run db:init:generate` para actualizar el SQL de instalaciones nuevas. Después de migrar una base existente, `npm run db:seed` inserta solo los ajustes de reservas que falten (`agenda`, `notifications` e `integrations`). Una base vacía recibe el contenido completo.

Para cambios de esquema crea `docker-mio/migrations/NNN_descripcion.sql`, inclúyelo también en `init.sql` y ejecuta `npm run db:migrate`. El migrador tiene bloqueo y aplica cada archivo una sola vez.

Recrear la base local desde `init.sql` (borra todos los datos locales, incluido el buzón de Mailpit):

```powershell
docker compose --env-file docker-mio/.env -f docker-mio/docker-compose.yml down -v
docker compose --env-file docker-mio/.env -f docker-mio/docker-compose.yml up -d --wait
npm run user:create -- --email admin@mio.test --name 'Paula Londoño' --owner
```

El último comando toma la contraseña de `USER_PASSWORD` o de `LOCAL_ADMIN_PASSWORD` del `.env`. No uses `down -v` en producción.

## Seguridad y verificación

Sesiones httpOnly, SameSite Strict y Secure obligatorio en producción; tokens aleatorios guardados como hash; contraseñas Argon2id; bloqueo de cuenta tras 5 fallos durante 15 min; límites por IP; permisos comprobados en el servidor; SQL parametrizado; auditoría de cambios; imágenes verificadas por bytes y recodificadas a WebP sin metadatos.

`npm test` crea una BD independiente `mio_test_*`, ejecuta pruebas de permisos, persistencia, contenido inicial, invitación, recuperación, OTP, concurrencia, idempotencia y archivos, y la elimina al terminar. Necesita `DATABASE_ADMIN_URL` con permiso para crear bases. Las comprobaciones del frontend se ejecutan con `npm run build` desde `Frontend-Mio`.

La revisión del 9 de noviembre de 2026 agregó cobertura de concurrencia entre editores y ventas, bloqueos de autenticación, límites de OTP, paginación, consentimiento y correo. El detalle está en [docs/REVISION.md](docs/REVISION.md).

Los productos incluyen una `version`; actualizar uno exige reenviar la versión leída. Una modificación concurrente devuelve `409 STALE_PRODUCT` para impedir que un formulario antiguo pise el inventario que otra persona actualizó. Falta de versión devuelve `428`.

Un correo de acceso se retira del cuerpo guardado en la cola después de enviarlo o de agotar sus reintentos. El rol de la API no puede alterar ni borrar auditoría ni modificar el registro de migraciones.

## Producción en el VPS compartido

Los dominios de MÍO y Paula usan bloques independientes de Nginx. MÍO escucha en `127.0.0.1:3001` con PM2 y su base PostgreSQL en `127.0.0.1:5434`. Paula escucha en `127.0.0.1:8080` y usa su propia base en `127.0.0.1:5433`.

1. Instala Node.js 22.9 o superior y ejecuta `npm ci`. Configura `docker-mio/.env` y el `.env` del backend con sus contraseñas. En producción levanta únicamente PostgreSQL.

   ```sh
   docker compose --env-file docker-mio/.env -f docker-mio/docker-compose.yml up -d --wait db
   npm run db:migrate && npm run db:seed
   ```

2. En `.env` de MÍO configura `NODE_ENV=production`, `COOKIE_SECURE=true`, `TRUST_PROXY=true`, `EVENTS_ENABLED=true` y `MAIL_WORKER_ENABLED=true`. Usa el origen HTTPS de MÍO en `PUBLIC_APP_URL` y `ALLOWED_ORIGINS`.
3. Genera una clave aleatoria de al menos 32 caracteres. Guárdala como `PAULA_SITE_KEY` en MÍO y como `MIO_SITE_KEY` en Paula. Configura `MIO_API_URL=http://127.0.0.1:3001` en Paula.
4. Configura un remitente autorizado con `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS` y `MAIL_FROM`. Para WhatsApp, carga `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_API_VERSION` y `WHATSAPP_LANG`, luego registra las plantillas aprobadas en Notificaciones. Las plantillas de equipo reciben cinco parámetros posicionales en este orden: paciente, servicio, fecha, hora y código. El panel indica si cada canal está en modo simulado.
5. Arranca la API con `pm2 start deploy/ecosystem.config.cjs` y guarda la configuración con `pm2 save`. En actualizaciones usa `pm2 restart mio-api --update-env`. Publica el `dist` de `Frontend-Mio` compilado con `VITE_USE_MOCKS=false` y `VITE_API_URL=/api`.
6. Instala el bloque de `deploy/nginx.conf.example` y `deploy/nginx-security.conf` como el fragmento de configuración indicado, con dominio, certificados y directorio de frontend reales. Corre `nginx -t` antes de recargar. `/api/integrations/` devuelve 404 en el dominio público. El recurso de administración `/api/integrations` comprueba la sesión y el rol. Nginx reenvía `/api/admin/events` sin almacenamiento en búfer y sirve las imágenes de `/uploads/images/` mediante la API.

### Copia diaria

Programa `deploy/backup.sh` con una cuenta que pueda ejecutar Docker y escribir en `/var/backups/mio`. El script guarda un archivo comprimido con la base y las imágenes, conserva 14 días y publica cada archivo cuando la copia está completa. Si usas una carpeta de subidas distinta de `uploads`, configura su ruta absoluta en `MIO_UPLOAD_DIR` para la copia. Ejemplo de cron para un backend en `/opt/mio/Backend-Mio`.

```cron
20 3 * * * /bin/sh /opt/mio/Backend-Mio/deploy/backup.sh >> /var/log/mio-backup.log 2>&1
```
