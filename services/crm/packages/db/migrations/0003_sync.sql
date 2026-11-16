-- Phase 2: automatischer Abgleich mit Lese-Postfach, Calendly und Bexio (Architektur 4 und 6).
-- Alle Schnittstellen werden nur gelesen. Inhalte (Namen, Betreffe, Texte) liegen nur verschlüsselt
-- in den *_enc-Spalten (Feldschlüssel); im Klartext stehen nur Kennungen, Zeitpunkte und Zustände.

-- Herkunft einer Karte: auch Calendly und Bexio können Karten anlegen
ALTER TABLE deals DROP CONSTRAINT IF EXISTS deals_source_check;
ALTER TABLE deals ADD CONSTRAINT deals_source_check CHECK (source IN ('formular', 'email', 'hand', 'calendly', 'bexio'));

-- Fortschritt je Quelle (z. B. letzte IMAP-UID), Lebenszeichen und letzter Fehler
CREATE TABLE source_state (
  source        text PRIMARY KEY,
  cursor        jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_ok_at    timestamptz,
  last_run_at   timestamptz,
  last_error    text,
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- Jede verarbeitete Mail genau einmal (über die Message-ID); das Original wird nicht gespeichert
CREATE TABLE emails (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id    text NOT NULL UNIQUE,
  folder        text NOT NULL,
  uid           bigint,
  direction     text NOT NULL CHECK (direction IN ('ein', 'aus')),
  received_at   timestamptz NOT NULL,
  kind          text NOT NULL,
  status        text NOT NULL CHECK (status IN ('verarbeitet', 'eingangskorb', 'ignoriert')),
  deal_id       uuid REFERENCES deals(id),
  data_enc      bytea,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX emails_deal_idx ON emails(deal_id);

-- Calendly-Termine
CREATE TABLE bookings (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  calendly_uri        text NOT NULL UNIQUE,
  kind                text NOT NULL CHECK (kind IN ('kennenlernen', 'coaching', 'andere')),
  start_at            timestamptz NOT NULL,
  end_at              timestamptz,
  status              text NOT NULL CHECK (status IN ('gebucht', 'abgesagt', 'nicht_erschienen')),
  invitee_email_norm  text,
  meeting_id          text,
  deal_id             uuid REFERENCES deals(id),
  data_enc            bytea,
  seen_past           boolean NOT NULL DEFAULT false,
  updated_at          timestamptz NOT NULL DEFAULT now(),
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX bookings_email_idx ON bookings(invitee_email_norm);
CREATE INDEX bookings_meeting_idx ON bookings(meeting_id);

-- Bexio-Rechnungen
CREATE TABLE invoices (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bexio_id       bigint NOT NULL UNIQUE,
  document_nr    text NOT NULL,
  number_key     text NOT NULL,
  contact_email_norm text,
  name_key       text,
  status         text NOT NULL,
  currency       text,
  total          numeric(12, 2),
  paid           numeric(12, 2) NOT NULL DEFAULT 0,
  program        text,
  issued_at      date,
  deal_id        uuid REFERENCES deals(id),
  match_via      text CHECK (match_via IN ('rechnungsnummer', 'email', 'name_datum', 'hand')),
  data_enc       bytea,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX invoices_number_idx ON invoices(number_key);
CREATE INDEX invoices_deal_idx ON invoices(deal_id);

-- Hinweise aus den Einzahlungsscheinen einer Zusage-Mail, je Karte: Rechnungsnummer („nr:634“)
-- oder Initiale und Nachname aus dem Dateinamen („name:a|muster“), dazu das Datum der Mail.
CREATE TABLE deal_invoice_refs (
  deal_id      uuid NOT NULL REFERENCES deals(id),
  ref_key      text NOT NULL,
  mail_date    date NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (deal_id, ref_key)
);
CREATE INDEX deal_invoice_refs_key_idx ON deal_invoice_refs(ref_key);

-- Eingangskorb: was sich nicht sicher zuordnen lässt (Architektur 4.6)
CREATE TABLE inbox_items (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source         text NOT NULL CHECK (source IN ('email', 'calendly', 'bexio')),
  ref            text NOT NULL,
  reason         text NOT NULL,
  status         text NOT NULL DEFAULT 'offen' CHECK (status IN ('offen', 'erledigt', 'ignoriert')),
  data_enc       bytea,
  deal_id        uuid REFERENCES deals(id),
  resolved_by    uuid REFERENCES users(id),
  resolved_at    timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source, ref)
);
CREATE INDEX inbox_open_idx ON inbox_items(status, created_at);

-- Weitere E-Mail-Adressen einer Person (z. B. nach Zuordnung aus dem Eingangskorb)
CREATE TABLE contact_emails (
  contact_id   uuid NOT NULL REFERENCES contacts(id),
  email_norm   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (contact_id, email_norm)
);
CREATE INDEX contact_emails_email_idx ON contact_emails(email_norm);
