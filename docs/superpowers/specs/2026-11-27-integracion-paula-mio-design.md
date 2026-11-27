# Integración del sitio de la Dra. Paula Londoño con MÍO — Diseño

Fecha: 2026-11-27 · Estado: borrador para aprobación

Repositorios involucrados (todos en la misma máquina de desarrollo y, en producción, en el mismo VPS):

| Repositorio | Carpeta local | Papel después de la integración |
| --- | --- | --- |
| `mio-backend` | `consultorio_mio/Backend-Mio` | **Único motor de citas**: agenda, pacientes, avisos, panel |
| `Frontend-Mio` | `consultorio_mio/Frontend-Mio` | Sitio de MÍO y **panel operativo** de todas las citas |
| `BackEnd-PaulaLondono` | `oftalmologia_paulalondono/BackEnd-PaulaLondono` | Login, servicios informativos y puente hacia MÍO |
| `FrontEnd-PaulaLondono` | `oftalmologia_paulalondono/FrontEnd-PaulaLondono` | Landing de la doctora + reserva de la consulta general |

---

## 1. Intención

La Dra. Paula Londoño tenía una plataforma propia (landing, reserva en línea y panel de citas). Ahora su
práctica forma parte de **MÍO**, un consultorio con varios especialistas y una sola sede. Las citas de todos los
especialistas deben manejarse en **un solo lugar: el panel de MÍO**.

Lo fundamental: **cuando alguien agenda en el sitio de la Dra. Paula, la cita aparece en el panel de MÍO**, en la
agenda de la doctora, sin que nadie la copie a mano.

Todo pasa a ser MÍO: la sede, la dirección y los avisos. La Fundación Oftalmológica Vejarano deja de aparecer.

### Cómo se ve cuando está listo

1. Una paciente entra al sitio de la Dra. Paula, pulsa «Agendar» y ve los días y horas **realmente libres** de la
   doctora para la consulta general (las mismas que vería en el sitio de MÍO).
2. Elige martes 9:30, escribe sus datos y confirma. Recibe el código `MIO-261201-0930` y un aviso por WhatsApp o
   correo, con la marca MÍO y la dirección de la sede.
3. En el panel de MÍO, en segundos y sin recargar, aparece la cita **pendiente**, marcada «Sitio Dra. Paula», en
   Citas y en Calendario; la campana del panel muestra «Nueva cita desde el sitio de la Dra. Paula».
4. Recepción la confirma; la paciente recibe la confirmación y, un día antes, el recordatorio.
5. Si el servidor de MÍO no responde, el sitio de la doctora sigue en pie y ofrece agendar por WhatsApp.

---

## 2. Objetivos, no objetivos y antiobjetivos

### Objetivos

- El backend de MÍO implementa el motor de citas completo: agenda por especialista, horas libres, citas,
  pacientes, avisos (correo y WhatsApp), recordatorios, alertas al equipo y actualización en vivo del panel.
- Todo lo que tenía el panel de la Dra. Paula queda en el panel de MÍO, bien integrado: citas, calendario,
  horarios (con bloqueos por horas y festivos), **pacientes**, notificaciones, reportes, bandeja de avisos.
- El sitio de la Dra. Paula solo permite agendar **la consulta general**; el resto de servicios es informativo.
  Los procedimientos se programan desde el panel de MÍO después de la consulta.
- El sitio de la Dra. Paula **no lee contenido de MÍO**: solo le pide las horas libres de la doctora y le envía la
  cita guardada. Su landing y sus servicios informativos se siguen editando en su propio panel.
- El backend de MÍO queda al día con su propio frontend (rol `recepcion`, tienda sin pedidos, contenido nuevo).
- Los dos sistemas corren en el mismo VPS.

### No objetivos

- SMS (se quita también la opción del panel de MÍO).
- Respuestas de WhatsApp entrantes, webhooks de estado de Meta, chat.
- Historia clínica o archivos médicos.
- Pagos en línea, domicilios o pedidos (la tienda de MÍO es catálogo con compra en la sede).
- Que el paciente cancele o reprograme por su cuenta desde un enlace (se hace por WhatsApp con el equipo).
- Volver editables más textos de la landing de Paula de los que ya lo son (hoy: los servicios).
- Migrar citas de la base de Paula: no está en producción y no hay citas reales.
- Varias sedes.

### Antiobjetivos (cosas que harían fallar el proyecto aunque «funcione»)

- **Dos citas en la misma hora** del mismo especialista, por cualquier camino (sitio MÍO, sitio Paula, panel).
- Que el sitio de Paula ofrezca horas que en MÍO ya están ocupadas o bloqueadas.
- Datos personales de pacientes expuestos en cualquier respuesta pública o del puente.
- Dos lugares donde se editen los mismos horarios o el mismo servicio reservable.
- Que una caída de MÍO deje el sitio de Paula en blanco o con errores técnicos visibles.
- La palabra «Vejarano» en cualquier pantalla, correo o mensaje.

---

## 3. Restricciones

