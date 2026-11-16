-- Verbindungsprotokoll: jede Anfrage, die den Server erreicht (aus dem Zugriffsprotokoll von Caddy),
-- auch wer nur die Anmeldeseite oder Dateien lädt. Ohne Abfrageteil der Adresse, ohne Cookies.
-- Aufbewahrung 90 Tage; wie die anderen Protokolle nur ergänzbar (Löschen nur im Aufbewahrungsvorgang).

CREATE TABLE connections (
  id           bigserial PRIMARY KEY,
  at           timestamptz NOT NULL,
  ip           text,
  country      text,
  method       text NOT NULL,
  host         text,
  path         text NOT NULL,
  status       integer NOT NULL,
  bytes        bigint NOT NULL DEFAULT 0,
  duration_ms  integer NOT NULL DEFAULT 0,
  user_agent   text,
  cf_ray       text
);
CREATE INDEX connections_at_idx ON connections(at);
CREATE INDEX connections_ip_idx ON connections(ip, at);
CREATE INDEX connections_status_idx ON connections(status, at);

CREATE TRIGGER connections_append_only BEFORE UPDATE OR DELETE ON connections
  FOR EACH ROW EXECUTE FUNCTION crm_append_only();

-- Sicherheitszentrale: Ereignisse je Adresse und je Person schnell finden (Detailansicht einer IP, Suche).
CREATE INDEX security_events_ip_idx ON security_events(ip, created_at);
CREATE INDEX security_events_user_idx ON security_events(user_id, created_at);
