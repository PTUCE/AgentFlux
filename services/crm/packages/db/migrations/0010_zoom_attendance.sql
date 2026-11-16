-- Zoom (nur lesend): ob jemand ausser uns im Meeting eines Kennenlerngesprächs war.
-- attendance: erschienen | nicht_erschienen | unbekannt (Meeting bei Zoom nicht gefunden); null = noch nicht geprüft.
ALTER TABLE settings DROP CONSTRAINT IF EXISTS settings_section_check;
ALTER TABLE settings ADD CONSTRAINT settings_section_check CHECK (section IN ('imap', 'smtp', 'calendly', 'bexio', 'zoom', 'general'));

ALTER TABLE bookings ADD COLUMN IF NOT EXISTS attendance text CHECK (attendance IN ('erschienen', 'nicht_erschienen', 'unbekannt'));
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS attendance_checked_at timestamptz;
