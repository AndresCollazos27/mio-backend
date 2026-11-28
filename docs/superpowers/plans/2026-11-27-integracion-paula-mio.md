# Integración Dra. Paula Londoño → MÍO · Plan de implementación

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

## Contexto

La práctica de la Dra. Paula Londoño pasó a ser parte de MÍO. Las citas de todos los especialistas se manejan en el
panel de MÍO, y una reserva hecha en el sitio de la doctora tiene que aparecer allí sola. Hoy el backend de MÍO no
tiene citas (el panel funciona solo en modo demo) y el sitio de Paula tiene su propio motor y su propio panel.
La fase 1 del diseño (backend de MÍO al día con su frontend, `init.sql` base) ya está hecha y subida
(`a1e5367`). Este plan cubre las fases 2 a 6.

**Objetivo:** el backend de MÍO es el único motor de citas; el panel de MÍO las gestiona todas; el sitio de Paula
solo agenda la consulta general a través de MÍO y conserva su landing configurable.

**Arquitectura:** se portan a `Backend-Mio` los módulos probados de Paula (bloqueo, pacientes, cola de avisos,
proveedores, eventos) con las reglas de horas del frontend de MÍO (varios especialistas). El backend de Paula
queda como puente servidor‑a‑servidor hacia MÍO por `127.0.0.1` con clave secreta. Los frontends hablan solo con
su propio backend.

**Tecnología:** Node ≥ 22.9, Fastify 5, PostgreSQL 18, `pg`, Zod 4, nodemailer, `node:test`; React 19 + Vite 6.

**Diseño:** `Backend-Mio/docs/superpowers/specs/2026-11-27-integracion-paula-mio-design.md` (aprobado). Se leen juntos.

## Restricciones globales

- Sin dependencias nuevas (fetch, crypto, http y EventSource son nativos).
- Zona horaria `America/Bogota` forzada en los procesos (ya lo hacen `src/server.js` de ambos backends).
- Textos en español de Colombia; en textos la marca es **MÍO**; `MIO-…`, `mio-api`, `mio-demo-db` no cambian.
- `Frontend-Mio/src/services/api.js` es la única puerta de datos; el modo demo de ambos frontends sigue funcionando.
  Si cambia la forma de los datos de ejemplo, se sube `VERSION` en `Frontend-Mio/src/services/db.js`.
- Cada esquema nuevo de BD va como migración numerada **y** en `init.sql`; contenido inicial en
  `data/initial.json` → `npm run db:init:generate`.
- Cada ruta nueva se documenta en `Backend-Mio/scripts/api-docs.js` y se regenera `docs/openapi.json` (`npm run docs`).
- Los scripts de `npm` no manejan Docker; `npm run dev` queda básico.
- Commits a nombre del usuario, **sin** líneas `Co-Authored-By` ni firma de Claude. Push a `main` al cerrar cada
  fase, solo con OK del usuario (los frontends son compartidos con Manuel: antes de push, `git pull --rebase`).
- Solo el celular es obligatorio al reservar; el correo es opcional (ambos sitios).
- Bloqueo de concurrencia por especialista y día; correo del equipo por defecto `administracion@consultoriomio.com`.

## Foco de revisión

1. Navegador con hora desfasada u otra zona: ofrece una hora que el servidor ya considera dentro de la anticipación
   mínima → el servidor responde `409 SLOT_TAKEN` y la página recarga horas; nunca se guarda (prueba en Tarea 5).
2. La agenda apunta a un especialista inactivo o a un servicio sin reserva en línea → no se ofrecen horas, la
   reserva se rechaza y el puente responde `available: false` (pruebas en Tareas 4 y 13).
3. Documento escrito con puntos, espacios o guiones (`1.061.369.741`) → mismo paciente (prueba en Tarea 3).
4. El puente de Paula reintenta tras un tiempo límite cuando MÍO sí guardó → la misma cita, no dos (Tareas 13 y 14).
5. Paciente sin correo y WhatsApp sin configurar → el aviso queda `simulado`/`omitido` con motivo visible en el
   historial, la reserva no falla (prueba en Tarea 6).

## Ejecución

Elegida por el usuario: **en esta sesión** (superpowers:executing-plans), tarea por tarea y en orden, con una
revisión independiente de todo el trabajo al final. Se pide OK antes de cada push.

## Antes de empezar

- Copiar este plan a `Backend-Mio/docs/superpowers/plans/2026-11-27-integracion-paula-mio.md` y hacer commit
  `docs: plan de implementación de la integración` (sin atribución).
- Fase 4 necesita `PAULA_SITE_KEY` en `Backend-Mio/.env` y el mismo valor como `MIO_SITE_KEY` en
  `BackEnd-PaulaLondono/.env` (valor aleatorio local, generado con `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`).

## Cómo correr pruebas

- MÍO (una prueba): `cd Backend-Mio; node --env-file-if-exists=.env --test --test-concurrency=1 test/<archivo>.test.js`
- MÍO (todas): `npm test` · Paula: `cd BackEnd-PaulaLondono; node --env-file-if-exists=.env --test test/integration/<archivo>.test.js`
- Requiere la base local de MÍO (5434) y la de Paula (5433) arriba (Docker lo maneja el usuario).
- Frontends: `npm run build` + escenario en el navegador integrado (sin runner de pruebas; no se agrega uno).
- `test/helpers.js` de MÍO: `createTestContext(label)` → `{ app, pool, ownerPool, config, request, cookies, close,
  bootstrap }` con cookies `admin`, `recepcion`, `contenido`, `consulta`.

