-- Bexio-Kontakt der Rechnung: Weitere Rechnungen desselben Bexio-Kontakts gehen an dieselbe Person, auch wenn die
-- erste von Hand oder über den Namen zugeordnet wurde.
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS bexio_contact_id bigint;
CREATE INDEX IF NOT EXISTS invoices_bexio_contact_idx ON invoices (bexio_contact_id);
ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_match_via_check;
ALTER TABLE invoices ADD CONSTRAINT invoices_match_via_check
  CHECK (match_via IN ('rechnungsnummer', 'email', 'name_datum', 'name_eindeutig', 'bexio_kontakt', 'hand'));
