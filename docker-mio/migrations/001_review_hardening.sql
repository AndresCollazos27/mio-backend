-- Concurrencia de inventario y borrado de secretos de correo una vez entregados.
ALTER TABLE products ADD COLUMN version integer NOT NULL DEFAULT 1 CHECK (version > 0);
CREATE FUNCTION bump_product_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.version := OLD.version + 1;
  RETURN NEW;
END;
$$;
CREATE TRIGGER products_version BEFORE UPDATE ON products FOR EACH ROW EXECUTE FUNCTION bump_product_version();

ALTER TABLE message_outbox ADD COLUMN sensitive boolean NOT NULL DEFAULT false;
UPDATE message_outbox SET sensitive=true
WHERE subject IN ('Tu código de acceso a MIO','Tu invitación al panel de MIO','Recupera tu acceso a MIO');
UPDATE message_outbox SET body='[Contenido de seguridad eliminado]'
WHERE sensitive AND (sent_at IS NOT NULL OR attempts >= 8);

CREATE INDEX password_tokens_user_idx ON password_tokens(user_id);
CREATE INDEX login_challenges_user_idx ON login_challenges(user_id);
CREATE INDEX trusted_devices_user_idx ON trusted_devices(user_id);
CREATE INDEX sessions_user_idx ON sessions(user_id);
CREATE INDEX order_items_product_idx ON order_items(product_id);
REVOKE UPDATE,DELETE,TRUNCATE ON audit_log FROM mio_app;
REVOKE INSERT,UPDATE,DELETE,TRUNCATE ON schema_migrations FROM mio_app;