---

## Fase 2 · Motor de citas en `Backend-Mio`

### Task 1: Esquema de reservas y ajustes iniciales

**Archivos:**
- Crear: `docker-mio/migrations/003_reservas.sql`, `test/reservas-schema.test.js`
- Modificar: `docker-mio/init.sql` (sección schema + `INSERT INTO schema_migrations`), `src/lib/schemas.js`,
  `data/initial.json`, `scripts/build-init-seed.js`, `scripts/seed.js`

**Interfaces:**
- Produce tablas (columnas en §6.2 del diseño): `patients` (+ `previous_contacts jsonb DEFAULT '[]'`),
  `appointments` (FK RESTRICT a services, specialists, patients; `specialist_id` nulo = sede), `notices`,
  `staff_alerts`; `settings.key` admite `agenda`, `notifications`, `integrations`.
- Produce `settingSchemas.agenda`, `settingSchemas.notifications`, `settingSchemas.integrations`:
  - agenda: `{ settings: { minAdvanceHours 0–72, maxDaysAhead 7–180, fewSlots 1–10, closeOnHolidays bool },
    services: record(id → { minutes 5–480, buffer 0–120, cap 1–99, online bool }), schedules: record(id|'sede' →
    7 × { open, blocks: [{ from, to }] }), closures: [{ id, date, who: id|'todos', reason, from?, to? }] }`
  - notifications: `{ reminderHours: 24|48|72, channels: { whatsapp, email }, team: { email, whatsapp, onNew,
    onChange, onCancel, dailySummary }, templates/subjects: { reserva, confirmada, recordatorio, reprogramada,
    cancelada }, whatsapp: { …esos cinco, equipoNueva, equipoCambio, equipoCancelada } }` (sin `sms`)
  - integrations: `{ paula: { active, serviceId, specialistId } }`
- `data/initial.json`: `agenda` tomada de `Frontend-Mio/src/data/seed.js` (+ `closeOnHolidays: true`);
  `notifications` con `team.email = 'administracion@consultoriomio.com'`, subjects por tipo y nombres de WhatsApp
  vacíos; `integrations.paula = { active: true, serviceId: 'SV-1013', specialistId: 'SP-1' }`.

- [ ] **Paso 1: Prueba que falla** — `init.sql crea las tablas de reservas y siembra agenda, avisos e integración`:
  base nueva solo con `init.sql`; `settings.agenda.services['SV-1013'].online === true`;
  `notifications.team.email === 'administracion@consultoriomio.com'`; `integrations.paula.serviceId === 'SV-1013'`;
  las cuatro tablas existen; `migrate()` dos veces no falla. Segunda prueba: una base con el `init.sql` de `HEAD`
  + `migrate()` termina con las mismas tablas.
- [ ] **Paso 2:** correr → falla (tablas inexistentes).
- [ ] **Paso 3:** migración, `init.sql`, esquemas, `initial.json`, semillas; `npm run db:init:generate`.
- [ ] **Paso 4:** correr el archivo y `npm test` → todo pasa.
- [ ] **Paso 5:** commit `feat(reservas): tablas de citas, pacientes y avisos; agenda inicial`.

### Task 2: Reglas de horas en el servidor

**Archivos:**
- Crear: `src/lib/dates.js` (copia de `Frontend-Mio/src/utils/dates.js`), `src/lib/holidays.js` (port de
  `BackEnd-PaulaLondono/src/lib/holidays.js`), `src/lib/availability.js` (port fiel de
  `Frontend-Mio/src/utils/availability.js`), `test/availability.test.js`

**Interfaces (mismos nombres que el frontend):** `SEDE`, `ACTIVE`, `isActive(a)` (también `a.busy === true`),
`serviceConfig(agenda, serviceId)`, `providersFor(serviceId, specialists)`, `isBookable(agenda, service)`,
`scheduleFor(agenda, who)`, `closureFor(agenda, who, date)` (cierre de día completo **o** festivo si
`closeOnHolidays !== false`, con `reason: 'Festivo'`), `slotsFor({ agenda, appointments, serviceId, who, date,
excludeId, publicView })` → `[{ time, free, reason }]` con `reason` nuevo `'bloqueado'` para cierres por horas,
`slotsAny(...)`, `dayState(...)`, `pickProvider(appointments, candidates, date)`, `firstFreeDay(args, from, limit)`,
`colombianHolidays(year)`. Encabezado en ambos archivos: «si cambias una regla aquí, cámbiala también allá».