- Mismo stack en los cuatro repositorios: Node ≥ 22.9, Fastify 5, PostgreSQL 18 en Docker, `pg` sin ORM, Zod 4,
  Argon2id, nodemailer; frontends React 19 + Vite 6 + React Router 7 sin librerías de UI.
- Zona horaria `America/Bogota` forzada en el proceso (como ya hacen ambos backends).
- Textos en español de Colombia. En textos la marca se escribe **MÍO**; referencias técnicas (`MIO-…`,
  `mio-demo-db`, `mio-api`) no cambian (regla de `Frontend-Mio/CLAUDE.md`).
- `Frontend-Mio/src/services/api.js` sigue siendo la única puerta de datos; el modo demostración
  (`VITE_USE_MOCKS`) debe seguir funcionando en los dos frontends. Si cambia la forma de los datos de ejemplo,
  se sube `VERSION` en `Frontend-Mio/src/services/db.js`.
- Ley 1581 de 2012: toda reserva guarda la autorización de tratamiento de datos (fecha y origen).
- Producción en un solo VPS: Nginx delante, Node con PM2, PostgreSQL en Docker escuchando solo en `127.0.0.1`.
- El frontend de MÍO lo trabaja también Manuel (repositorio compartido): no romper el modo demo ni su flujo.

---

## 4. Enfoques considerados

### 4.1 Dónde vive el motor de citas

| Opción | Qué implica | Veredicto |
| --- | --- | --- |
| **A. Traer al backend de MÍO los módulos de Paula** y ampliarlos a varios especialistas, con la forma de datos del panel de MÍO | Se reutiliza lo probado en Paula: bloqueo contra doble reserva, cola con reintentos, recordatorios, WhatsApp Meta, festivos, eventos en vivo, pruebas | **Elegida** |
| B. Escribirlo de cero en MÍO siguiendo el modo demo de su frontend | Encaja con el panel, pero repite trabajo ya resuelto y probado | Descartada |
| C. Dejar el backend de Paula como motor de citas de ambos | Contradice «todo es MÍO» y deja la agenda fuera del consultorio | Descartada |

Precisión: de Paula se reutilizan la **infraestructura** (transacciones, bloqueo por día, cola de mensajes,
worker, proveedores, plantillas HTML, bus de eventos, festivos, normalización de celulares) y el **criterio de
pacientes por documento**. Las **reglas de horarios** se toman del frontend de MÍO
(`src/utils/availability.js`), porque modelan varios especialistas, cupos por servicio y la agenda
«Sede · por asignar», cosas que el motor de Paula (una sola doctora) no tiene.

### 4.2 Cómo habla el sitio de Paula con MÍO

| Opción | Qué implica | Veredicto |
| --- | --- | --- |
| **A. Servidor a servidor**: el frontend de Paula solo habla con su backend; ese backend llama a MÍO por `127.0.0.1` con una clave secreta | MÍO solo acepta citas «Sitio Dra. Paula» de quien tiene la clave; la ruta no se publica en internet; si MÍO falla, el backend de Paula responde con el aviso de WhatsApp | **Elegida** |
| B. El navegador del paciente llama directo a la reserva pública de MÍO | Menos código, pero cualquiera podría marcar citas como «Sitio Dra. Paula» y el sitio dependería del dominio de MÍO en el navegador | Descartada |

Como los dos sistemas están en el mismo VPS, la llamada de A no sale de la máquina.

---

## 5. Arquitectura

```
                 Internet (HTTPS)
        ┌──────────────┴───────────────┐
   dominio de MÍO                dominio de la Dra. Paula
        │ Nginx                        │ Nginx
        ▼                              ▼
 Frontend-Mio (dist)          FrontEnd-PaulaLondono (dist)
        │ /api, /uploads               │ /api, /uploads/services
        ▼                              ▼
 mio-api 127.0.0.1:3001  ◄──────  oftalmologia-api 127.0.0.1:8080
   │  (motor de citas)     HTTP     │  (login, servicios informativos,
   │                     loopback   │   puente hacia MÍO)
   │                     + clave    │
   ▼                                ▼
 PostgreSQL «mio»               PostgreSQL «oftalmologia»
 (127.0.0.1:5434)               (127.0.0.1:5433)
   │
   └── correo (SMTP) y WhatsApp Cloud API de Meta: solo los envía MÍO
```

Reglas:

- El dominio público de MÍO **no** expone `/api/integrations/` (Nginx responde 404). Solo se llega por
  `127.0.0.1:3001` desde el propio VPS, y además con clave.
- El backend de Paula no guarda citas, pacientes ni horarios. No envía avisos de citas.
- El sitio de Paula carga su landing aunque MÍO esté caído; solo la reserva depende de MÍO.

---

## 6. Backend de MÍO

### 6.1 Ponerse al día con su frontend (fase 1)

**Estado: hecho el 2026-11-27.** Esquemas, rol `recepcion`, tienda sin pedidos (migración
`002_catalogo_sede.sql`) y contenido inicial regenerado desde el frontend. `init.sql` es la base de todo lo inicial,
incluidos los usuarios del equipo sin contraseña; en cada despliegue se le agrega lo que haga falta.

Hoy `Backend-Mio` va atrasado respecto a `Frontend-Mio`:

