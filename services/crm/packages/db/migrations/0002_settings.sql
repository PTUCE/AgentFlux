-- Einstellungen der Superadmins (Architektur 9.9): Lese-Postfach, Mailversand, Calendly, Bexio, Allgemeines.
-- Normale Werte als JSON. Zugangsdaten nie hier, sondern nur verschlüsselt in setting_secrets.
CREATE TABLE settings (
  section            text PRIMARY KEY CHECK (section IN ('imap', 'smtp', 'calendly', 'bexio', 'general')),
  value              jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  updated_by         uuid REFERENCES users(id),
  last_test_ok       boolean,
  last_test_message  text,
  last_test_at       timestamptz
);

-- Zugangsdaten, verschlüsselt mit dem Feldschlüssel (AES-GCM, Kontext "setting:<name>").
-- Sie werden nie an den Browser zurückgegeben, nur "gesetzt am … von …".
CREATE TABLE setting_secrets (
  name        text PRIMARY KEY CHECK (name ~ '^[a-z]+\.[a-zA-Z]+$'),
  value_enc   bytea NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  uuid REFERENCES users(id)
);
