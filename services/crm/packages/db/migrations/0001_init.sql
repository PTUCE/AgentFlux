-- AgentFluxCRM, Phase 1: Zugang, Sicherheit, Board.
-- Architektur Abschnitt 6. Protokolltabellen sind nur ergänzbar (Trigger am Ende).

-- ---------------------------------------------------------------- Zugang

CREATE TABLE users (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  email       text NOT NULL UNIQUE,
  role        text NOT NULL CHECK (role IN ('superadmin', 'admin', 'mitarbeit')),
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE invitations (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash  bytea NOT NULL UNIQUE,
  name        text NOT NULL,
  email       text NOT NULL,
  role        text NOT NULL CHECK (role IN ('superadmin', 'admin', 'mitarbeit')),
  bootstrap   boolean NOT NULL DEFAULT false,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  used_by     uuid REFERENCES users(id),
  created_by  uuid REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE passkeys (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES users(id),
  credential_id  text NOT NULL UNIQUE,
  public_key     bytea NOT NULL,
  counter        bigint NOT NULL DEFAULT 0,
  transports     text[] NOT NULL DEFAULT '{}',
  device_type    text NOT NULL CHECK (device_type IN ('singleDevice', 'multiDevice')),
  backed_up      boolean NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  last_used_at   timestamptz,
  blocked_at     timestamptz
);
CREATE INDEX passkeys_user_idx ON passkeys(user_id);

CREATE TABLE devices (
  id            text PRIMARY KEY,
  user_id       uuid REFERENCES users(id),
  name          text NOT NULL DEFAULT '',
  user_agent    text NOT NULL DEFAULT '',
  public_key    jsonb NOT NULL,
  fingerprint   text NOT NULL,
  status        text NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'blocked')),
  approved_by   uuid REFERENCES users(id),
  approved_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz,
  last_ip       text,
  last_country  text
);
CREATE INDEX devices_user_idx ON devices(user_id);