| Tema | Hoy en el backend | Debe quedar |
| --- | --- | --- |
| Roles | `admin`, `contenido`, `ventas`, `consulta` | `admin`, `recepcion`, `contenido`, `consulta` (los `ventas` existentes pasan a `recepcion`) |
| Tienda | Pedidos, pago local, reservas de inventario, `orders`, `order_items`, `payment_events`, `products.reserved` | Catálogo sin pedidos. Se eliminan rutas `/api/orders*`, tablas, columna `reserved`, barrido de reservas, `PAYMENT_MODE` y `ORDER_RESERVATION_MINUTES` (también la regla de producción que exige `PAYMENT_MODE=disabled`) |
| `store` | `shippingFee`, `pickupAddress`, `alertsEmail`, `payment`, `legal` | `inStore { note, waMessage }` y `legal { terminos, datos }` (`{ title, body, updatedAt }`) |
| `content` | Esquema viejo (sin proceso, sede, respaldo, preguntas, cierre) | Esquema del frontend actual: `about`, `pillars`, `process`, `space`, `backing`, `faq`, `closing`, `heads`, etc. |
| Contenido inicial | `data/initial.json` viejo | Regenerado desde `Frontend-Mio/src/data/seed.js` (solo contenido y catálogo; sin usuarios, citas ni pacientes) |
| Permisos | `ventas` en productos, subidas, bootstrap | `recepcion` según la matriz `PERMISSIONS` de `Frontend-Mio/src/context/AuthContext.jsx` |
| `/api/health` | Devuelve `paymentMode` | Sin `paymentMode` |

Esquemas: `src/lib/schemas.js` refleja exactamente las formas del frontend actual (siguen siendo `.strict()`).

Cada cambio de esquema va como migración numerada en `docker-mio/migrations/` **y** en `docker-mio/init.sql`
(como hoy). El contenido y el catálogo van en `data/initial.json` → `init.sql` (`npm run db:init:generate`).
Como nada está en producción, las bases locales toman el contenido nuevo recreando el volumen de Docker
(pasos documentados en el README; Docker lo maneja el equipo, no los scripts de `npm`). El administrador se
vuelve a crear con `user:create`. Las migraciones de estructura sí deben correr sobre una base existente sin
perder datos.

### 6.2 Modelo de datos nuevo (fase 2)

Tablas nuevas (migración `NNN_reservas.sql`; nombres orientativos, el constructor puede ajustarlos):

**`patients`** — una persona por documento.
`id`, `first_name`, `last_name`, `doc_type` (`CC|TI|CE|PA`), `doc`, `phone`, `email`, `notes`,
`consent_at`, `consent_origin` (`web|sitio-paula|panel`), `created_at`, `updated_at`; único (`doc_type`, `doc`).

**`appointments`**
`id`, `code` (único), `patient_id` → patients (RESTRICT), `service_id` → services (RESTRICT),
`specialist_id` → specialists (RESTRICT, **nulo = «Sede · por asignar»**), `date`, `start`, `minutes`,
`status` (`pendiente|confirmada|reprogramada|atendida|no-asistio|cancelada`),
`channel` (`whatsapp|email`, por dónde se avisa), `source` (`web|admin|telefono|whatsapp|sitio-paula`),
`first_time`, `reason`, `notes`, `cancel_reason`,
contacto escrito en esta reserva (`contact_first_name`, `contact_last_name`, `contact_phone`, `contact_email`),
`needs_review`, `history` (jsonb `[{ at, text }]`), `integration_ref` (único, nulo; idempotencia del puente),
`created_by` → users, `created_at`, `updated_at`.
Índices por `date`, (`specialist_id`, `date`), (`status`, `date`), `patient_id`.

**`notices`** — cola **e** historial de avisos de citas (los correos de acceso siguen en `message_outbox`).
`id`, `appointment_id` → appointments (CASCADE), `audience` (`paciente|equipo`),
`kind` (`reserva|confirmada|recordatorio|reprogramada|cancelada|nueva|cambio`),
`channel` (`email|whatsapp`), `recipient`, `body` (texto enviado, se guarda al enviar),
`status` (`pendiente|enviando|enviado|simulado|fallido|omitido`), `send_after`, `attempts`, `last_error`,
`provider_ref`, `sent_at`, `created_at`, `updated_at`. Un solo recordatorio pendiente por cita (índice parcial).

**`staff_alerts`** — bandeja (campana) del panel.
`id`, `type` (`nueva|reprogramada|cancelada|recordatorio|sistema`), `title`, `body`, `appointment_id`,
`read` (compartido por todo el equipo), `dedupe_key` (único), `created_at`.

**`settings`** — se admiten tres claves nuevas (JSON validado con Zod, como `content`):

- `agenda`: misma forma que el frontend (`settings`, `services`, `schedules`, `closures`), ampliada:
  - `settings.closeOnHolidays` (bool, por defecto `true`): los festivos de Colombia cierran la agenda.
  - `closures[]` admite `from`/`to` (`HH:MM`) opcionales: con ellos el cierre es **por horas** (bloqueo parcial,
    como en Paula); sin ellos, todo el día.
