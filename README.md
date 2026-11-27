# Backend MIO

API en JavaScript ESM con Fastify 5, PostgreSQL 18, Argon2id y validación Zod. Sigue la organización y decisiones de seguridad del backend de Paula Londoño, adaptadas al CMS, tienda e inventario de MIO.

## Ejecución

Desde la carpeta superior, `start.ps1` prepara y levanta el conjunto completo. Para iniciar manualmente:

```powershell
npm ci
docker compose --env-file docker-mio/.env -f docker-mio/docker-compose.yml up -d --wait
npm run db:migrate
npm run db:seed
npm start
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
src/modules/orders.js      Pedidos, reservas, pagos locales y entrega
src/modules/uploads.js     Verificación y conversión de imágenes
src/modules/mail.js        Cola SMTP con reintentos
docker-mio/init.sql        Roles, esquema y TODO el contenido inicial
docker-mio/migrations/     Cambios incrementales NNN_nombre.sql
data/initial.json          Fuente del contenido base, independiente del frontend
docs/openapi.json          Contrato generado de la API
scripts/                   Semilla, administrador y generación de SQL/documentación
test/api.test.js           Pruebas de integración con PostgreSQL real
```

## Contrato y permisos

`docs/openapi.json` describe los endpoints, cuerpos, cookies, errores y efectos de cada operación. Se sirve en `/api/openapi.json`. Regenera con `npm run docs` al cambiar esquemas.

- `/api/bootstrap`: datos públicos activos; con sesión agrega lo permitido por rol. Nunca expone hashes o tokens.
- `/api/auth/*`: login, logout, sesión, recuperación, restablecimiento y verificación por código.
- `/api/services`, `/service-categories`, `/specialists`: editan `admin` y `contenido`.
- `/api/products`, `/product-categories`: editan `admin` y `ventas`.
- `/api/content`, `/contact`, `/seo`: editan `admin` y `contenido`.
- `/api/store`, `/security`, `/users`: solo `admin`.
- `/api/orders`: creación pública; historial para `admin`, `ventas`, `consulta`.
- `/api/orders/:id/shipping`: `admin` y `ventas`, con pago aprobado.
- `/api/uploads`: `admin`, `contenido`, `ventas`; máximo 5 MB por defecto.

Las escrituras requieren `Origin` incluido en `ALLOWED_ORIGINS`. Vite redirige `/api` y `/uploads` a la API para mantener el mismo origen en el navegador. En producción usa un proxy del mismo dominio. No hay configuración CORS para alojar el frontend en otro origen.

En local se permiten explícitamente `http://localhost:5173` y `http://127.0.0.1:5173`, además de ambas direcciones en4173 para preview. Si cambias `ALLOWED_ORIGINS` en `.env`, reinicia la API. En producción define solo los orígenes HTTPS reales del sitio.

## Usuarios y correo

```powershell
$env:USER_PASSWORD = 'Una clave larga elegida por ti'
npm run user:create -- --email persona@ejemplo.com --name 'Nombre' --role admin
Remove-Item Env:USER_PASSWORD
```

El script conserva usuarios existentes y no cambia contraseñas. El titular se crea con `--owner` y debe ser `admin`. Las invitaciones del panel se activan mediante un enlace de un solo uso, válido por 48 h; la recuperación vence en 30 min. Restablecer contraseña, cambiar rol o desactivar acceso revoca sesiones.

`SMTP_HOST=127.0.0.1`, `SMTP_PORT=1025` entrega los mensajes en Mailpit. Se consultan en http://localhost:8025. Para correo real configura `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM`. El trabajador procesa `message_outbox` cada 2 s, reintenta con espera exponencial hasta 8 intentos y conserva `last_error`. Las notificaciones se encolan en la misma transacción que el cambio de negocio.

La verificación en dos pasos está desactivada al instalar y se puede activar en Usuarios. En equipos nuevos pide código por correo: 10 min, 5 intentos; luego reconoce ese dispositivo durante 30 días. El tiempo de inactividad del panel se aplica en el servidor; la actualización automática del contenido no lo prolonga.

## Pedidos e inventario

Precios, totales y envío se calculan en el servidor. El checkout exige aceptación de términos y datos; se guardan fecha y versiones de los textos aceptados. Cada pedido tiene referencia aleatoria y un `accessToken`: el comprador lo conserva en `sessionStorage`, y la BD guarda solo su hash. Consultar un pedido requiere ese token o un rol de ventas autorizado.

