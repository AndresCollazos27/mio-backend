-- Reservas: pacientes, citas, cola e historial de avisos y campana del panel.
ALTER TABLE settings DROP CONSTRAINT IF EXISTS settings_key_check;
ALTER TABLE settings ADD CONSTRAINT settings_key_check CHECK (key IN ('content','contact','seo','store','security','agenda','notifications','integrations'));

-- Una persona por documento. Los contactos anteriores quedan en previous_contacts.
CREATE TABLE patients (
  id text PRIMARY KEY,
  first_name text NOT NULL,
  last_name text NOT NULL DEFAULT '',
  doc_type text NOT NULL CHECK (doc_type IN ('CC','TI','CE','PA')),
  doc text NOT NULL,
  phone text NOT NULL DEFAULT '',
  email text NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  previous_contacts jsonb NOT NULL DEFAULT '[]',
  consent_at timestamptz,
  consent_origin text CHECK (consent_origin IN ('web','sitio-paula','panel')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (doc_type, doc)
);
CREATE INDEX patients_phone_idx ON patients (phone);

-- specialist_id nulo = agenda de la sede («por asignar»). El contacto escrito en la reserva recibe los avisos.
CREATE TABLE appointments (
  id text PRIMARY KEY,
  code text NOT NULL UNIQUE,
  patient_id text NOT NULL REFERENCES patients(id) ON DELETE RESTRICT,
  service_id text NOT NULL REFERENCES services(id) ON DELETE RESTRICT,
  specialist_id text REFERENCES specialists(id) ON DELETE RESTRICT,
  date date NOT NULL,
  start time NOT NULL,
  minutes integer NOT NULL CHECK (minutes BETWEEN 5 AND 480),
  status text NOT NULL CHECK (status IN ('pendiente','confirmada','reprogramada','atendida','no-asistio','cancelada')),
  channel text NOT NULL CHECK (channel IN ('whatsapp','email')),
  source text NOT NULL CHECK (source IN ('web','admin','telefono','whatsapp','sitio-paula')),
  first_time boolean NOT NULL DEFAULT false,
  reason text NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  cancel_reason text NOT NULL DEFAULT '',
  contact_first_name text NOT NULL DEFAULT '',
  contact_last_name text NOT NULL DEFAULT '',
  contact_phone text NOT NULL DEFAULT '',
  contact_email text NOT NULL DEFAULT '',
  needs_review boolean NOT NULL DEFAULT false,
  history jsonb NOT NULL DEFAULT '[]',
  integration_ref text UNIQUE,
  created_by text REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX appointments_date_idx ON appointments (date);
CREATE INDEX appointments_specialist_date_idx ON appointments (specialist_id, date);
CREATE INDEX appointments_status_date_idx ON appointments (status, date);
CREATE INDEX appointments_patient_idx ON appointments (patient_id);

-- Cola e historial de avisos de citas (los correos de acceso siguen en message_outbox).
CREATE TABLE notices (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  appointment_id text NOT NULL REFERENCES appointments(id) ON DELETE CASCADE,
  audience text NOT NULL CHECK (audience IN ('paciente','equipo')),
  kind text NOT NULL CHECK (kind IN ('reserva','confirmada','recordatorio','reprogramada','cancelada','nueva','cambio')),
  channel text CHECK (channel IN ('email','whatsapp')),
  recipient text NOT NULL DEFAULT '',
  body text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'pendiente' CHECK (status IN ('pendiente','enviando','enviado','simulado','fallido','omitido')),
  send_after timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  provider_ref text,
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notices_due_idx ON notices (send_after) WHERE status = 'pendiente';
CREATE INDEX notices_appointment_idx ON notices (appointment_id);
CREATE UNIQUE INDEX notices_one_reminder ON notices (appointment_id) WHERE kind = 'recordatorio' AND status = 'pendiente';

-- Campana del panel. «read» es compartido por todo el equipo.
CREATE TABLE staff_alerts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  type text NOT NULL CHECK (type IN ('nueva','reprogramada','cancelada','recordatorio','sistema')),
  title text NOT NULL,
  body text NOT NULL DEFAULT '',
  appointment_id text REFERENCES appointments(id) ON DELETE SET NULL,
  read boolean NOT NULL DEFAULT false,
  dedupe_key text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX staff_alerts_created_idx ON staff_alerts (created_at DESC);