- `notifications`: forma actual del frontend (`reminderHours`, `channels`, `team`, `templates`) sin `sms`, más
  `subjects` (asunto del correo por tipo), `whatsapp` (nombre de la plantilla aprobada en Meta por tipo) y
  `team.dailySummary`.
- `integrations`: `{ paula: { active, serviceId, specialistId } }`. El contenido inicial lo deja activo con la
  Dra. Paula Londoño y la «Consulta de oftalmología» del catálogo de MÍO.

La agenda queda como un solo JSON (no tablas) porque el panel ya la edita y guarda completa (`PUT /agenda`),
igual que `content`; se guarda bajo bloqueo de la fila de `settings`.

### 6.3 Horas libres

`src/lib/availability.js` del backend es un **port fiel** de `Frontend-Mio/src/utils/availability.js` (con las
fechas de `utils/dates.js`), con dos ampliaciones que se aplican **en los dos archivos**:

1. Cierres por horas (`from`/`to`): bloquean los inicios que se crucen con ese tramo.
2. Festivos de Colombia (`colombianHolidays(year)`, portado de `BackEnd-PaulaLondono/src/lib/holidays.js`)
   cuando `closeOnHolidays` está activo.

Encabezado obligatorio en ambos archivos: «si cambias una regla aquí, cámbiala también allá». Las pruebas del
backend cubren las reglas con casos fijos (duración + pausa, cupo por día, anticipación mínima, días hacia
adelante, cierres de día y por horas, festivos, «cualquier especialista», agenda de la sede).

### 6.4 Citas

Operaciones (todas en transacción):

| Operación | Quién | Reglas |
| --- | --- | --- |
| Reservar en línea (sitio MÍO) | Público | Solo servicios con `online`; ventana y anticipación públicas; `specialistId: 'any'` asigna a quien tenga menos citas ese día (`pickProvider`); queda `pendiente`; aviso `reserva` al paciente; alertas al equipo según ajustes; recordatorio programado |
| Reservar desde el sitio de Paula | Puente (§6.8) | Igual que la anterior, pero servicio y especialista fijos por configuración; `source = sitio-paula` |
| Crear desde el panel | `admin`, `recepcion` | Origen `admin|telefono|whatsapp`; estado inicial elegido; `notify` opcional |
| Editar | `admin`, `recepcion` | Si cambia servicio, especialista, fecha u hora, se revalida el horario; historial |
| Cambiar estado | `admin`, `recepcion` | Confirmar, atendida, no asistió, cancelar (motivo y comentario), volver a pendiente. Una cita cancelada no cambia más (se agenda otra). |
| Reprogramar | `admin`, `recepcion` | Nueva fecha/hora/especialista; estado `reprogramada`; aviso opcional |

Reglas transversales:

- **Sin doble reserva**: antes de comprobar el horario se toma `pg_advisory_xact_lock` **por especialista y día**
  (`hashtext('agenda:' || especialista || ':' || fecha)`, con `sede` para «por asignar»), así dos especialistas
  pueden recibir reservas al mismo tiempo sin esperarse. «Cualquier especialista» bloquea a todos los candidatos
  de ese día; reprogramar bloquea el horario viejo y el nuevo. Varios bloqueos se toman siempre en el mismo orden
  (especialista y fecha ascendentes) para no trabarse. La comprobación usa §6.3 con las citas activas leídas
  dentro del bloqueo.
- **Código** `MIO-AAMMDD-HHMM`, con sufijo `-2`, `-3`… si ya existe (varios especialistas a la misma hora); se
  genera dentro del bloqueo.
- `minutes` se copia de la agenda del servicio al reservar.
- Cada cambio agrega una línea a `history` con quién lo hizo.
- Los avisos y el recordatorio se recalculan en cada cambio (port de `syncReminder` de Paula).
- Cada cambio publica un evento (§6.7) y se audita.

Respuesta de la API: la **forma de cita del frontend de MÍO** (`id`, `code`, `serviceId`, `specialistId`, `date`,
`start`, `minutes`, `status`, `patient { firstName, lastName, docType, doc, phone, email, firstTime }`,
`patientId`, `reason`, `channel`, `source`, `notes`, `cancelReason`, `createdAt`, `history`, `needsReview`),
para que `upsert('appointments', …)` de `api.js` funcione sin adaptar pantallas.

### 6.5 Pacientes

- Se identifican por tipo y número de documento. **Sin ser estrictos**: es normal que alguien escriba un solo
  nombre una vez y los dos otra, o que cambie de celular o de correo.
- **Reserva en línea o desde el sitio de Paula** con un documento que ya existe: la cita guarda el contacto
  escrito (a ese contacto van los avisos) y el paciente toma el celular y el correo más recientes (los anteriores
  quedan en su historial). Los nombres se comparan con tolerancia (sin tildes ni mayúsculas, en cualquier orden,
  y basta con que uno contenga al otro). Solo si los nombres **no se parecen en nada** (probablemente otra persona
  con un documento mal escrito) la cita queda `needs_review` y el panel muestra «Revisar datos»; en ese caso no se
  tocan los datos del paciente. Nada de esto bloquea la reserva.
