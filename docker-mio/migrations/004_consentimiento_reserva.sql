ALTER TABLE appointments
  ADD COLUMN consent_at timestamptz,
  ADD COLUMN consent_origin text,
  ADD CONSTRAINT appointments_consent_check CHECK (
    (consent_at IS NULL AND consent_origin IS NULL)
    OR (consent_at IS NOT NULL AND consent_origin IS NOT NULL AND consent_origin IN ('web','sitio-paula','panel'))
  );
