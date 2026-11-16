-- Zwei neue Spalten (Architektur 4.5, seit 2.12.2026):
--   „Nicht erschienen“ nach „Kennenlerngespräch gebucht“: nicht zum Kennenlerngespräch erschienen; bucht sie neu,
--   geht die Karte von selbst nach „Kennenlerngespräch gebucht“.
--   „Nachgefasst“ nach „Nachfassen“: nachgefragt (Mail von uns oder automatische Erinnerung), sie ist dran.
-- Neue Reihenfolge: 1 Neue Anfrage, 2 gebucht, 3 Nicht erschienen, 4 geführt, 5 Angebot, 6 Nachfassen,
-- 7 Nachgefasst, 8 Gewonnen, 9 Bezahlt, 10 Verloren.
UPDATE stages SET position = position + 1 WHERE position >= 3;
INSERT INTO stages (name, position, kind, color) VALUES ('Nicht erschienen', 3, 'open', '#b23a48') ON CONFLICT (name) DO NOTHING;
UPDATE stages SET position = position + 1 WHERE position >= 7 AND name <> 'Nachgefasst';
INSERT INTO stages (name, position, kind, color) VALUES ('Nachgefasst', 7, 'open', '#8a6d3b') ON CONFLICT (name) DO NOTHING;

-- Bestehende Karten in „Nachfassen“ in die passende neue Spalte: mit der Markierung „nicht erschienen“ nach
-- „Nicht erschienen“, mit „nachgefasst“ nach „Nachgefasst“. „In Spalte seit“ bleibt (Zeitpunkt des Ereignisses).
CREATE TEMP TABLE neue_spalte ON COMMIT DROP AS
  SELECT d.id,
         d.stage_id AS von,
         CASE WHEN 'nicht erschienen' = ANY (d.flags) THEN (SELECT id FROM stages WHERE position = 3)
              ELSE (SELECT id FROM stages WHERE position = 7) END AS nach
  FROM deals d
  WHERE d.stage_id = (SELECT id FROM stages WHERE position = 6)
    AND ('nicht erschienen' = ANY (d.flags) OR 'nachgefasst' = ANY (d.flags));
UPDATE deals d
  SET stage_id = n.nach,
      version = d.version + 1,
      updated_at = now(),
      position = 'a' || LEAST(9, (SELECT count(*) FROM neue_spalte n2 WHERE n2.nach = n.nach AND n2.id < n.id))
  FROM neue_spalte n
  WHERE d.id = n.id;
INSERT INTO events (deal_id, kind, from_stage, to_stage, actor_system, details)
  SELECT id, 'verschoben', von, nach, 'abgleich', '{"signal": "neue_spalte"}'::jsonb FROM neue_spalte;