- **Desde el panel**: lo escrito por el equipo actualiza al paciente y limpia `needs_review`.
- Rutas: buscar y listar paginado (`GET /api/patients?q=&limit=&offset=`), ver uno con sus citas, editar.
- Los pacientes **no** van en el bootstrap (crecen sin límite); la página Pacientes los consulta.

### 6.6 Avisos

- **Plantillas**: texto por tipo (`reserva`, `confirmada`, `recordatorio`, `reprogramada`, `cancelada`) con las
  variables del frontend: `{paciente}` `{servicio}` `{especialista}` `{fecha}` `{hora}` `{codigo}` `{sede}`.
  El correo usa ese texto y su asunto; WhatsApp usa la plantilla aprobada en Meta cuyo nombre está en
  `notifications.whatsapp[tipo]`, con las variables como parámetros en orden de aparición (criterio de Paula).
- **Canal**: el que eligió el paciente. Si es correo y no hay correo, va por WhatsApp; si es WhatsApp y el celular
  no es válido, va por correo si existe; si no hay ninguno, el aviso queda `omitido` con el motivo. Si un canal
  está apagado en Ajustes, se usa el otro.
- **Cola y worker**: port del worker de Paula (`claimDue` con `FOR UPDATE SKIP LOCKED`, reintentos con espera
  1/5/15/60 min hasta 5 intentos, mensajes atascados en `enviando` vuelven a la cola, omisión si la cita ya no
  aplica o ya pasó). El texto se arma **al enviar** con los datos vigentes. Se despierta al encolar.
- **Proveedores**: SMTP con el transporte que ya existe en MÍO; WhatsApp Cloud API de Meta
  (`WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_API_VERSION`, `WHATSAPP_LANG`). Sin credenciales,
  cada canal funciona en modo **simulado** (registra, no envía). El panel muestra el modo de cada canal.
- **Correo HTML** con la marca MÍO (paleta de `Frontend-Mio/CLAUDE.md`, logo MÍO), portado de
  `email-layout.js` de Paula, con la tarjeta de la cita y la dirección de la sede (de `contact`).
- **Recordatorio**: `reminderHours` antes de la cita (24, 48 o 72); cambiar el ajuste recalcula los pendientes.
- **Equipo**: correo en nueva, cambio y cancelación según `team.onNew/onChange/onCancel`, por defecto a
  `administracion@consultoriomio.com` (el correo que ya usaba el sitio de la Dra. Paula). WhatsApp al equipo
  queda implementado (número en `team.whatsapp` y plantillas de Meta propias) pero inactivo hasta que MÍO tenga la
  cuenta; mientras tanto funciona en modo simulado. Resumen diario opcional; entradas en la campana para nueva cita en línea, cambios, cancelaciones,
  recordatorio enviado y fallos de envío. Las del sitio de Paula dicen «Nueva cita desde el sitio de la Dra. Paula».
- **Envío de prueba** de una plantilla (solo `admin`), como en Paula.
- Historial que ve el panel: los `notices` mapeados a la forma del frontend (`programado` = pendiente con fecha
  futura; además `fallido` y `omitido`, que el panel hoy no conoce y debe mostrar).

### 6.7 Panel en vivo

Port del bus de Paula: `pg_notify` al confirmar cada cambio, una conexión `LISTEN` por proceso y
`GET /api/admin/events` (SSE, solo personal con sesión; el ping revisa que la sesión siga vigente).
El evento dice qué cambió (`appointments`, `notices`, `alerts`, `agenda`…) y, si aplica, el id de la cita.

### 6.8 Puente para el sitio de Paula

Rutas (solo accesibles por `127.0.0.1`; Nginx de MÍO las niega hacia afuera):

| Ruta | Respuesta |
| --- | --- |
| `GET /api/integrations/paula/availability?from=AAAA-MM-DD&days=N` | `{ available, service { name, minutes }, specialist { title, name }, sede { name, address, city, mapUrl }, days: [{ date, state, times: ['08:00', …] }] }` — solo horas libres, sin datos de citas |
| `POST /api/integrations/paula/bookings` | `201 { appointment { code, date, start, minutes, status }, service, specialist, sede }`; `409 SLOT_TAKEN`; `400` validación; `503` si la integración está apagada |

- **Autenticación**: `Authorization: Bearer <PAULA_SITE_KEY>` (≥ 32 caracteres aleatorios, comparación en tiempo
  constante). Sin la variable configurada, las rutas responden 404. Estas rutas quedan **exentas** de la
  verificación de `Origin` que hoy aplica `src/app.js` a todo lo que no es GET (una llamada de servidor no trae
  `Origin`); solo ellas, y solo con clave válida.
- **Servicio y especialista fijos**: los define `settings.integrations.paula` (`serviceId`, `specialistId`),
  editable por `admin` en el panel de MÍO. Lo que envíe Paula para esos campos se ignora.
  `active: false` apaga el puente (Paula muestra la alternativa de WhatsApp). Si el servicio no está `online`
  en la agenda, `available` es `false`.
