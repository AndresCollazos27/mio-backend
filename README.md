# Backend MÍO

API en JavaScript ESM con Fastify 5, PostgreSQL 18, Argon2id y validación Zod. Sigue la organización y decisiones de seguridad del backend de Paula Londoño, adaptadas al CMS y al catálogo de MÍO. La tienda es un catálogo: los productos se compran en la sede, sin pedidos ni pago en línea.

## Ejecución

Desde la carpeta superior, `start.ps1` prepara y levanta el conjunto completo. Para iniciar manualmente:

```powershell
npm ci
docker compose --env-file docker-mio/.env -f docker-mio/docker-compose.yml up -d --wait
npm run db:migrate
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
src/modules/mail.js        Cola SMTP con reintentos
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

Roles: `admin`, `recepcion`, `contenido` y `consulta`, igual que la matriz `PERMISSIONS` del frontend.

Las escrituras requieren `Origin` incluido en `ALLOWED_ORIGINS`. Vite redirige `/api` y `/uploads` a la API para mantener el mismo origen en el navegador. En producción usa un proxy del mismo dominio. No hay configuración CORS para alojar el frontend en otro origen.

En local se permiten explícitamente `http://localhost:5173` y `http://127.0.0.1:5173`, además de ambas direcciones en4173 para preview. Si cambias `ALLOWED_ORIGINS` en `.env`, reinicia la API. En producción define solo los orígenes HTTPS reales del sitio.

## Usuarios y correo

```powershell
$env:USER_PASSWORD = 'Una clave larga elegida por ti'
npm run user:create -- --email persona@ejemplo.com --name 'Nombre' --role admin
Remove-Item Env:USER_PASSWORD
```

Si el usuario ya existe sin contraseña (los del contenido inicial), el script le asigna la primera; si ya tiene, la conserva. El titular se crea con `--owner` y debe ser `admin`. Las invitaciones del panel se activan mediante un enlace de un solo uso, válido por 48 h; la recuperación vence en 30 min. Restablecer contraseña, cambiar rol o desactivar acceso revoca sesiones.

`SMTP_HOST=127.0.0.1`, `SMTP_PORT=1025` entrega los mensajes en Mailpit. Se consultan en http://localhost:8025. Para correo real configura `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM`. El trabajador procesa `message_outbox` cada 2 s, reintenta con espera exponencial hasta 8 intentos y conserva `last_error`. Las notificaciones se encolan en la misma transacción que el cambio de negocio.

La verificación en dos pasos está desactivada al instalar y se puede activar en Usuarios. En equipos nuevos pide código por correo: 10 min, 5 intentos; luego reconoce ese dispositivo durante 30 días. El tiempo de inactividad del panel se aplica en el servidor; la actualización automática del contenido no lo prolonga.

## Base de datos y migraciones

El proyecto Docker `consultorio-mio`, los contenedores `mio-db` y `mio-mail`, y los volúmenes `consultorio_mio_pgdata` / `consultorio_mio_maildata` son exclusivos de MIO. No se reutilizan los del otro consultorio. Puertos publicados solo en `127.0.0.1`.

`init.sql` es la **base**: roles, tablas, índices, relaciones, permisos y todo el contenido inicial (textos de la página de inicio, fotos de la sede y del equipo, categorías, servicios, especialistas, productos y los usuarios del equipo). Solo corre con un volumen nuevo. Los usuarios quedan **sin contraseña**: la primera se asigna con `npm run user:create` o con «¿Olvidaste tu contraseña?» (en local el correo llega a Mailpit). La API usa `mio_app` con permisos de datos; el dueño `mio_owner` se usa para inicialización, scripts, migraciones y pruebas.

Al cambiar el contenido inicial, edita `data/initial.json` y ejecuta `npm run db:init:generate`. Esto actualiza el SQL para instalaciones nuevas; en cada despliegue se le agrega lo que haga falta. `npm run db:seed` carga la semilla en una base vacía y no toca una instalación que ya tiene contenido.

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

Para producción: HTTPS, `NODE_ENV=production`, `COOKIE_SECURE=true`, origen y `PUBLIC_APP_URL` reales y correo real. El contenido entre corchetes, los legales y los datos de contacto siguen pendientes de información de MÍO.