- [ ] **Paso 1: Pruebas que fallan** (agenda fija, fechas a más de 10 días para no depender de la hora):
  `duración más pausa definen los inicios` (30+5 en 08:00–12:00 → `08:00, 08:35, …, 11:30`);
  `una cita activa ocupa su tramo y la cancelada lo libera`; `el cupo del día marca 'cupo'`;
  `cierre de día completo y cierre por horas` (10:00–11:00 → esos inicios `bloqueado`);
  `los festivos cierran la agenda y se puede desactivar` (`2026-12-08`); `cualquier especialista: libre si alguno
  lo está y pickProvider elige al de menos citas`; `las ocupaciones anónimas cuentan como activas`;
  `vista pública respeta maxDaysAhead y anticipación mínima` (hoy); `colombianHolidays(2027)` = lista de Paula.
- [ ] **Paso 2:** correr → falla (módulo no existe).
- [ ] **Paso 3:** implementar.
- [ ] **Paso 4:** correr → pasa.
- [ ] **Paso 5:** commit `feat(reservas): reglas de horas libres en el servidor`.

### Task 3: Pacientes

**Archivos:** Crear `src/lib/text.js`, `src/modules/patients.js`, `test/patients.test.js`; modificar `src/app.js`.

**Interfaces:**
- `stripAccents(s)`, `namesLookAlike(a, b)` → true si comparten al menos una palabra (sin tildes ni mayúsculas,
  ignorando `de, del, la, las, los, y`).
- `normalizeDoc(doc)` → sin puntos, espacios ni guiones, en mayúsculas.
- `patientView(row)` → `{ id, firstName, lastName, docType, doc, phone, email, notes, createdAt, updatedAt }`.
- `resolvePatient(db, input, { trusted, consentOrigin })` → `{ patient, needsReview }`: busca por documento con
  `FOR UPDATE`; no existe → crea (con `consent_at` si hay `consentOrigin`); `trusted` (panel) → actualiza todo;
  público con nombres parecidos → toma celular y correo nuevos y guarda los anteriores en `previous_contacts`;
  público con nombres distintos → no toca y `needsReview: true`.
- Rutas: `GET /api/patients?q=&limit=&offset=` → `{ items, total }` (nombre, documento o celular),
  `GET /api/patients/:id` → `{ patient, appointments }`, `PUT /api/patients/:id`. Leen `admin, recepcion, consulta`;
  escriben `admin, recepcion`.

- [ ] **Paso 1: Pruebas que fallan:** `la primera reserva crea al paciente con su autorización`;
  `mismo documento con un solo nombre o en otro orden no pide revisión y toma el celular nuevo` (anterior en
  `previous_contacts`); `nombres que no se parecen piden revisión y no tocan al paciente`;
  `el documento se normaliza` (`1.061.369.741` = `1061369741`); `el panel actualiza al paciente`;
  `buscar por nombre, documento o celular, paginado`; `contenido recibe 403 y consulta solo lee`.
- [ ] **Paso 2–4:** correr (falla) → implementar → correr (pasa).
- [ ] **Paso 5:** commit `feat(reservas): pacientes por documento sin ser estrictos`.

### Task 4: Citas desde el panel

**Archivos:** Crear `src/modules/appointments.js`, `src/modules/appointments.routes.js`,
`test/appointments.test.js`; modificar `src/app.js`, `test/helpers.js` (`futureDate(weekday)`: próxima fecha ≥ 10
días con ese día de la semana que no sea festivo).

**Interfaces:**
- `lockAgenda(db, keys: { who, date }[])` → `pg_advisory_xact_lock(hashtext('agenda:'||who||':'||date))` en orden.
- `appointmentView(row)` → forma de cita del frontend de MÍO (§6.4 del diseño), `specialistId: null` para sede.
- `createAppointment(db, input, { source, actor, notify = true, status = 'pendiente', publicRules = false,
  integrationRef = null })`; `updateAppointment(db, id, patch, { actor, notify })`;
  `setAppointmentStatus(db, id, status, { actor, notify, reason, comment })`;
  `rescheduleAppointment(db, id, { date, start, specialistId, reason, notify }, { actor })`;
  `listAppointments(db, { from, to })`; `getAppointment(db, id)`; `busyEntries(db, from, to)`.
- Rutas (escriben `admin, recepcion`; leen además `consulta`): `POST /api/appointments`,
  `PATCH /api/appointments/:id`, `POST /api/appointments/:id/status`, `POST /api/appointments/:id/reschedule`,
  `GET /api/appointments?from=&to=`, `GET /api/appointments/:id`.
- Errores: `409 SLOT_TAKEN` («Ese horario acaba de ocuparse. Elige otro, por favor.»), cita cancelada → 409.
- Código `MIO-AAMMDD-HHMM`, con `-2`, `-3`… si ya existe; historial con los textos de `STATUS_TEXT` del front.

- [ ] **Paso 1: Pruebas que fallan:** `crear desde el panel devuelve la forma del frontend`;
  `dos reservas simultáneas del mismo especialista y hora: una gana, la otra 409 SLOT_TAKEN`;
  `especialistas distintos a la misma hora no se esperan` (ambas 201 en paralelo); `cualquier especialista asigna
  al de menos citas`; `el código lleva sufijo si coincide`; `mover una cita revalida el horario`;
  `una cita cancelada no cambia más`; `reprogramar libera el horario viejo`; `especialista inactivo no recibe
  reservas`; `borrar un servicio con citas devuelve 409 RELATED_RECORD`; `permisos por rol`.
