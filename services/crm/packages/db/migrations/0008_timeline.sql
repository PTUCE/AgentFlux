-- Zeitachse der Karten (Neuaufbau mit den echten Daten der Quellen):
-- last_activity_at: letzte Mail, letzter Termin, letzte Rechnung oder Bewegung (für „ohne Rückmeldung“ und das Board);
-- name_key: voller Name als Schlüssel (Kleinschrift, ohne Akzente, Wörter sortiert), um dieselbe Person mit einer
-- zweiten E-Mail-Adresse zu erkennen; name_auto: Name stammt aus einer Quelle (darf durch einen vollständigeren
-- ersetzt werden), false sobald ihn jemand von Hand ändert.
ALTER TABLE deals ADD COLUMN IF NOT EXISTS last_activity_at timestamptz;
UPDATE deals SET last_activity_at = GREATEST(stage_since, updated_at) WHERE last_activity_at IS NULL;
ALTER TABLE deals ALTER COLUMN last_activity_at SET NOT NULL;
ALTER TABLE deals ALTER COLUMN last_activity_at SET DEFAULT now();

ALTER TABLE contacts ADD COLUMN IF NOT EXISTS name_key text;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS name_auto boolean NOT NULL DEFAULT true;
UPDATE contacts SET name_key = lower(name) WHERE name_key IS NULL;
CREATE INDEX IF NOT EXISTS contacts_name_key_idx ON contacts (name_key);

-- Zugriffsprotokoll: nur ergänzbar, also ohne Fremdschlüssel auf die (veränderliche) Kartentabelle. Ein Eintrag
-- behält die Kennung der geöffneten Karte, auch wenn es die Karte nach einem Neuaufbau nicht mehr gibt.
ALTER TABLE access_log DROP CONSTRAINT IF EXISTS access_log_deal_id_fkey;
