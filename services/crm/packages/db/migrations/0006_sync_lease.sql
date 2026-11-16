-- Abgleich robuster machen (Architektur 4.1 und 4.11).

-- Sperre je Quelle: Nie verarbeiten zwei Läufe dieselbe Quelle gleichzeitig, auch nicht ein Befehl auf der
-- Kommandozeile (sync:run, sync:probe, sync:import) und der Abgleich im Server. Wer die Sperre hat, steht in
-- lease_owner; sie verfällt von selbst nach 15 Minuten (z. B. nach einem Absturz) und wird bei langen Läufen verlängert.
ALTER TABLE source_state ADD COLUMN lease_until timestamptz;
ALTER TABLE source_state ADD COLUMN lease_owner text;

-- Ergebnis der Absenderprüfung je Mail (Architektur 4.2): geschützte Domain und woran bestätigt, z. B.
-- 'eigen:cyon', 'calendly:dmarc', 'eigen:ungeprueft'. Leer bei gewöhnlichen Absendern (keine Prüfung nötig).
ALTER TABLE emails ADD COLUMN sender_check text
  CHECK (sender_check IS NULL OR sender_check ~ '^(eigen|calendly|zoom):(dmarc|cyon|gesendet|ungeprueft)$');