- [ ] **Paso 2–4:** correr → implementar → pasa; agregar rutas a `api-docs.js` y `npm run docs`.
- [ ] **Paso 5:** commit `feat(reservas): citas desde el panel sin doble reserva`.

### Task 5: Reserva pública, agenda y bootstrap

**Archivos:** Crear `src/modules/agenda.js`, `test/public-booking.test.js`; modificar
`src/modules/appointments.routes.js`, `src/modules/bootstrap.js`, `src/app.js`.

**Interfaces:**
- `POST /api/public/appointments` (límite 10/h por IP): `{ serviceId, specialistId ('any'|id), date, start,
  patient { firstName, lastName, docType, doc, phone (10 dígitos), email? , firstTime }, reason, channel,
  consent: true }` → `201` vista sin `history`, `notes` ni `needsReview`; `source: 'web'`.
- `PUT /api/agenda` (solo `admin`): valida que `schedules` sean especialistas existentes o `sede`, y `services`
  servicios existentes; devuelve la agenda guardada.
- Bootstrap público: `agenda` (cierres sin motivo salvo los de `todos`), `notificationSettings: { channels }`,
  `appointments` = `busyEntries` desde hoy hasta `maxDaysAhead` (`{ id, date, start, minutes, serviceId,
  specialistId, busy: true }`). Personal (`admin, recepcion, consulta`): agenda completa, citas desde hoy − 90 días
  y futuras, `notificationSettings` completos. `contenido` no recibe citas.

- [ ] **Paso 1: Pruebas que fallan:** `la reserva en línea queda pendiente con origen web y autorización`;
  `rechaza servicio sin reserva en línea, fuera de ventana o sin autorización`; `solo el celular es obligatorio`;
  `una hora dentro de la anticipación mínima se rechaza aunque el navegador la haya ofrecido`;
  `el bootstrap público no trae datos de pacientes` (sin `patient`, `code`, `reason`, nombres);
  `el personal recibe 90 días de historial y contenido no recibe citas`; `guardar agenda valida especialistas y
  servicios`.
- [ ] **Paso 2–4:** correr → implementar → pasa; docs.
- [ ] **Paso 5:** commit `feat(reservas): reserva pública y agenda en el bootstrap`.

### Task 6: Cola de avisos, recordatorios y campana

**Archivos:** Crear `src/modules/notices.js`, `src/modules/alerts.js`, `test/notices.test.js`; modificar
`src/modules/appointments.js` (cada operación llama a los avisos), `src/modules/bootstrap.js`, `src/app.js`.

**Interfaces:**
- `queueAppointmentNotices(db, appointment, event, { notify, previous })`, `event` ∈ `creada | confirmada |
  reprogramada | cancelada | editada`. Paciente: creada pendiente → `reserva`; creada confirmada o confirmar →
  `confirmada`; reprogramar o mover → `reprogramada`; cancelar → `cancelada` (siempre si `notify`; las reservas en
  línea y del sitio de Paula siempre notifican). Equipo según `team.onNew/onChange/onCancel` → `nueva | cambio |
  cancelada`, por correo a `team.email` y, además, por WhatsApp si hay `team.whatsapp` y plantilla configurada
  (`whatsapp.equipoNueva|equipoCambio|equipoCancelada`); hoy queda inactivo porque no hay cuenta de WhatsApp.
- `syncReminder(db, appointment, reminderHours, now = Date.now())` (port de `outbox.js` de Paula): un solo
  recordatorio pendiente; ninguno si ya pasó la hora de recordar o la cita no sigue en pie.
- `pickChannel(appointment, settings)` → `{ channel, recipient }` o `{ skip: motivo }` (reglas de §6.6).
- `renderTemplate(text, values)` y `noticeValues(appointment, { service, specialist, contact })` →
  `{ paciente, servicio, especialista, fecha, hora, codigo, sede }` (sin punto doble tras «a. m.»).
- `noticeLog(db, limit = 400)` → entradas del panel `{ id, at, to, channel, type, appointmentId, recipient, text,
  status }`, `status` ∈ `programado | pendiente | enviado | simulado | fallido | omitido`.
- `addAlert(db, { type, title, body, appointmentId, dedupeKey })`, `listAlerts(db, 200)`, rutas
  `POST /api/alerts/:id/read`, `POST /api/alerts/read-all` (`admin, recepcion, consulta`).
- `PUT /api/notification-settings` (`admin`): guarda y recalcula recordatorios pendientes.
- Bootstrap del personal: `notifications` = `noticeLog`, `alerts: { items, unread }`.
- Campana: nueva cita en línea («Nueva cita agendada en línea» / «Nueva cita desde el sitio de la Dra. Paula»),
  reprogramada, cancelada.

- [ ] **Paso 1: Pruebas que fallan:** `una reserva encola el aviso al paciente y el recordatorio 24 h antes`;
  `una cita a menos horas que el recordatorio no programa recordatorio`; `reprogramar reemplaza el recordatorio y
  cancelar lo quita`; `sin correo pasa a WhatsApp; celular inválido pasa a correo; sin ninguno queda omitido con
  motivo`; `un canal apagado usa el otro`; `alertas al equipo según los interruptores`; `cambiar reminderHours
  recalcula`; `el historial tiene la forma del panel`; `la campana marca leído para todo el equipo`.
