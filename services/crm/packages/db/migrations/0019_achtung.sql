-- Achtung auf der Karte (Architektur 5.1): etwas stimmt nicht und muss kontrolliert werden.
-- Aktiv, solange attention_at gesetzt ist. Was nicht stimmt, steht verschlüsselt in attention_enc (Kontext deal:<id>:attention);
-- wer die Markierung zuletzt gesetzt oder geändert hat, in attention_by.
ALTER TABLE deals ADD COLUMN IF NOT EXISTS attention_enc bytea;
ALTER TABLE deals ADD COLUMN IF NOT EXISTS attention_by uuid REFERENCES users (id);
ALTER TABLE deals ADD COLUMN IF NOT EXISTS attention_at timestamptz;
