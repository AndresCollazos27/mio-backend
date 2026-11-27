-- La tienda pasa a ser un catálogo con compra en la sede: sin pedidos, pagos ni reservas de inventario.
-- El rol «ventas» se reemplaza por «recepcion» (citas, calendario, productos e inventario).
DROP TABLE IF EXISTS payment_events;
DROP TABLE IF EXISTS order_items;
DROP TABLE IF EXISTS orders;
ALTER TABLE products DROP COLUMN IF EXISTS reserved;

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
UPDATE users SET role='recepcion' WHERE role='ventas';
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('admin','recepcion','contenido','consulta'));

-- Configuración guardada con la forma anterior: se quitan los campos del checkout y se agrega la compra en la sede.
UPDATE settings SET data = jsonb_build_object(
  'inStore', COALESCE(data->'inStore', jsonb_build_object(
    'note', 'Por ahora los productos se compran solo de forma presencial en la sede. Escríbenos por WhatsApp para confirmar la disponibilidad antes de tu visita.',
    'waMessage', 'Hola, quiero saber si tienen disponible «{producto}» en la sede de MÍO.')),
  'legal', jsonb_build_object(
    'terminos', (data->'legal'->'terminos') - 'required',
    'datos', (data->'legal'->'datos') - 'required'))
WHERE key='store';
UPDATE settings SET data = data - 'ordersEmail' WHERE key='contact';
UPDATE settings SET data = jsonb_set(data, '{pages}', (data->'pages') - 'carrito') WHERE key='seo';
UPDATE settings SET data = jsonb_set(data, '{footer}', (data->'footer') - 'showPayment') WHERE key='content';