- [ ] **Paso 2–4:** correr → implementar → pasa; docs.
- [ ] **Paso 5:** commit `feat(reservas): avisos, recordatorios y campana del panel`.

### Task 7: Envío por correo y WhatsApp

**Archivos:** Crear `src/modules/messaging.js` (port de `providers.js` de Paula), `src/modules/email-layout.js`
(port de `email-layout.js` + `brand.js` de Paula con logo, paleta y dirección de MÍO), `src/modules/notices-worker.js`
(port de `worker.js`), `test/notices-worker.test.js`; modificar `src/config/env.js` (`WHATSAPP_TOKEN`,
`WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_API_VERSION` = `v23.0`, `WHATSAPP_LANG` = `es`), `src/app.js`
(`buildApp({ config, pool, messaging })`), `test/helpers.js` (`createTestContext(label, { env, messaging })`),
`.env.example`.

**Interfaces:**
- `createMessaging(config, log, { fetchImpl })` → `{ email: { kind, send({ to, subject, text, html }) },
  whatsapp: { kind, send({ to, template, params }) }, status() }`; `kind` = `smtp|meta|simulado`.
- `emailHtml({ title, text, values, appointment, contact })`.
- `processDue(ctx, { limit = 20 })`, `createNoticeWorker(app)` → `{ start, stop, poke }`; reintentos 1/5/15/60 min,
  fallido al 5.º intento con alerta en la campana; atascados en `enviando` > 10 min vuelven a la cola; resumen
  diario desde las 7:00 una vez (campana + correo si `team.dailySummary`). Usa `MAIL_WORKER_ENABLED`.
- `POST /api/notification-settings/test` (`admin`): `{ kind, channel, to }` envía una prueba.
- Bootstrap de `admin`: `providers: messaging.status()`.

- [ ] **Paso 1: Pruebas que fallan** (port de `BackEnd-PaulaLondono/test/integration/worker.test.js`):
  `envía el aviso de reserva en modo simulado`; `WhatsApp manda la plantilla con las variables en orden`;
  `reintenta con espera y marca fallido al quinto intento con alerta`; `no envía avisos de citas canceladas o
  pasadas`; `recupera envíos atascados`; `el resumen diario sale una sola vez por día`; `el correo HTML lleva la
  marca MÍO y la dirección de la sede`.
- [ ] **Paso 2–4:** correr → implementar → pasa; docs.
- [ ] **Paso 5:** commit `feat(reservas): envío de avisos por correo y WhatsApp`.

### Task 8: Panel en vivo

**Archivos:** Crear `src/modules/events.js` (port de `bus.js` + `events.routes.js` de Paula), `test/events.test.js`;
modificar `src/app.js` (`EVENTS_ENABLED`, por defecto `true`, `false` en pruebas salvo este archivo),
`src/modules/auth.js` (las lecturas de `/api/admin/events` no prolongan la sesión), módulos de citas, avisos y
campana (publican tras cada cambio).

**Interfaces:** `publish(db, resources: string[], extra?: { appointmentId })`; `createEventBus({ connectionString,
log })`; `GET /api/admin/events` (SSE, `admin, recepcion, consulta`, sin límite de tasa, ping cada 25 s que revisa
la sesión). El worker se despierta (`poke`) cuando el evento incluye `notices`.

- [ ] **Paso 1: Pruebas que fallan:** `el panel recibe el cambio con el id de la cita`; `sin sesión no hay stream`.
- [ ] **Paso 2–4:** correr → implementar → pasa; `npm test` completo; docs.
- [ ] **Paso 5:** commit `feat(reservas): actualización en vivo del panel`. **Cierre de fase:** push con OK.

---

## Fase 3 · Panel y sitio de MÍO (`Frontend-Mio`)

### Task 9: Datos y reservas reales en el frontend

**Archivos:** Crear `src/utils/holidays.js`; modificar `src/utils/availability.js` (espejo de la Tarea 2),
`src/utils/booking.js` (`SOURCES['sitio-paula'] = 'Sitio Dra. Paula'`, `CHANNELS` sin `sms`), `src/services/api.js`,
`src/services/db.js` (`VERSION = 7`; `emptyState` con `alerts`, `integrations`, `providers`), `src/data/seed.js`
(forma nueva de `notificationSettings`, `closeOnHolidays`, `integrations`, alertas de ejemplo),
`src/pages/public/booking/Booking.jsx` (correo opcional; sin correo no se ofrece el canal correo),
`src/App.jsx` (respaldo de refresco cada 300 s).

**Interfaces producidas en `api.js` (modo real + demo):** `createAppointment` → `POST /public/appointments` si
`source === 'web'` (con `consent: true`), si no `POST /appointments`; `updateAppointment` → `PATCH`;
`setAppointmentStatus` → `POST …/status`; `rescheduleAppointment` → `POST …/reschedule`;
`listPatients({ q, limit, offset })`, `getPatient(id)`, `savePatient(id, data)`, `loadAppointments({ from, to })`,
`markAlertRead(id)`, `markAllAlertsRead()`, `saveIntegrations(patch)`, `sendTestNotice({ kind, channel, to })`.

