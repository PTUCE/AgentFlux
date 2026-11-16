-- Kennenlerngespräch per Mail abgesagt (nicht in Calendly storniert): eigener Wert, damit es nie als
-- „nicht erschienen“ zählt.
ALTER TABLE bookings DROP CONSTRAINT IF EXISTS bookings_attendance_check;
ALTER TABLE bookings ADD CONSTRAINT bookings_attendance_check CHECK (attendance IN ('erschienen', 'nicht_erschienen', 'unbekannt', 'abgesagt'));
