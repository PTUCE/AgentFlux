-- Kurznotiz auf der Karte (Architektur 5): ein kurzer Text je Karte, direkt im Board sichtbar und dort bearbeitbar.
-- Verschlüsselt wie Anliegen und Notizen (Kontext deal:<id>:cardnote); wer zuletzt geändert hat und wann, steht daneben.
ALTER TABLE deals ADD COLUMN IF NOT EXISTS card_note_enc bytea;
ALTER TABLE deals ADD COLUMN IF NOT EXISTS card_note_by uuid REFERENCES users (id);
ALTER TABLE deals ADD COLUMN IF NOT EXISTS card_note_at timestamptz;