- [ ] **Paso 1:** implementar; `npm run build` sin errores.
- [ ] **Paso 2 (verificación, modo demo):** reservar en `/agendar` sin correo → llega a `/agendar/listo/…`.
- [ ] **Paso 3 (verificación, modo real con la API local):** la misma reserva aparece en Citas del panel; una
  segunda reserva a la misma hora muestra «Ese horario acaba de ocuparse».
- [ ] **Paso 4:** commit `feat(reservas): reservas reales desde el sitio y el panel de MÍO`.

### Task 10: Pacientes en el panel

**Archivos:** Crear `src/pages/admin/Patients.jsx`; modificar `src/App.jsx` (`admin/pacientes`),
`src/components/layout/AdminLayout.jsx` (grupo Reservas), `src/context/AuthContext.jsx` (`PERMISSIONS.pacientes`:
admin y recepción editan, consulta ve, contenido no; `SECTION_LABELS.pacientes = 'Pacientes'`),
`src/components/ui/Icon.jsx` (ícono `pacientes`), `src/pages/admin/booking/AppointmentUI.jsx` (enlace a la ficha y
distintivo «Revisar datos» que se resuelve guardando al paciente). Demo: la lista se arma con las citas de ejemplo.

- [ ] **Paso 1:** implementar; `npm run build`.
- [ ] **Paso 2 (verificación):** buscar por documento y por celular; abrir una ficha con su historial; editar el
  celular; una cita con «Revisar datos» deja de marcarse tras guardar. Con rol consulta no hay botón guardar.
- [ ] **Paso 3:** commit `feat(panel): pacientes`.

### Task 11: Campana y panel en vivo

**Archivos:** Crear `src/components/layout/AlertsBell.jsx`, `src/hooks/useLiveUpdates.js`; modificar
`AdminLayout.jsx`, `src/hooks/useStore.js` (`useAlerts`), `src/services/api.js` (`applyChange(event)`: con
`appointmentId` trae `GET /appointments/:id` y hace `upsert`; si no, `bootstrap()`).

- [ ] **Paso 1:** implementar; `npm run build`.
- [ ] **Paso 2 (verificación):** con el panel abierto, una reserva desde otra pestaña aparece en Citas y suma en
  la campana en menos de 2 s sin recargar; «Marcar todo como leído» deja el contador en 0.
- [ ] **Paso 3:** commit `feat(panel): campana y actualización en vivo`.

### Task 12: Agenda, notificaciones y origen de las citas

**Archivos:** modificar `src/pages/admin/AgendaSettings.jsx` (cierres con desde–hasta opcional; interruptor
«Cerrar en festivos» con los próximos festivos; tarjeta «Sitio de la Dra. Paula»: recibir reservas, especialista,
servicio), `src/pages/admin/Notifications.jsx` (estados `pendiente/simulado/fallido/omitido`, asunto y plantilla de
WhatsApp por tipo, envío de prueba, modo de cada canal, sin SMS), `Appointments.jsx`, `Calendar.jsx`,
`Dashboard.jsx`, `Reports.jsx` (origen `sitio-paula` con distintivo y contado como reserva en línea; Citas y
Reportes llaman `loadAppointments` cuando el periodo elegido empieza antes de los 90 días del bootstrap).

- [ ] **Paso 1:** implementar; `npm run build`.
- [ ] **Paso 2 (verificación):** un cierre 10:00–11:00 quita esas horas en `/agendar`; apagar festivos abre el
  8 de diciembre; guardar la tarjeta de Paula persiste tras recargar; el historial muestra un aviso `simulado`.
- [ ] **Paso 3:** commit `feat(panel): bloqueos por horas, festivos, avisos y sitio de la Dra. Paula`.
  **Cierre de fase:** push con OK (antes `git pull --rebase`).

---

## Fase 4 · Puente y reserva del sitio de Paula

### Task 13: Rutas de integración en MÍO

**Archivos:** Crear `src/modules/integrations.js`, `test/integrations.test.js`; modificar `src/app.js` (la
verificación de `Origin` omite rutas que empiezan con `/api/integrations/`), `src/config/env.js` (`PAULA_SITE_KEY`,
mínimo 32 caracteres), `.env.example`.

**Interfaces:**
- `GET /api/integrations/paula/availability?from=AAAA-MM-DD&days=N` → `{ available, service { name, minutes },
  specialist { title, name }, sede { name, address, city, mapUrl }, days: [{ date, state, times }] }`.
- `POST /api/integrations/paula/bookings` (cabecera `Idempotency-Key` UUID) → `201 { appointment { code, date,
  start, minutes, status }, service, specialist, sede }`; `409 SLOT_TAKEN`; `400`; `503 INTEGRATION_OFF`.
- `PUT /api/integrations` (`admin`). Autenticación `Authorization: Bearer <PAULA_SITE_KEY>` con
  `timingSafeEqual`; sin variable → 404. Límites por clave: 60 reservas/h, 600 consultas/min; fuera del límite
  global por IP. Servicio y especialista salen de `integrations.paula`; lo enviado se ignora.