- **Cuerpo de la reserva**: `{ date, start, patient { firstName, lastName, docType, doc, phone, email, firstTime },
  reason, channel, consent: true }`. Reglas públicas de §6.4 y §6.5.
- **Idempotencia**: cabecera `Idempotency-Key` (UUID). Si llega repetida, se devuelve la misma cita
  (`integration_ref`). Así un reintento por tiempo de espera no duplica la cita.
- **Límites**: por clave y exentas del límite global por IP (todas las llamadas vienen de `127.0.0.1` y el
  límite por paciente lo aplica el backend de Paula), p. ej. 60 reservas por hora.
- `availability` usa exactamente §6.3 en modo público (misma ventana, anticipación y cupos que el sitio de MÍO).

### 6.9 Bootstrap

- **Público**: lo de hoy + `agenda` (sin motivos de cierres particulares), `notificationSettings.channels` y
  `appointments` como **ocupaciones** sin datos personales (`{ id, date, start, minutes, serviceId,
  specialistId, busy: true }`, desde hoy hasta `maxDaysAhead`). El sitio de MÍO sigue calculando horas en el
  navegador con §6.3 y el servidor revalida al guardar. (`isActive` del frontend debe aceptar `busy: true`.)
- **Personal** (`admin`, `recepcion`, `consulta`): agenda completa, citas de los últimos 90 días y todas las
  futuras, historial de avisos (últimos 400), ajustes de avisos, campana (últimas 200 y no leídas),
  `integrations` y modo de proveedores (solo `admin`). Rango más antiguo: `GET /api/appointments?from=&to=`.
  `contenido` no recibe citas (en el panel no tiene acceso a Citas).

### 6.10 Rutas y permisos (resumen)

| Recurso | Lectura | Escritura |
| --- | --- | --- |
| Citas | `admin`, `recepcion`, `consulta` | `admin`, `recepcion` |
| Pacientes | `admin`, `recepcion`, `consulta` | `admin`, `recepcion` |
| Agenda (`PUT /api/agenda`) | `admin`, `recepcion` | `admin` |
| Ajustes de avisos (`PUT /api/notification-settings`), envío de prueba | `admin`, `recepcion` | `admin` |
| Integración Paula (`PUT /api/integrations`) | `admin` | `admin` |
| Campana | `admin`, `recepcion`, `consulta` | marcar leído: los mismos |
| Productos y categorías de productos | según `PERMISSIONS` | `admin`, `recepcion` |
| Subir imágenes | — | `admin`, `contenido`, `recepcion` |

Rutas de citas que el frontend ya espera (ver `api.js`): `POST /appointments`, `PATCH /appointments/:id`,
`POST /appointments/:id/status`, `POST /appointments/:id/reschedule`, `PUT /agenda`,
`PUT /notification-settings`. La reserva pública usa `POST /api/public/appointments` (rate limit por IP):
en modo real, `createAppointment` de `api.js` llama a esa ruta cuando `source` es `web` y a
`POST /appointments` cuando la cita la crea el equipo.
`docs/openapi.json` se actualiza con todo.

---

## 7. Sitio y panel de MÍO (`Frontend-Mio`)

En modo real, cada función de reservas de `api.js` llama a su ruta (los cuerpos ya están esbozados ahí);
el modo demo no cambia de comportamiento.

Cambios visibles en el panel:

- **Pacientes** (nueva, grupo Reservas): búsqueda por nombre, documento o celular; ficha con datos, historial de
  citas y avisos, edición, y resolución de «Revisar datos». Permiso `pacientes` en `PERMISSIONS`:
  `admin` y `recepcion` editan, `consulta` ve, `contenido` no entra.
- **Campana** en la barra del panel con contador de no leídas y lista; cada aviso abre su cita.
- **En vivo**: el panel escucha `/api/admin/events` y trae solo lo que cambió; se mantiene el refresco al volver a
  la pestaña y un respaldo lento si el stream se cae.
- **Citas y Calendario**: origen «Sitio Dra. Paula» con distintivo; marca «Revisar datos»; rango histórico bajo
  demanda.
- **Agenda y horarios**: cierres por horas (desde–hasta), interruptor «Cerrar en festivos» con la lista de los
  próximos festivos, y una tarjeta **«Sitio de la Dra. Paula»** (recibir reservas sí/no, especialista y
  servicio reservables, estado de la última reserva recibida).
- **Notificaciones**: estados `fallido` y `omitido`, asunto de correo y nombre de plantilla de WhatsApp por tipo,
  envío de prueba, modo de cada canal (real o simulado). Se quita SMS.
- El sitio público de MÍO no cambia para el paciente: oftalmología lleva a la Dra. Paula, cabello a quien haga
  microinjerto, según los servicios de cada especialista y la agenda. Un solo cambio: el correo pasa a ser
  opcional (hoy es obligatorio); el celular sigue obligatorio.
- Mientras WhatsApp no esté configurado, un paciente sin correo no recibe avisos automáticos: el historial lo
  muestra como simulado u omitido para que recepción lo contacte.

Modo demo: la página Pacientes arma la lista a partir de las citas de ejemplo; campana y eventos se simulan con
el almacén local. Se sube `VERSION` de `db.js`.

---

