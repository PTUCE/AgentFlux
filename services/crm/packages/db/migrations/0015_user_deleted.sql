-- Konten löschen (Architektur 9.6): Die Zeile bleibt, weil Verlauf und Sicherheitsprotokoll auf sie verweisen.
-- Ein gelöschtes Konto ist inaktiv, ohne Passkeys, seine Geräte sind gesperrt und die E-Mail-Adresse ist frei.
ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