- [ ] **Paso 1: Pruebas que fallan:** `sin clave o con clave errada 401; sin PAULA_SITE_KEY 404`;
  `con clave válida no exige Origin`; `la disponibilidad solo trae horas libres, sin datos de citas`;
  `la reserva usa el servicio y especialista configurados, origen sitio-paula y alerta en la campana`;
  `la misma Idempotency-Key devuelve la misma cita`; `integración apagada → 503; servicio sin reserva en línea →
  available: false`; `409 SLOT_TAKEN pasa tal cual`.
- [ ] **Paso 2–4:** correr → implementar → pasa; docs.
- [ ] **Paso 5:** commit `feat(integracion): rutas para el sitio de la Dra. Paula`.

### Task 14: Puente en el backend de Paula

**Archivos:** Crear `src/modules/mio/mio.client.js`, `src/modules/mio/mio.routes.js`,
`test/integration/mio.test.js` (servidor MÍO falso con `node:http`); modificar `src/config/env.js`
(`MIO_API_URL`, `MIO_SITE_KEY`), `src/routes.js` (`publicRoutes` → `mioRoutes`), `.env.example`.

**Interfaces:**
- `createMioClient({ baseUrl, key, timeoutMs = 4000, fetchImpl })` → `{ availability({ from, days }),
  book(body, { idempotencyKey }) }`; lanza `MioUnavailableError` ante caída, tiempo límite o 5xx.
- `GET /api/public/availability` (caché en memoria 20 s por `from`), `POST /api/public/bookings` (Zod igual a la
  Tarea 13, límite 10/h por IP del paciente, reenvía la `Idempotency-Key` del navegador o genera una; un reintento
  por tiempo límite con la misma clave). Errores: `503 AGENDA_UNAVAILABLE`; 409 y 400 pasan tal cual.

- [ ] **Paso 1: Pruebas que fallan:** `reenvía la disponibilidad y la guarda 20 s`; `reserva con la clave y la
  Idempotency-Key`; `409 y 400 de MÍO pasan tal cual`; `MÍO caído o lento → 503 AGENDA_UNAVAILABLE`;
  `tras un tiempo límite reintenta con la misma Idempotency-Key`; `límite por IP del paciente`.
- [ ] **Paso 2–4:** correr → implementar → pasa.
- [ ] **Paso 5:** commit `feat(mio): puente de reservas hacia MÍO`.

### Task 15: Reserva del sitio de Paula

**Archivos:** modificar `src/services/api.js` (`availabilityApi.get({ from, days })` → `GET /public/availability`;
`appointmentsApi.book(body, { idempotencyKey })` → `POST /public/bookings`; demo: días y horas simulados),
`src/context/BookingContext.jsx` (sin `serviceId`; `idempotencyKey` por intento), `src/pages/booking/*`
(se elimina `StepService.jsx`; `STEPS` = fecha, datos, confirmar; `StepDateTime` usa `days`; `StepPatient` con los
campos de MÍO, celular obligatorio y correo opcional; `StepConfirm` y `Confirmation` con código, sede y `.ics`;
409 recarga horas; 503 muestra WhatsApp), `src/App.jsx` (`/agendar` → `/agendar/fecha`),
`src/pages/public/landing/BookingModule.jsx` y `Services.jsx` (solo la consulta general agenda; los demás dicen
«Se programa después de tu consulta» con WhatsApp).

- [ ] **Paso 1:** implementar; `npm run build`.
- [ ] **Paso 2 (verificación, de punta a punta):** API de MÍO, API de Paula y front de Paula arriba; reservar en
  el sitio de Paula → aparece en el panel de MÍO en segundos con «Sitio Dra. Paula» y alerta; detener la API de
  MÍO → el sitio ofrece WhatsApp sin errores técnicos.
- [ ] **Paso 3:** commit `feat(agenda): la reserva se guarda en MÍO`. **Cierre de fase:** push con OK (ambos repos).

---

## Fase 5 · Recorte del sitio de Paula

### Task 16: Backend de Paula solo para landing y puente

**Archivos:**
- Eliminar: módulos `appointments`, `availability`, `schedule`, `patients`, `events`, `public`;
  de `notifications`: `inbox.repo`, `outbox`, `settings.repo`, `templates.repo`, `test-send`, `worker`,
  `notifications.routes` y WhatsApp de `providers.js` (quedan `render.js`, `email-layout.js`, `brand.js` y el correo
  para invitación y recuperación); `scripts/holidays.js`; pruebas de lo eliminado.
- Crear: `docker-oftalmologia/migrations/001_solo_landing.sql`, `src/modules/maintenance.js` (limpieza de sesiones,
  tokens y fotos huérfanas, antes en el worker).
- Modificar: `init.sql`, `src/routes.js`, `src/app.js` (sin bus), `src/server.js`, bootstrap (público: servicios;
  admin: servicios y usuarios), `users.routes.js` (solo rol `admin`), `src/config/env.js` (sin `WHATSAPP_*`;
  `CLINIC_NAME`/`CLINIC_ADDRESS` por defecto `MÍO` / `Calle 19N # 6A-49, Popayán`), `brand.js`, `.env.example`,
  `scripts/seed-demo.js`, `package.json`, `README.md`.

