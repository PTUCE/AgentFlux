-- Tägliche Selbstkontrolle (Architektur 4.12): meldet Karten, deren Daten nicht zu ihrer Spalte passen, als Eintrag
-- der Quelle 'pruefung' im Eingangskorb (Kennung: Karte und Fingerabdruck der Fakten).
ALTER TABLE inbox_items DROP CONSTRAINT IF EXISTS inbox_items_source_check;
ALTER TABLE inbox_items ADD CONSTRAINT inbox_items_source_check
  CHECK (source IN ('email', 'calendly', 'bexio', 'pruefung'));
CREATE INDEX IF NOT EXISTS inbox_items_deal_idx ON inbox_items (deal_id);