## 8. Sitio de la Dra. Paula

### 8.1 Backend (`BackEnd-PaulaLondono`)

**Se queda**: login, recuperación y cambio de contraseña, usuarios (solo rol `admin`), servicios **informativos**
con sus imágenes, bootstrap público, salud, seguridad y auditoría. Los correos de invitación y recuperación
siguen saliendo de aquí (son de su panel).

**Se va**: citas, disponibilidad, horarios, bloqueos, festivos, pacientes, plantillas y ajustes de avisos, cola,
worker de citas, WhatsApp, bandeja, eventos en vivo y sus pruebas. Migración que elimina esas tablas y las
columnas de agenda de `services` (`buffer`, `slots_per_day`; `duration` solo si la landing no lo muestra).
Los usuarios con rol `asistente` se desactivan (ya no tendrían secciones) y el rol desaparece.

**Nuevo — puente hacia MÍO**:

- Variables: `MIO_API_URL` (en el VPS `http://127.0.0.1:3001`), `MIO_SITE_KEY`.
- `GET /api/public/availability` → llama a §6.8 con tiempo límite corto (≈ 4 s) y guarda la respuesta unos
  segundos en memoria (≈ 20 s).
- `POST /api/public/bookings` → valida con Zod, mantiene el límite por IP del paciente (hoy 10/h), genera la
  `Idempotency-Key`, reenvía y devuelve la respuesta de MÍO.
- Si MÍO no responde o responde 5xx: `503 { code: 'AGENDA_UNAVAILABLE' }`. Los 409 y 400 de MÍO pasan tal cual.
- Ningún dato de pacientes se guarda en la base de Paula.

**Vejarano → MÍO**: `CLINIC_ADDRESS` y `CLINIC_NAME` por defecto, `brand.js`, `.env.example`, pruebas y
documentación pasan a la sede de MÍO.

### 8.2 Frontend (`FrontEnd-PaulaLondono`)

- **Reserva** (`/agendar`): Fecha y hora → Tus datos → Confirmar → Listo. El servicio es fijo: arriba se ve
  «Consulta general con la Dra. Paula Londoño · duración · Sede MÍO», con los datos de la respuesta del puente.
  - Días y horas: de `GET /api/public/availability`.
  - Datos (alineados con MÍO y con sus mismas validaciones): nombres, apellidos, tipo y número de documento,
    celular de 10 dígitos (**obligatorio**), correo (**opcional**, para no frenar la reserva), ¿primera vez?,
    motivo de consulta, por dónde avisar (WhatsApp, o correo si lo escribió) y autorización de datos.
  - `409`: «Esa hora acaba de ocuparse», se recargan las horas y se vuelve a elegir.
  - `503`: panel con botón de WhatsApp para agendar con el equipo de MÍO.
  - Listo: código MÍO, resumen, archivo `.ics` con la dirección de la sede y «MÍO te confirmará por …».
- **Landing**: los servicios siguen viniendo del backend de Paula y se editan en su panel; solo la consulta
  general lleva a `/agendar`; los demás dicen «Se programa después de tu consulta» con WhatsApp. Barra rápida,
  módulo de agenda y botón móvil apuntan solo a la consulta general.
- **Panel**: queda Servicios (informativos) y Usuarios; se eliminan Resumen, Citas, Calendario, Horarios,
  Pacientes, Notificaciones, Reportes y las actualizaciones en vivo. `/admin` abre Servicios. El formulario de
  Servicios pierde los campos de agenda (pausa, cupos por día) y conserva nombre, descripción, foto, ícono,
  categoría, precio desde, destacado, orden y activo.
- **Sede**: dirección, mapa y textos de `src/data/content.js` pasan a la sede de MÍO.
- **Privacidad**: la página `/privacidad` y el texto de autorización deben decir que **MÍO** es responsable del
  tratamiento de los datos de la reserva (el texto lo aporta MÍO; mientras tanto, marcador entre corchetes).
- Modo demo: horas libres simuladas en el navegador, sin llamar a nadie.

---

## 9. Despliegue en el mismo VPS

- **Procesos** (PM2, modo fork, una instancia cada uno, porque el worker y el SSE viven en el proceso):
  `mio-api` en `127.0.0.1:3001` y `oftalmologia-api` en `127.0.0.1:8080`. MÍO agrega `deploy/` (PM2, Nginx,
  copias de seguridad) tomando como base los de Paula.
- **Bases**: los dos contenedores PostgreSQL actuales, cada uno en `127.0.0.1` y su puerto (MÍO 5434, Paula 5433).
  Mailpit solo en desarrollo (perfil de compose).
- **Nginx**: un bloque por dominio. MÍO: `/api` → 3001, `location /api/integrations/ { return 404; }`,
  `/api/admin/events` sin buffer (`proxy_buffering off`, tiempo de lectura largo), `/uploads/images`.
  Paula: como hoy, sin la ruta de eventos.
- **Secretos**: MÍO `.env` → `PAULA_SITE_KEY`, SMTP, WhatsApp. Paula `.env` → `MIO_API_URL`, `MIO_SITE_KEY`
  (el mismo valor). `ALLOWED_ORIGINS` de MÍO no incluye el dominio de Paula (no hace falta).
