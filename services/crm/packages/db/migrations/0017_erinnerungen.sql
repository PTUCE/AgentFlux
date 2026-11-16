-- Automatische Erinnerungen an Interessierte (Architektur 4.13): eigener Mailzugang in den Einstellungen
-- (Abschnitt „erinnerung“) und ein Protokoll jeder Erinnerung. Je Karte, Art, Auslöser und Schritt höchstens eine
-- Zeile: So geht keine Erinnerung zweimal hinaus, auch nicht nach einem Neustart.
ALTER TABLE settings DROP CONSTRAINT IF EXISTS settings_section_check;
ALTER TABLE settings ADD CONSTRAINT settings_section_check
  CHECK (section IN ('imap', 'smtp', 'calendly', 'bexio', 'zoom', 'general', 'erinnerung'));

CREATE TABLE IF NOT EXISTS reminders (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  deal_id     uuid NOT NULL REFERENCES deals (id),
  kind        text NOT NULL CHECK (kind IN ('nicht_erschienen', 'kein_termin')),
  trigger_at  timestamptz NOT NULL,
  step        integer NOT NULL CHECK (step BETWEEN 1 AND 5),
  due_at      timestamptz NOT NULL,
  status      text NOT NULL CHECK (status IN ('sendet', 'gesendet', 'fehler')),
  attempts    integer NOT NULL DEFAULT 1,
  error       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  sent_at     timestamptz,
  UNIQUE (deal_id, kind, trigger_at, step)
);
CREATE INDEX IF NOT EXISTS reminders_deal_idx ON reminders (deal_id, sent_at);
