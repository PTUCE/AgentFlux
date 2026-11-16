-- Karten einer Person schnell finden (Kundenkartei, Abgleich, Zuordnung)
CREATE INDEX IF NOT EXISTS deals_contact_idx ON deals(contact_id);
