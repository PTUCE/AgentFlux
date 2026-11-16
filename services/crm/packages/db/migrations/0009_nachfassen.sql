-- Neue Spalte „Nachfassen“ zwischen „Angebot verschickt“ und „Gewonnen“: offene Karten ohne Reaktion seit der
-- eingestellten Frist (followUpDays). Die folgenden Spalten rücken um eins nach hinten.
UPDATE stages SET position = position + 1 WHERE position >= 5 AND name <> 'Nachfassen';
INSERT INTO stages (name, position, kind, color) VALUES ('Nachfassen', 5, 'open', '#e11d48') ON CONFLICT (name) DO NOTHING;