CREATE TABLE sessions (
  id_hash         bytea PRIMARY KEY,
  user_id         uuid NOT NULL REFERENCES users(id),
  device_id       text NOT NULL REFERENCES devices(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  last_active_at  timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL,
  reauth_at       timestamptz,
  ip              text,
  ended_at        timestamptz,
  end_reason      text
);
CREATE INDEX sessions_user_idx ON sessions(user_id);

CREATE TABLE server_keys (
  kid         text PRIMARY KEY,
  public_key  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  retired_at  timestamptz
);

CREATE TABLE app_releases (
  version      text PRIMARY KEY,
  sha256       text NOT NULL,
  signature    text NOT NULL,
  released_at  timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------- Board

CREATE TABLE stages (
  id        serial PRIMARY KEY,
  name      text NOT NULL UNIQUE,
  position  integer NOT NULL,
  kind      text NOT NULL CHECK (kind IN ('open', 'won', 'lost')),
  color     text NOT NULL DEFAULT '#64748b'
);

CREATE TABLE contacts (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name           text NOT NULL,
  email          text,
  email_norm     text,
  phone_enc      bytea,
  first_seen_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX contacts_email_idx ON contacts(email_norm);

CREATE TABLE deals (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  contact_id     uuid NOT NULL REFERENCES contacts(id),
  stage_id       integer NOT NULL REFERENCES stages(id),
  position       text NOT NULL,
  owner_id       uuid REFERENCES users(id),
  package        text CHECK (package IN ('klein', 'mittel', 'gross')),
  program        text,
  payment_state  text,
  budget_raw     text,
  budget_norm    text,
  concern_enc    bytea,
  source         text NOT NULL CHECK (source IN ('formular', 'email', 'hand')),
  flags          text[] NOT NULL DEFAULT '{}',
  version        integer NOT NULL DEFAULT 1,
  stage_since    timestamptz NOT NULL DEFAULT now(),
  closed_at      timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX deals_stage_idx ON deals(stage_id, position);

CREATE TABLE deal_notes (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  deal_id     uuid NOT NULL REFERENCES deals(id),
  author_id   uuid NOT NULL REFERENCES users(id),
  body_enc    bytea NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX deal_notes_deal_idx ON deal_notes(deal_id);

-- ---------------------------------------------------------------- Protokolle (nur ergänzbar)

CREATE TABLE events (
  id            bigserial PRIMARY KEY,
  deal_id       uuid REFERENCES deals(id),
  kind          text NOT NULL,
  from_stage    integer,
  to_stage      integer,
  actor_user    uuid REFERENCES users(id),
  actor_system  text,
  details       jsonb NOT NULL DEFAULT '{}',
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX events_deal_idx ON events(deal_id, created_at);

CREATE TABLE access_log (
  id          bigserial PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES users(id),
  device_id   text REFERENCES devices(id),
  deal_id     uuid REFERENCES deals(id),
  kind        text NOT NULL CHECK (kind IN ('geoeffnet', 'exportiert', 'suche')),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX access_log_user_idx ON access_log(user_id, created_at);

CREATE TABLE security_events (
  id          bigserial PRIMARY KEY,
  kind        text NOT NULL,
  severity    text NOT NULL CHECK (severity IN ('info', 'warn', 'high')),
  user_id     uuid REFERENCES users(id),
  device_id   text,
  ip          text,
  country     text,
  user_agent  text,
  details     jsonb NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now(),
  prev_hash   bytea NOT NULL,
  hash        bytea NOT NULL UNIQUE
);
CREATE INDEX security_events_time_idx ON security_events(created_at);
CREATE INDEX security_events_kind_idx ON security_events(kind, created_at);

CREATE TABLE alerts (
  id                 bigserial PRIMARY KEY,
  security_event_id  bigint REFERENCES security_events(id),
  severity           text NOT NULL CHECK (severity IN ('info', 'warn', 'high')),
  title              text NOT NULL,
  status             text NOT NULL DEFAULT 'offen' CHECK (status IN ('offen', 'gesehen', 'erledigt')),
  handled_by         uuid REFERENCES users(id),
  handled_at         timestamptz,
  note               text,
  created_at         timestamptz NOT NULL DEFAULT now()
);

-- Protokolle dürfen weder geändert noch gelöscht werden. Ausnahme: der eigene,
-- protokollierte Löschvorgang nach Ablauf der Aufbewahrungsfrist setzt
-- vorher "SET LOCAL crm.retention = 'on'" (Architektur 9.7 und 9.8).
CREATE FUNCTION crm_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('crm.retention', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Protokoll % ist nur ergänzbar', TG_TABLE_NAME;
END;
$$;

CREATE TRIGGER events_append_only BEFORE UPDATE OR DELETE ON events
  FOR EACH ROW EXECUTE FUNCTION crm_append_only();
CREATE TRIGGER access_log_append_only BEFORE UPDATE OR DELETE ON access_log
  FOR EACH ROW EXECUTE FUNCTION crm_append_only();
CREATE TRIGGER security_events_append_only BEFORE UPDATE OR DELETE ON security_events
  FOR EACH ROW EXECUTE FUNCTION crm_append_only();

-- ---------------------------------------------------------------- Startdaten

INSERT INTO stages (name, position, kind, color) VALUES
  ('Neue Anfrage', 1, 'open', '#0ea5e9'),
  ('Kennenlerngespräch gebucht', 2, 'open', '#6366f1'),
  ('Kennenlerngespräch geführt', 3, 'open', '#8b5cf6'),
  ('Angebot verschickt', 4, 'open', '#f59e0b'),
  ('Gewonnen / Auftrag bestätigt', 5, 'won', '#10b981'),
  ('Bezahlt', 6, 'won', '#059669'),
  ('Verloren', 7, 'lost', '#94a3b8');
