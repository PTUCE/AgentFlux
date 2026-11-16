-- Rechnung über den eindeutigen vollen Namen zugeordnet (genau eine Karte mit diesem Namen, ab „geführt“)
ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_match_via_check;
ALTER TABLE invoices ADD CONSTRAINT invoices_match_via_check
  CHECK (match_via IN ('rechnungsnummer', 'email', 'name_datum', 'name_eindeutig', 'hand'));
