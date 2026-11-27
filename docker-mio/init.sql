-- MIO · PostgreSQL 18. Se ejecuta una vez, al crear el volumen.
-- @section roles
\set ON_ERROR_STOP on
\getenv app_password APP_DB_PASSWORD
CREATE ROLE mio_app LOGIN PASSWORD :'app_password';
ALTER ROLE mio_app SET statement_timeout = '10s';
ALTER ROLE mio_app SET idle_in_transaction_session_timeout = '30s';
ALTER ROLE mio_app SET timezone = 'America/Bogota';
REVOKE ALL ON DATABASE :"DBNAME" FROM PUBLIC;
GRANT CONNECT ON DATABASE :"DBNAME" TO mio_app;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO mio_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO mio_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO mio_app;

-- @section schema
CREATE TABLE schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE settings (
  key text PRIMARY KEY CHECK (key IN ('content','contact','seo','store','security')),
  data jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object'),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE users (
  id text PRIMARY KEY,
  name text NOT NULL,
  email text NOT NULL,
  role text NOT NULL CHECK (role IN ('admin','contenido','ventas','consulta')),
  password_hash text,
  active boolean NOT NULL DEFAULT true,
  owner boolean NOT NULL DEFAULT false,
  failed_logins integer NOT NULL DEFAULT 0,
  locked_until timestamptz,
  last_login_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_key ON users (lower(email));
CREATE UNIQUE INDEX users_owner_key ON users (owner) WHERE owner;
CREATE TABLE sessions (
  token_hash text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_expiry_idx ON sessions(expires_at);
CREATE INDEX sessions_user_idx ON sessions(user_id);
CREATE TABLE password_tokens (
  token_hash text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose text NOT NULL CHECK (purpose IN ('reset','invite')),
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);
CREATE TABLE login_challenges (
  token_hash text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash text NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  expires_at timestamptz NOT NULL
);
CREATE INDEX password_tokens_user_idx ON password_tokens(user_id);
CREATE INDEX login_challenges_user_idx ON login_challenges(user_id);
CREATE TABLE trusted_devices (
  token_hash text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);
CREATE INDEX trusted_devices_user_idx ON trusted_devices(user_id);
CREATE TABLE service_categories (
  id text PRIMARY KEY, name text NOT NULL, active boolean NOT NULL DEFAULT true,
  position integer NOT NULL DEFAULT 1000, data jsonb NOT NULL DEFAULT '{}'
);
CREATE TABLE services (
  id text PRIMARY KEY, category_id text NOT NULL REFERENCES service_categories(id),
  name text NOT NULL, slug text NOT NULL UNIQUE, price integer NOT NULL CHECK (price >= 0),
  active boolean NOT NULL DEFAULT false, position integer NOT NULL DEFAULT 1000, data jsonb NOT NULL DEFAULT '{}'
);
CREATE TABLE specialists (
  id text PRIMARY KEY, name text NOT NULL, active boolean NOT NULL DEFAULT false,
  position integer NOT NULL DEFAULT 1000, data jsonb NOT NULL DEFAULT '{}'
);
CREATE TABLE specialist_services (
  specialist_id text NOT NULL REFERENCES specialists(id) ON DELETE CASCADE,
  service_id text NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  PRIMARY KEY (specialist_id,service_id)
);
CREATE TABLE product_categories (
  id text PRIMARY KEY, name text NOT NULL, active boolean NOT NULL DEFAULT true,
  position integer NOT NULL DEFAULT 1000, data jsonb NOT NULL DEFAULT '{}'
);
CREATE TABLE products (
  id text PRIMARY KEY, category_id text NOT NULL REFERENCES product_categories(id),
  name text NOT NULL, slug text NOT NULL UNIQUE, price integer NOT NULL CHECK (price >= 0),
  stock integer NOT NULL DEFAULT 0 CHECK (stock >= 0),
  reserved integer NOT NULL DEFAULT 0 CHECK (reserved >= 0 AND reserved <= stock),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  active boolean NOT NULL DEFAULT false, position integer NOT NULL DEFAULT 1000, data jsonb NOT NULL DEFAULT '{}'
);
CREATE FUNCTION bump_product_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.version := OLD.version + 1;
  RETURN NEW;
END;
$$;
CREATE TRIGGER products_version BEFORE UPDATE ON products FOR EACH ROW EXECUTE FUNCTION bump_product_version();
CREATE TABLE orders (
  id text PRIMARY KEY, ref text NOT NULL UNIQUE, access_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), customer jsonb NOT NULL, delivery jsonb NOT NULL,
  subtotal integer NOT NULL CHECK (subtotal >= 0), shipping_fee integer NOT NULL CHECK (shipping_fee >= 0),
  total integer NOT NULL CHECK (total = subtotal + shipping_fee),
  payment_status text NOT NULL DEFAULT 'pendiente' CHECK (payment_status IN ('pendiente','aprobado','rechazado','anulado','error')),
  payment_ref text NOT NULL DEFAULT '', payment_method text NOT NULL DEFAULT '', payment_updated_at timestamptz NOT NULL DEFAULT now(),
  shipping_status text NOT NULL DEFAULT 'pendiente' CHECK (shipping_status IN ('pendiente','en-preparacion','enviado','listo','entregado','cancelado')),
  shipping_history jsonb NOT NULL DEFAULT '[]',
  reservation_active boolean NOT NULL DEFAULT true, reservation_expires_at timestamptz NOT NULL,
  consent jsonb NOT NULL
);
CREATE INDEX orders_created_idx ON orders(created_at DESC);
CREATE INDEX orders_expiry_idx ON orders(reservation_expires_at) WHERE reservation_active;
CREATE TABLE order_items (
  order_id text NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id text NOT NULL REFERENCES products(id), name text NOT NULL,
  price integer NOT NULL CHECK (price >= 0), qty integer NOT NULL CHECK (qty BETWEEN 1 AND 100),
  PRIMARY KEY(order_id,product_id)
);
CREATE TABLE payment_events (
  id text PRIMARY KEY, order_id text NOT NULL REFERENCES orders(id),
  status text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX order_items_product_idx ON order_items(product_id);
CREATE TABLE message_outbox (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  recipient text NOT NULL, subject text NOT NULL, body text NOT NULL,
  sensitive boolean NOT NULL DEFAULT false,
  attempts integer NOT NULL DEFAULT 0, next_attempt_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz, last_error text, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX outbox_pending_idx ON message_outbox(next_attempt_at) WHERE sent_at IS NULL;
CREATE TABLE audit_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, user_id text,
  action text NOT NULL, resource text, created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO schema_migrations(version) VALUES ('000_initial'),('001_review_hardening');
REVOKE UPDATE,DELETE,TRUNCATE ON audit_log FROM mio_app;
REVOKE INSERT,UPDATE,DELETE,TRUNCATE ON schema_migrations FROM mio_app;
-- @section seed
-- Generado por npm run db:init:generate a partir de data/initial.json.
-- No contiene usuarios, contraseñas ni pedidos ficticios.
INSERT INTO settings(key,data) VALUES ('security','{"twoFactor":false,"idleMinutes":30}');
INSERT INTO settings(key,data) VALUES ('content','{"slides":[{"id":"S-1","eyebrow":"Salud visual","label":"Salud visual","t1":"Tu mirada,","t2":"en manos expertas","text":"Consulta oftalmológica, exámenes visuales y seguimiento con especialistas que te explican cada paso.","cta":"Agenda tu valoración","link":"whatsapp","image":"gal-valoracion","imageMobile":null,"tone":"ph3","active":true},{"id":"S-2","eyebrow":"Estética oculofacial","label":"Estética","t1":"Armonía que respeta","t2":"tu expresión","text":"Procedimientos mínimamente invasivos para la mirada y el rostro, planeados a partir de una valoración médica individual.","cta":"Conoce los tratamientos","link":"cat:estetica","image":"dra-hero","imageMobile":null,"tone":"ph5","active":true},{"id":"S-3","eyebrow":"Microinjerto y estética capilar","label":"Capilar","t1":"Tu cabello,","t2":"con densidad natural","text":"Microinjerto folicular y tratamientos capilares con diagnóstico previo, técnica precisa y seguimiento cercano.","cta":"Conoce el microinjerto","link":"cat:capilar","image":null,"imageMobile":null,"tone":"ph6","active":true},{"id":"S-4","eyebrow":"Tienda MIO","label":"Tienda MIO","t1":"Cuidado visual y facial","t2":"a domicilio","text":"Productos para tus ojos y tu piel. Paga en línea de forma segura y recibe en casa o recoge en la sede.","cta":"Ir a la tienda","link":"tienda","image":null,"imageMobile":null,"tone":"ph2","active":true},{"id":"S-5","eyebrow":"Promoción","label":"Promoción","t1":"[Promoción","t2":"de temporada]","text":"[Describe la promoción y su vigencia.]","cta":"Ver promoción","link":"tienda","image":null,"imageMobile":null,"tone":"ph4","active":false}],"autoplay":true,"interval":7,"marquee":["Medicina","Imagen","Optimización","Tu bienestar, tu esencia, tu mejor versión"],"marqueeSpeed":"normal","about":{"kicker":"01 — Quiénes somos","sub":"Un mismo lugar para cuidar tu salud, tu mirada y tu imagen","statement":"MIO reúne especialistas en oftalmología, estética oculofacial, microinjerto capilar y medicina integral bajo un mismo propósito: acompañarte con criterio clínico, información clara y un trato cercano, desde la primera valoración hasta el seguimiento.","highlights":["oftalmología,","oculofacial,","microinjerto","integral","cercano,"],"mission":"Brindar atención en oftalmología, estética oculofacial, microinjerto capilar y medicina integral con rigor clínico, ética y cercanía, para que cada paciente tome decisiones informadas sobre su salud y su imagen.","vision":"Ser un referente en medicina integral, salud ocular y estética oculofacial y capilar, reconocido por resultados naturales, seguridad del paciente y un trato profundamente humano.","teamImage":"gal-equipo"},"pillars":[{"title":"Medicina","text":"Diagnósticos y tratamientos con respaldo clínico, explicados con claridad para que decidas con tranquilidad."},{"title":"Imagen","text":"Medicina estética que realza tus rasgos con resultados naturales y fieles a tu esencia."},{"title":"Optimización","text":"Planes personalizados y seguimiento cercano para acompañarte hacia tu mejor versión."}],"heads":{"servicios":{"eyebrow":"02 — Servicios","t1":"Elige el cuidado","t2":"que necesitas","text":""},"especialistas":{"eyebrow":"03 — Especialistas","t1":"Médicos que te explican, te escuchan","t2":"y te acompañan","text":""},"tienda":{"eyebrow":"04 — Tienda MIO","t1":"Cuidado para tus ojos y tu piel,","t2":"en casa","text":"Compra en línea sin crear cuenta. Recibe a domicilio o recoge en la sede."},"contacto":{"eyebrow":"05 — Contacto","t1":"Hablemos de","t2":"tu caso","text":"La forma más rápida de agendar o resolver dudas es por WhatsApp. También puedes visitarnos en la sede."}},"footer":{"l1":"Tu bienestar, tu esencia,","l2":"tu mejor versión.","legal":"© 2026 MIO · Todos los derechos reservados","showPayment":true},"hidden":{},"updatedAt":"2026-11-09T13:00:00.000Z","updatedBy":"Paula Londoño"}');
INSERT INTO settings(key,data) VALUES ('contact','{"sede":"Sede principal","address":"","city":"","directions":"","mapUrl":"","hours":[{"day":"Lunes","open":true,"from":"08:00","to":"18:00"},{"day":"Martes","open":true,"from":"08:00","to":"18:00"},{"day":"Miércoles","open":true,"from":"08:00","to":"18:00"},{"day":"Jueves","open":true,"from":"08:00","to":"18:00"},{"day":"Viernes","open":true,"from":"08:00","to":"18:00"},{"day":"Sábado","open":true,"from":"08:00","to":"13:00"},{"day":"Domingo","open":false,"from":"08:00","to":"12:00"}],"hoursNote":"Domingos y festivos cerrado","phone":"","email":"contacto@mio.com","ordersEmail":"ventas@mio.com","whatsapp":{"cc":"+57","number":"","message":"Hola, quiero agendar una valoración en MIO.","ring":"Escríbenos por WhatsApp · Agenda tu valoración","floating":true},"socials":[{"id":"instagram","name":"Instagram","url":"https://instagram.com/mio","active":true},{"id":"facebook","name":"Facebook","url":"","active":true},{"id":"tiktok","name":"TikTok","url":"","active":true},{"id":"youtube","name":"YouTube","url":"","active":false}]}');
INSERT INTO settings(key,data) VALUES ('seo','{"identity":{"name":"MIO","descriptor":"Medicina, Imagen, Optimización","lema":"Tu bienestar, tu esencia, tu mejor versión."},"pages":{"inicio":{"label":"Inicio","hint":"mio.com","slug":"","locked":true,"title":"MIO · Oftalmología, estética oculofacial y capilar","desc":"","index":true,"image":null},"tienda":{"label":"Tienda","hint":"Catálogo de productos","slug":"tienda","locked":false,"title":"Tienda MIO · Cuidado visual y facial a domicilio","desc":"Lágrimas artificiales, protector solar, gafas y más. Compra sin crear cuenta y paga en línea de forma segura.","index":true,"image":null},"servicio":{"label":"Cada servicio","hint":"Plantilla para los servicios","slug":"servicios/{nombre}","locked":true,"title":"{Servicio} en MIO · Desde {precio}","desc":"{Resumen corto del servicio}. Agenda tu valoración por WhatsApp.","index":true,"image":null},"producto":{"label":"Cada producto","hint":"Plantilla para los productos","slug":"tienda/{nombre}","locked":true,"title":"{Producto} · Tienda MIO","desc":"{Descripción del producto}. Envío a domicilio o recogida en sede.","index":true,"image":null},"legal":{"label":"Textos legales","hint":"Términos y datos personales","slug":"legal","locked":false,"title":"Términos y tratamiento de datos · MIO","desc":"Condiciones de compra y política de tratamiento de datos personales de MIO.","index":true,"image":null},"carrito":{"label":"Carrito y pago","hint":"Páginas internas","slug":"carrito","locked":false,"title":"Tu carrito · MIO","desc":"","index":false,"image":null}},"analytics":{"ga":"","pixel":"","gsc":""}}');
INSERT INTO settings(key,data) VALUES ('store','{"shippingFee":12000,"pickupAddress":"","alertsEmail":"pedidos@mio.com","payment":{"mode":"local","methods":"Pago local de prueba · sin cobros reales","webhook":"","lastEvent":null},"legal":{"terminos":{"title":"Términos y condiciones","body":"[Pega aquí los términos y condiciones aportados por MIO.]","required":true,"updatedAt":"2026-10-21T15:00:00.000Z"},"datos":{"title":"Tratamiento de datos personales","body":"[Pega aquí la política de tratamiento de datos personales aportada por MIO (Ley 1581 de 2012).]","required":true,"updatedAt":"2026-10-21T15:00:00.000Z"}}}');
INSERT INTO service_categories(id,name,active,position,data) VALUES ('vision','Visión',true,0,'{"tone":"ph3","sub":"Oftalmología, optometría y lentes de contacto","style":"normal","image":null}');
INSERT INTO service_categories(id,name,active,position,data) VALUES ('estetica','Estética oculofacial',true,1,'{"tone":"ph5","sub":"Mirada, párpados y rostro con resultados naturales","style":"italic","image":null}');
INSERT INTO service_categories(id,name,active,position,data) VALUES ('capilar','Capilar',true,2,'{"tone":"ph2","sub":"Microinjerto y estética capilar para recuperar densidad","style":"normal","image":null}');
INSERT INTO service_categories(id,name,active,position,data) VALUES ('integral','Medicina integral',true,3,'{"tone":"ph6","sub":"Tu salud vista de forma completa, del diagnóstico al bienestar","style":"italic","image":null}');
INSERT INTO services(id,name,active,position,data,category_id,slug,price) VALUES ('SV-1001','Consulta de oftalmología',true,0,'{"tone":"ph3","priceNote":"El valor final se confirma en la valoración, según lo que necesites.","duration":"[Duración aproximada]","mode":"Presencial en sede","who":"Oftalmología","short":"Valoración completa de la salud de tus ojos, diagnóstico y plan de manejo.","description":"Una valoración completa de la salud de tus ojos con un médico oftalmólogo: revisamos tu visión, la presión ocular y las estructuras del ojo para darte un diagnóstico y un plan claro.","includes":["Toma de agudeza visual","Medición de la presión intraocular","Examen con lámpara de hendidura","Fondo de ojo cuando el especialista lo indique"],"audience":"Para quien nota cambios en su visión, tiene molestias como ardor o enrojecimiento, usa gafas o lentes de contacto, o necesita un control anual de la salud de sus ojos.","before":"Trae tus gafas o lentes de contacto actuales, exámenes previos y la lista de medicamentos que usas. Si te dilatan la pupila, es mejor no conducir después de la consulta.","faqs":[{"q":"¿Necesito orden médica para agendar?","a":"No. Puedes agendar directamente por WhatsApp; si tienes una orden o exámenes previos, tráelos a la consulta."},{"q":"¿Me van a dilatar la pupila?","a":"Solo si el especialista lo considera necesario para revisar el fondo de ojo. Te avisaremos al agendar para que vengas acompañado."},{"q":"¿Qué medios de pago reciben?","a":"[Medios de pago aceptados en la sede.]"}],"photos":["svc-oftalmo","gal-valoracion"],"image":"svc-oftalmo","cta":"Agendar por WhatsApp","waMessage":"Hola, quiero agendar consulta de oftalmología.","featured":true}','vision','consulta-de-oftalmologia',180000);
INSERT INTO services(id,name,active,position,data,category_id,slug,price) VALUES ('SV-1002','Examen de optometría',true,1,'{"tone":"ph2","priceNote":"El valor final se confirma en la valoración, según lo que necesites.","duration":"[Duración aproximada]","mode":"Presencial en sede","who":"Oftalmología","short":"Medición de agudeza visual y fórmula para gafas o lentes de contacto.","description":"Medición de agudeza visual y fórmula para gafas o lentes de contacto.","includes":["[Qué incluye este servicio]"],"audience":"[Para quién es este servicio]","before":"[Recomendaciones antes de la cita]","faqs":[{"q":"¿Necesito una valoración previa?","a":"[Respuesta]"}],"photos":[],"image":null,"cta":"Agendar por WhatsApp","waMessage":"Hola, quiero agendar examen de optometría.","featured":false}','vision','examen-de-optometria',90000);
INSERT INTO services(id,name,active,position,data,category_id,slug,price) VALUES ('SV-1003','Valoración de ojo seco',true,2,'{"tone":"ph5","priceNote":"El valor final se confirma en la valoración, según lo que necesites.","duration":"[Duración aproximada]","mode":"Presencial en sede","who":"Oftalmología","short":"Estudio de la superficie ocular y tratamiento para la resequedad y el ardor.","description":"Estudio de la superficie ocular y tratamiento para la resequedad y el ardor.","includes":["[Qué incluye este servicio]"],"audience":"[Para quién es este servicio]","before":"[Recomendaciones antes de la cita]","faqs":[{"q":"¿Necesito una valoración previa?","a":"[Respuesta]"}],"photos":["gal-valoracion"],"image":"gal-valoracion","cta":"Agendar por WhatsApp","waMessage":"Hola, quiero agendar valoración de ojo seco.","featured":false}','vision','valoracion-de-ojo-seco',150000);
INSERT INTO services(id,name,active,position,data,category_id,slug,price) VALUES ('SV-1004','Lentes de contacto',true,3,'{"tone":"ph4","priceNote":"El valor final se confirma en la valoración, según lo que necesites.","duration":"[Duración aproximada]","mode":"Presencial en sede","who":"Oftalmología","short":"Adaptación, entrenamiento de uso y controles de seguimiento.","description":"Adaptación, entrenamiento de uso y controles de seguimiento.","includes":["[Qué incluye este servicio]"],"audience":"[Para quién es este servicio]","before":"[Recomendaciones antes de la cita]","faqs":[{"q":"¿Necesito una valoración previa?","a":"[Respuesta]"}],"photos":[],"image":null,"cta":"Agendar por WhatsApp","waMessage":"Hola, quiero agendar lentes de contacto.","featured":true}','vision','lentes-de-contacto',120000);
INSERT INTO services(id,name,active,position,data,category_id,slug,price) VALUES ('SV-1005','Rejuvenecimiento periocular',true,4,'{"tone":"ph4","priceNote":"El valor final se confirma en la valoración, según lo que necesites.","duration":"[Duración aproximada]","mode":"Presencial en sede","who":"Dra. Paula Londoño","short":"Tratamientos para ojeras, párpados y contorno de ojos, pensados para una mirada descansada.","description":"Tratamientos para ojeras, párpados y contorno de ojos, pensados para una mirada descansada.","includes":["[Qué incluye este servicio]"],"audience":"[Para quién es este servicio]","before":"[Recomendaciones antes de la cita]","faqs":[{"q":"¿Necesito una valoración previa?","a":"[Respuesta]"}],"photos":["svc-blefaro"],"image":"svc-blefaro","cta":"Agendar por WhatsApp","waMessage":"Hola, quiero agendar rejuvenecimiento periocular.","featured":false}','estetica','rejuvenecimiento-periocular',800000);
INSERT INTO services(id,name,active,position,data,category_id,slug,price) VALUES ('SV-1006','Toxina botulínica',true,5,'{"tone":"ph5","priceNote":"El valor final se confirma en la valoración, según lo que necesites.","duration":"[Duración aproximada]","mode":"Presencial en sede","who":"Dra. Paula Londoño","short":"Suaviza líneas de expresión de frente, entrecejo y patas de gallo.","description":"Suaviza líneas de expresión de frente, entrecejo y patas de gallo.","includes":["[Qué incluye este servicio]"],"audience":"[Para quién es este servicio]","before":"[Recomendaciones antes de la cita]","faqs":[{"q":"¿Necesito una valoración previa?","a":"[Respuesta]"}],"photos":["svc-toxina"],"image":"svc-toxina","cta":"Agendar por WhatsApp","waMessage":"Hola, quiero agendar toxina botulínica.","featured":false}','estetica','toxina-botulinica',650000);
INSERT INTO services(id,name,active,position,data,category_id,slug,price) VALUES ('SV-1007','Ácido hialurónico',true,6,'{"tone":"ph2","priceNote":"El valor final se confirma en la valoración, según lo que necesites.","duration":"[Duración aproximada]","mode":"Presencial en sede","who":"Dra. Paula Londoño","short":"Hidratación y restitución de volumen con resultados naturales.","description":"Hidratación y restitución de volumen con resultados naturales.","includes":["[Qué incluye este servicio]"],"audience":"[Para quién es este servicio]","before":"[Recomendaciones antes de la cita]","faqs":[{"q":"¿Necesito una valoración previa?","a":"[Respuesta]"}],"photos":[],"image":null,"cta":"Agendar por WhatsApp","waMessage":"Hola, quiero agendar ácido hialurónico.","featured":true}','estetica','acido-hialuronico',900000);
INSERT INTO services(id,name,active,position,data,category_id,slug,price) VALUES ('SV-1008','Bioestimuladores',true,7,'{"tone":"ph3","priceNote":"El valor final se confirma en la valoración, según lo que necesites.","duration":"[Duración aproximada]","mode":"Presencial en sede","who":"Dra. Paula Londoño","short":"Estimulan la producción de colágeno para mejorar firmeza y calidad de piel.","description":"Estimulan la producción de colágeno para mejorar firmeza y calidad de piel.","includes":["[Qué incluye este servicio]"],"audience":"[Para quién es este servicio]","before":"[Recomendaciones antes de la cita]","faqs":[{"q":"¿Necesito una valoración previa?","a":"[Respuesta]"}],"photos":[],"image":null,"cta":"Agendar por WhatsApp","waMessage":"Hola, quiero agendar bioestimuladores.","featured":false}','estetica','bioestimuladores',1200000);
INSERT INTO services(id,name,active,position,data,category_id,slug,price) VALUES ('SV-1009','Valoración capilar',true,8,'{"tone":"ph4","priceNote":"El valor final se confirma en la valoración, según lo que necesites.","duration":"[Duración aproximada]","mode":"Presencial en sede","who":"Microinjerto y estética capilar","short":"Diagnóstico de la caída con tricoscopía y un plan de tratamiento a tu medida.","description":"Diagnóstico de la caída con tricoscopía y un plan de tratamiento a tu medida.","includes":["[Qué incluye este servicio]"],"audience":"[Para quién es este servicio]","before":"[Recomendaciones antes de la cita]","faqs":[{"q":"¿Necesito una valoración previa?","a":"[Respuesta]"}],"photos":[],"image":null,"cta":"Agendar por WhatsApp","waMessage":"Hola, quiero agendar valoración capilar.","featured":false}','capilar','valoracion-capilar',150000);
INSERT INTO services(id,name,active,position,data,category_id,slug,price) VALUES ('SV-1010','Microinjerto capilar',true,9,'{"tone":"ph6","priceNote":"El valor final se confirma en la valoración, según lo que necesites.","duration":"[Duración aproximada]","mode":"Presencial en sede","who":"Microinjerto y estética capilar","short":"Trasplante folicular unidad por unidad (FUE) para recuperar densidad con una línea de implantación natural.","description":"Trasplante folicular unidad por unidad (FUE) para recuperar densidad con una línea de implantación natural.","includes":["[Qué incluye este servicio]"],"audience":"[Para quién es este servicio]","before":"[Recomendaciones antes de la cita]","faqs":[{"q":"¿Necesito una valoración previa?","a":"[Respuesta]"}],"photos":[],"image":null,"cta":"Agendar por WhatsApp","waMessage":"Hola, quiero agendar microinjerto capilar.","featured":true}','capilar','microinjerto-capilar',9500000);
INSERT INTO services(id,name,active,position,data,category_id,slug,price) VALUES ('SV-1011','Microinjerto de cejas y barba',true,10,'{"tone":"ph3","priceNote":"El valor final se confirma en la valoración, según lo que necesites.","duration":"[Duración aproximada]","mode":"Presencial en sede","who":"Microinjerto y estética capilar","short":"Restitución folículo a folículo de cejas, barba o zonas con cicatrices.","description":"Restitución folículo a folículo de cejas, barba o zonas con cicatrices.","includes":["[Qué incluye este servicio]"],"audience":"[Para quién es este servicio]","before":"[Recomendaciones antes de la cita]","faqs":[{"q":"¿Necesito una valoración previa?","a":"[Respuesta]"}],"photos":[],"image":null,"cta":"Agendar por WhatsApp","waMessage":"Hola, quiero agendar microinjerto de cejas y barba.","featured":false}','capilar','microinjerto-de-cejas-y-barba',4800000);
INSERT INTO services(id,name,active,position,data,category_id,slug,price) VALUES ('SV-1012','Plasma rico en plaquetas',true,11,'{"tone":"ph2","priceNote":"El valor final se confirma en la valoración, según lo que necesites.","duration":"[Duración aproximada]","mode":"Presencial en sede","who":"Microinjerto y estética capilar","short":"Estimula el folículo con factores de crecimiento de tu propia sangre para frenar la caída.","description":"Estimula el folículo con factores de crecimiento de tu propia sangre para frenar la caída.","includes":["[Qué incluye este servicio]"],"audience":"[Para quién es este servicio]","before":"[Recomendaciones antes de la cita]","faqs":[{"q":"¿Necesito una valoración previa?","a":"[Respuesta]"}],"photos":[],"image":null,"cta":"Agendar por WhatsApp","waMessage":"Hola, quiero agendar plasma rico en plaquetas.","featured":false}','capilar','plasma-rico-en-plaquetas',450000);
INSERT INTO services(id,name,active,position,data,category_id,slug,price) VALUES ('SV-1013','Consulta de medicina integral',true,12,'{"tone":"ph3","priceNote":"El valor final se confirma en la valoración, según lo que necesites.","duration":"[Duración aproximada]","mode":"Presencial en sede","who":"Medicina integral","short":"Una mirada completa a tu salud: historia clínica, hábitos y exámenes para un plan personalizado.","description":"Una mirada completa a tu salud: historia clínica, hábitos y exámenes para un plan personalizado.","includes":["[Qué incluye este servicio]"],"audience":"[Para quién es este servicio]","before":"[Recomendaciones antes de la cita]","faqs":[{"q":"¿Necesito una valoración previa?","a":"[Respuesta]"}],"photos":[],"image":null,"cta":"Agendar por WhatsApp","waMessage":"Hola, quiero agendar consulta de medicina integral.","featured":true}','integral','consulta-de-medicina-integral',200000);
INSERT INTO services(id,name,active,position,data,category_id,slug,price) VALUES ('SV-1014','Sueroterapia',true,13,'{"tone":"ph5","priceNote":"El valor final se confirma en la valoración, según lo que necesites.","duration":"[Duración aproximada]","mode":"Presencial en sede","who":"Medicina integral","short":"Hidratación, vitaminas y antioxidantes por vía intravenosa, formulados tras valoración médica.","description":"Hidratación, vitaminas y antioxidantes por vía intravenosa, formulados tras valoración médica.","includes":["[Qué incluye este servicio]"],"audience":"[Para quién es este servicio]","before":"[Recomendaciones antes de la cita]","faqs":[{"q":"¿Necesito una valoración previa?","a":"[Respuesta]"}],"photos":[],"image":null,"cta":"Agendar por WhatsApp","waMessage":"Hola, quiero agendar sueroterapia.","featured":false}','integral','sueroterapia',250000);
INSERT INTO services(id,name,active,position,data,category_id,slug,price) VALUES ('SV-1015','Bienestar y longevidad',true,14,'{"tone":"ph6","priceNote":"El valor final se confirma en la valoración, según lo que necesites.","duration":"[Duración aproximada]","mode":"Presencial en sede","who":"Medicina integral","short":"Evaluación metabólica y de hábitos para envejecer con salud y energía.","description":"Evaluación metabólica y de hábitos para envejecer con salud y energía.","includes":["[Qué incluye este servicio]"],"audience":"[Para quién es este servicio]","before":"[Recomendaciones antes de la cita]","faqs":[{"q":"¿Necesito una valoración previa?","a":"[Respuesta]"}],"photos":[],"image":null,"cta":"Agendar por WhatsApp","waMessage":"Hola, quiero agendar bienestar y longevidad.","featured":false}','integral','bienestar-y-longevidad',350000);
INSERT INTO services(id,name,active,position,data,category_id,slug,price) VALUES ('SV-1016','Nutrición y control de peso',true,15,'{"tone":"ph4","priceNote":"El valor final se confirma en la valoración, según lo que necesites.","duration":"[Duración aproximada]","mode":"Presencial en sede","who":"Medicina integral","short":"Acompañamiento médico con metas realistas, plan de alimentación y seguimiento.","description":"Acompañamiento médico con metas realistas, plan de alimentación y seguimiento.","includes":["[Qué incluye este servicio]"],"audience":"[Para quién es este servicio]","before":"[Recomendaciones antes de la cita]","faqs":[{"q":"¿Necesito una valoración previa?","a":"[Respuesta]"}],"photos":[],"image":null,"cta":"Agendar por WhatsApp","waMessage":"Hola, quiero agendar nutrición y control de peso.","featured":true}','integral','nutricion-y-control-de-peso',180000);
INSERT INTO specialists(id,name,active,position,data) VALUES ('SP-1','Paula Londoño',true,0,'{"tone":"ph2","title":"Dra.","role":"Medicina ocular y facial","registry":"","bio":"","studies":["[Título profesional, universidad]","[Especialización, institución]"],"instagram":"","waMessage":"Hola, quiero agendar una valoración con la Dra. Paula Londoño.","photo":"dra-consulta"}');
INSERT INTO specialist_services(specialist_id,service_id) VALUES ('SP-1','SV-1005');
INSERT INTO specialist_services(specialist_id,service_id) VALUES ('SP-1','SV-1006');
INSERT INTO specialist_services(specialist_id,service_id) VALUES ('SP-1','SV-1007');
INSERT INTO specialist_services(specialist_id,service_id) VALUES ('SP-1','SV-1008');
INSERT INTO specialists(id,name,active,position,data) VALUES ('SP-2','[Nombre del especialista]',true,1,'{"tone":"ph4","title":"Dr.","role":"Oftalmología","registry":"","bio":"","studies":[""],"instagram":"","waMessage":"Hola, quiero agendar una consulta de oftalmología.","photo":null}');
INSERT INTO specialist_services(specialist_id,service_id) VALUES ('SP-2','SV-1001');
INSERT INTO specialist_services(specialist_id,service_id) VALUES ('SP-2','SV-1003');
INSERT INTO specialists(id,name,active,position,data) VALUES ('SP-3','[Nombre del especialista]',true,2,'{"tone":"ph3","title":"Dr.","role":"Microinjerto y estética capilar","registry":"","bio":"","studies":[""],"instagram":"","waMessage":"Hola, quiero agendar una valoración capilar.","photo":null}');
INSERT INTO specialist_services(specialist_id,service_id) VALUES ('SP-3','SV-1009');
INSERT INTO specialist_services(specialist_id,service_id) VALUES ('SP-3','SV-1010');
INSERT INTO specialist_services(specialist_id,service_id) VALUES ('SP-3','SV-1011');
INSERT INTO specialist_services(specialist_id,service_id) VALUES ('SP-3','SV-1012');
INSERT INTO specialists(id,name,active,position,data) VALUES ('SP-4','[Nombre del especialista]',true,3,'{"tone":"ph6","title":"Dra.","role":"Medicina integral","registry":"","bio":"","studies":[""],"instagram":"","waMessage":"Hola, quiero agendar una consulta de medicina integral.","photo":null}');
INSERT INTO specialist_services(specialist_id,service_id) VALUES ('SP-4','SV-1013');
INSERT INTO specialist_services(specialist_id,service_id) VALUES ('SP-4','SV-1014');
INSERT INTO specialist_services(specialist_id,service_id) VALUES ('SP-4','SV-1015');
INSERT INTO specialist_services(specialist_id,service_id) VALUES ('SP-4','SV-1016');
INSERT INTO product_categories(id,name,active,position,data) VALUES ('ocular','Cuidado ocular',true,0,'{}');
INSERT INTO product_categories(id,name,active,position,data) VALUES ('facial','Cuidado facial',true,1,'{}');
INSERT INTO product_categories(id,name,active,position,data) VALUES ('gafas','Gafas',true,2,'{}');
INSERT INTO product_categories(id,name,active,position,data) VALUES ('accesorios','Accesorios',true,3,'{}');
INSERT INTO products(id,name,active,position,data,category_id,slug,price,stock) VALUES ('PR-1001','Lágrimas artificiales sin conservantes 10 ml',true,0,'{"tone":"ph1","short":"Alivio para ojo seco y uso prolongado de pantallas.","description":"Alivio para ojo seco y uso prolongado de pantallas.\n[Describe beneficios, contenido y presentación.]","usage":"[Modo de uso recomendado.]","photos":[],"featured":true}','ocular','lagrimas-artificiales-sin-conservantes-10-ml',38000,20);
INSERT INTO products(id,name,active,position,data,category_id,slug,price,stock) VALUES ('PR-1002','Toallitas para higiene palpebral x 30',true,1,'{"tone":"ph2","short":"Limpieza diaria de párpados y pestañas.","description":"Limpieza diaria de párpados y pestañas.\n[Describe beneficios, contenido y presentación.]","usage":"[Modo de uso recomendado.]","photos":[],"featured":true}','ocular','toallitas-para-higiene-palpebral-x-30',42000,14);
INSERT INTO products(id,name,active,position,data,category_id,slug,price,stock) VALUES ('PR-1003','Gel lubricante oftálmico nocturno 10 g',true,2,'{"tone":"ph4","short":"Lubricación de larga duración para la noche.","description":"Lubricación de larga duración para la noche.\n[Describe beneficios, contenido y presentación.]","usage":"[Modo de uso recomendado.]","photos":[],"featured":false}','ocular','gel-lubricante-oftalmico-nocturno-10-g',46000,0);
INSERT INTO products(id,name,active,position,data,category_id,slug,price,stock) VALUES ('PR-1004','Protector solar facial SPF 50+',true,3,'{"tone":"ph4","short":"Textura ligera, apto para uso diario.","description":"Textura ligera, apto para uso diario.\n[Describe beneficios, contenido y presentación.]","usage":"[Modo de uso recomendado.]","photos":[],"featured":true}','facial','protector-solar-facial-spf-50',72000,18);
INSERT INTO products(id,name,active,position,data,category_id,slug,price,stock) VALUES ('PR-1005','Sérum de ácido hialurónico 30 ml',true,4,'{"tone":"ph5","short":"Hidratación profunda para todo tipo de piel.","description":"Sérum hidratante con ácido hialurónico de textura ligera. Ayuda a mantener la piel hidratada, flexible y con aspecto descansado.\nContenido: 30 ml.","usage":"Aplica 3 a 4 gotas sobre el rostro limpio, mañana y noche.\nDurante el día, termina siempre con protector solar.\nSi tienes un tratamiento estético reciente, consulta antes con tu especialista.","photos":[],"featured":false}','facial','serum-de-acido-hialuronico-30-ml',95000,4);
INSERT INTO products(id,name,active,position,data,category_id,slug,price,stock) VALUES ('PR-1006','Contorno de ojos reparador 15 ml',true,5,'{"tone":"ph1","short":"Cuidado para la piel delicada del área periocular.","description":"Cuidado para la piel delicada del área periocular.\n[Describe beneficios, contenido y presentación.]","usage":"[Modo de uso recomendado.]","photos":[],"featured":false}','facial','contorno-de-ojos-reparador-15-ml',84000,9);
INSERT INTO products(id,name,active,position,data,category_id,slug,price,stock) VALUES ('PR-1007','Gafas de sol polarizadas UV400',true,6,'{"tone":"ph2","short":"Protección UV y reducción de reflejos.","description":"Protección UV y reducción de reflejos.\n[Describe beneficios, contenido y presentación.]","usage":"[Modo de uso recomendado.]","photos":[],"featured":true}','gafas','gafas-de-sol-polarizadas-uv400',189000,3);
INSERT INTO products(id,name,active,position,data,category_id,slug,price,stock) VALUES ('PR-1008','Gafas con filtro de luz azul (sin fórmula)',true,7,'{"tone":"ph1","short":"Para largas jornadas frente a pantallas.","description":"Para largas jornadas frente a pantallas.\n[Describe beneficios, contenido y presentación.]","usage":"[Modo de uso recomendado.]","photos":[],"featured":false}','gafas','gafas-con-filtro-de-luz-azul-sin-formula',160000,7);
INSERT INTO products(id,name,active,position,data,category_id,slug,price,stock) VALUES ('PR-1009','Estuche rígido y paño de microfibra',true,8,'{"tone":"ph3","short":"Protege y limpia tus gafas.","description":"Protege y limpia tus gafas.\n[Describe beneficios, contenido y presentación.]","usage":"[Modo de uso recomendado.]","photos":[],"featured":false}','accesorios','estuche-rigido-y-pano-de-microfibra',25000,25);