Una reserva dura 30 min por defecto (`ORDER_RESERVATION_MINUTES`). Reservar no reduce el stock físico, pero retira unidades de la disponibilidad pública. Aprobar descuenta el stock una sola vez; rechazar, anular o vencer libera reservas. Bloqueos transaccionales evitan sobreventa y descuentos duplicados. El panel no permite bajar stock por debajo de las unidades reservadas. Un producto con historial de pedidos se desactiva en lugar de borrarse.

El modo `PAYMENT_MODE=local` guarda aprobaciones/pendientes/rechazos reales en la BD para probar todo el flujo, **sin cobros reales**. El endpoint local exige el token de la compra y no se habilita en producción. `PAYMENT_MODE=disabled` deshabilita nuevos pagos. No hay una pasarela externa ni un webhook bancario configurado: falta elegir proveedor e incorporar sus credenciales y validación de eventos antes de cobrar dinero.

Cambiar una entrega a cancelado no hace reembolsos ni repone inventario; eso exige un flujo financiero explícito cuando se integre la pasarela.

## Base de datos y migraciones

El proyecto Docker `consultorio-mio`, los contenedores `mio-db` y `mio-mail`, y los volúmenes `consultorio_mio_pgdata` / `consultorio_mio_maildata` son exclusivos de MIO. No se reutilizan los del otro consultorio. Puertos publicados solo en `127.0.0.1`.

`init.sql` contiene roles, tablas, índices, relaciones, permisos y todo el catálogo/contenido base. Solo corre con un volumen nuevo. No contiene usuarios, claves ni pedidos ficticios. La API usa `mio_app` con permisos de datos; el dueño `mio_owner` se usa para inicialización, scripts, migraciones y pruebas.

Al cambiar el contenido inicial, edita `data/initial.json` y ejecuta `npm run db:init:generate`. Esto actualiza el SQL para instalaciones nuevas. `npm run db:seed` es una recuperación idempotente si faltó la semilla, y conserva los cambios de una instalación existente.

Para cambios de esquema crea `docker-mio/migrations/001_descripcion.sql` y ejecuta `npm run db:migrate`. El migrador tiene bloqueo y aplica cada archivo una sola vez. No uses `docker compose down -v` para actualizar: elimina los datos.

## Seguridad y verificación

Sesiones httpOnly, SameSite Strict y Secure obligatorio en producción; tokens aleatorios guardados como hash; contraseñas Argon2id; bloqueo de cuenta tras 5 fallos durante 15 min; límites por IP; permisos comprobados en el servidor; SQL parametrizado; auditoría de cambios; imágenes verificadas por bytes y recodificadas a WebP sin metadatos.

`npm test` crea una BD independiente `mio_test_*`, ejecuta pruebas de permisos, persistencia, invitación, recuperación, OTP, concurrencia, idempotencia, reservas y archivos, y la elimina al terminar. Necesita `DATABASE_ADMIN_URL` con permiso para crear bases. Las comprobaciones del frontend se ejecutan con `npm run build` desde `Frontend-Mio`.

La revisión del 9 de noviembre de 2026 agregó cobertura de concurrencia entre editores y ventas, bloqueos de autenticación, límites de OTP, paginación, consentimiento y correo. El detalle está en [docs/REVISION.md](docs/REVISION.md).

Los productos incluyen una `version`; actualizar uno exige reenviar la versión leída. Una venta o modificación concurrente devuelve `409 STALE_PRODUCT` para impedir que un formulario antiguo reponga unidades vendidas. Falta de versión devuelve `428`.

El inicio del panel carga los últimos 100 pedidos y métricas agregadas de todo el historial. `/api/orders` ofrece paginación y filtros `q`, `range`, `pay`, `ship`, junto con `total`. Las ventas se contabilizan por fecha de aprobación del pago. El checkout envía las versiones de términos y datos que mostró al comprador; versiones antiguas requieren revisar y aceptar de nuevo.

Las transiciones de entrega son `pendiente → en-preparacion → enviado/listo → entregado`, con cancelación terminal. Un correo de acceso se retira del cuerpo guardado en la cola después de enviarlo o de agotar sus reintentos. El rol de la API no puede alterar ni borrar auditoría ni modificar el registro de migraciones.

Para producción: HTTPS, `NODE_ENV=production`, `COOKIE_SECURE=true`, origen y `PUBLIC_APP_URL` reales, correo real y `PAYMENT_MODE=disabled` hasta integrar una pasarela. El servidor rechaza producción con pagos locales habilitados. El contenido entre corchetes del frontend, legales y datos de contacto sigue pendiente de información de MIO.