**Migración:** elimina citas, pacientes, avisos, plantillas, ajustes, cola, horarios, bloqueos y festivos; quita
`buffer` y `slots_per_day` de `services` (`duration` se queda: la muestra `ServiceCard`); cierra sesiones y
desactiva a los usuarios `asistente` (el valor queda en el CHECK por compatibilidad; la API ya no lo acepta).

- [ ] **Paso 1: Prueba que falla:** `la migración deja solo login, servicios y usuarios, y desactiva a las
  asistentes`; `el bootstrap público trae servicios y la sede de MÍO`.
- [ ] **Paso 2–4:** correr → implementar → `npm test` completo pasa.
- [ ] **Paso 5:** commit `refactor: el backend queda para la landing y el puente hacia MÍO`.

### Task 17: Frontend de Paula sin panel de citas

**Archivos:** Eliminar `src/pages/admin/{Dashboard,Appointments,Calendar,Schedule,Patients,Notifications,Reports}.jsx`,
`src/pages/admin/appointments/`, `src/pages/admin/notifications/`, `src/hooks/useLiveUpdates.js`; modificar
`src/App.jsx` (`/admin` → Servicios), `AdminLayout.jsx`, `AuthContext.jsx` (admin: `servicios`, `configuracion`),
`Settings.jsx` (usuarios y contraseña), `Services.jsx` (sin pausa ni cupos), `src/services/api.js`,
`src/data/content.js` (sede, dirección y mapa de MÍO), `src/data/legal.js` y `Privacy.jsx` (MÍO responsable del
tratamiento; texto entre corchetes hasta que MÍO lo aporte), `README.md`.

- [ ] **Paso 1:** implementar; `npm run build`.
- [ ] **Paso 2 (verificación):** `/admin` abre Servicios; editar un servicio se ve en la landing; búsqueda de
  «Vejarano» en ambos repos de Paula (fuera de `.git`) sin resultados.
- [ ] **Paso 3:** commit `refactor: el panel queda para servicios y usuarios; todo es MÍO`.
  **Cierre de fase:** push con OK.

---

## Fase 6 · Despliegue en el mismo VPS

### Task 18: Configuración de producción de ambos

**Archivos:** Crear `Backend-Mio/deploy/{ecosystem.config.cjs, nginx.conf.example, nginx-security.conf, backup.sh}`
(base: los de Paula); modificar `Backend-Mio/README.md` (sección despliegue: PM2 `mio-api` en 3001,
`location /api/integrations/ { return 404; }`, `/api/admin/events` con `proxy_buffering off` y lectura larga, solo
el servicio `db` de Docker en producción, copia diaria, variables), `Backend-Mio/.env.example`,
`BackEnd-PaulaLondono/deploy/nginx.conf.example` (sin la ruta de eventos), su `README.md` (`MIO_API_URL =
http://127.0.0.1:3001`, `MIO_SITE_KEY` igual a `PAULA_SITE_KEY`).

- [ ] **Paso 1:** escribir archivos; `node -e "require('./deploy/ecosystem.config.cjs')"` en ambos repos sin error.
- [ ] **Paso 2 (verificación):** revisar contra §9 del diseño: puertos, 404 de integraciones, SSE, copias.
- [ ] **Paso 3:** commit `docs(deploy): MÍO y Paula en el mismo VPS` en cada repo. Push con OK.

### Task 19: Verificación final

- [ ] `npm test` en `Backend-Mio` y en `BackEnd-PaulaLondono`; `npm run build` en ambos frontends.
- [ ] Escenarios del §10 del diseño en el navegador: reserva Paula → panel MÍO; misma hora desde MÍO → rechazo;
  confirmar, reprogramar y cancelar → historial; API de MÍO detenida → WhatsApp en Paula.
- [ ] Informe al usuario con lo que no se pudo probar (envíos reales de WhatsApp y SMTP).

---

## Archivos críticos y piezas que se reutilizan

- Reglas de horas: `Frontend-Mio/src/utils/availability.js`, `src/utils/dates.js` (se copian al backend).
- Infraestructura de Paula: `appointments.service.js` (`assertSlotFree`, `bookPublic`), `patients.repo.js`
  (`findOrCreatePatient`), `notifications/outbox.js` (`syncReminder`, `recomputeReminders`), `worker.js`,
  `providers.js`, `render.js`, `email-layout.js`, `events/bus.js`, `events.routes.js`, `lib/holidays.js`,
  `lib/phone.js` (`toWhatsApp`), `lib/text.js` (`normName`).
- MÍO existente: `src/lib/core.js` (`fail`, `parse`, `id`, `audit`, `settings`, `saveSetting`),
  `src/db/pool.js` (`transaction`), `src/modules/catalog.js` (patrón de rutas y `listCollection`),
  `src/modules/mail.js` (correos de acceso), `test/helpers.js`.
- Forma de los datos del panel: `Frontend-Mio/src/services/api.js` (funciones demo de citas), `src/data/seed.js`.

## Verificación de punta a punta

Ver Tarea 19. Además, al cerrar cada fase: suite completa del backend tocado, `npm run build` del frontend tocado y
el escenario de navegador de esa fase.