- **Copias de seguridad**: la base de MÍO ahora guarda pacientes y citas → copia diaria obligatoria
  (port de `deploy/backup.sh` de Paula). La de Paula sigue con la suya.
- **Orden de arranque**: indiferente. Sin MÍO, el sitio de Paula carga y su reserva ofrece WhatsApp.

---

## 10. Pruebas y verificación

- **Backend MÍO**: pruebas de integración con base temporal y el rol real `mio_app` (como hoy):
  reglas de horas (§6.3); doble reserva concurrente por los tres caminos, incluido «cualquier especialista»;
  códigos únicos; pacientes por documento y `needs_review`; transiciones de estado; worker (envío, reintentos,
  omisiones, recordatorio único, recálculo al cambiar horas); permisos por rol con `recepcion`; bootstrap público
  sin datos personales; puente (clave obligatoria, exención de `Origin` solo con clave, servicio fijo,
  idempotencia, `active: false` → 503); eventos SSE. Se adaptan las pruebas existentes que usan `ventas` y pedidos.
- **Backend Paula**: puente contra un servidor MÍO simulado (éxito, 409, 400, caída y tiempo límite → 503,
  idempotencia en reintento); migración de recorte; las pruebas de módulos eliminados se retiran.
- **Frontends**: `npm run build` en ambos, modo demo intacto, y en navegador real:
  1. Reservar en el sitio de Paula → aparece en el panel de MÍO en segundos, con «Sitio Dra. Paula» y alerta.
  2. Reservar la misma hora desde el sitio de MÍO → «Ese horario acaba de ocuparse».
  3. Confirmar, reprogramar y cancelar desde el panel → avisos en el historial (modo simulado).
  4. Detener `mio-api` → el sitio de Paula ofrece WhatsApp sin errores técnicos.
- Búsqueda de «Vejarano» en los dos repositorios de Paula (sin contar historial de git): sin resultados.

---

## 11. Fases (en orden)

1. **Backend MÍO al día con su frontend** (§6.1). Al terminar, el sitio de MÍO funciona con backend real con el
   contenido nuevo.
2. **Motor de citas en el backend de MÍO** (§6.2–6.7, §6.9–6.10) con sus pruebas.
3. **Panel y sitio de MÍO conectados** (§7): reservas reales, Pacientes, campana, en vivo, festivos y bloqueos.
4. **Puente** (§6.8 y §8.1 nuevo) y **reserva del sitio de Paula** (§8.2 reserva).
5. **Recorte de Paula** (§8.1 se va, §8.2 panel y landing), Vejarano → MÍO, privacidad.
6. **Despliegue en el VPS** (§9): configuraciones y documentación de ambos.

Cada fase deja todo funcionando y se puede revisar por separado.

---

## 12. Decisiones tomadas por el constructor (revisar)

Acordadas con MÍO el 2026-11-27: pacientes por documento sin ser estrictos (§6.5); bloqueo por especialista y
día (§6.4); avisos al equipo por correo a `administracion@consultoriomio.com`, con WhatsApp implementado pero
inactivo (§6.6); dos bases de datos, una por aplicación (§9); solo el celular es obligatorio en los dos sitios
(§7, §8.2).

1. La agenda sigue como un JSON en `settings` con la forma que ya usa el panel, no como tablas.
2. Reglas de horas tomadas del frontend de MÍO (multi‑especialista), no del motor de Paula; infraestructura
   tomada de Paula.
3. El sitio de MÍO recibe ocupaciones anónimas y calcula en el navegador; el sitio de Paula recibe horas ya
   calculadas por MÍO. El servidor siempre revalida.
4. Avisos por correo y WhatsApp; el texto se arma al enviar; todo con marca MÍO.
5. La campana tiene estado leído compartido por el equipo (como en Paula).
6. Bootstrap con 90 días de historial; lo anterior se pide por rango; pacientes fuera del bootstrap.
7. Puente con clave + cierre en Nginx + idempotencia; servicio y especialista fijados en el panel de MÍO.
8. En el panel de Paula solo queda el rol `admin`; las `asistente` se desactivan.
9. Los scripts de `npm` no manejan Docker.

## 13. Lo que queda a criterio de quien construya

Nombres exactos de tablas, columnas y archivos; reparto de migraciones; límites de tasa y tiempos de caché;
diseño visual de Pacientes, campana y tarjetas nuevas siguiendo las convenciones de `Frontend-Mio/CLAUDE.md`;
cómo el panel trae solo lo que cambió tras un evento; detalles del correo HTML.

## 14. Pendiente de MÍO (contenido y cuentas, no bloquea construir)

- Dirección, ciudad y enlace de mapa de la sede (hoy `[Dirección de la sede]`), para los dos sitios.
- Texto de la política de datos que nombra a MÍO como responsable, para el sitio de la Dra. Paula.
- Número de WhatsApp Business, token de Meta y plantillas aprobadas (nombres por tipo de aviso).
- Cuenta SMTP y remitente de los correos.
- Dominios de ambos sitios para Nginx y HTTPS.
