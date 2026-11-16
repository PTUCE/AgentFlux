/** Konten: Personen mit Zugang zum Tool anlegen und verwalten, nur für Superadmins. */
import { useEffect, useRef, useState, type FormEvent, type ReactNode, type RefObject } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiError, call, errorText, withReauth, type SessionUser } from "../lib/api";
import { Avatar, Icon, type IconName } from "../components/Icon";
import "../accounts.css";

type Role = "superadmin" | "admin" | "mitarbeit";

interface Account {
  id: string;
  name: string;
  email: string;
  role: Role;
  active: boolean;
  createdAt: string;
  devices: { approved: number; pending: number };
  passkeys: number;
  lastLoginAt: string | null;
  lastLoginCountry: string | null;
  activeSessions: number;
}

interface DeviceRow {
  id: string;
  user: string | null;
  name: string;
  fingerprint: string;
  status: "pending" | "approved" | "rejected" | "blocked";
  createdAt: string;
  lastIp: string | null;
  lastCountry: string | null;
}

interface Invitation {
  id: string;
  name: string;
  email: string;
  role: Role;
  expiresAt: string;
  createdAt: string;
}

interface AccountEvent {
  id: number;
  kind: string;
  severity: string;
  actor: string | null;
  ip: string | null;
  country: string | null;
  details: Record<string, unknown>;
  createdAt: string;
}

interface AccountDetail {
  user: { id: string; name: string; email: string; role: Role; active: boolean; createdAt: string };
  devices: { id: string; name: string; status: string; fingerprint: string; createdAt: string; lastSeenAt: string | null; lastIp: string | null; lastCountry: string | null }[];
  passkeys: { id: string; createdAt: string; lastUsedAt: string | null; deviceType: "singleDevice" | "multiDevice"; blocked: boolean }[];
  sessions: { device: string | null; createdAt: string; lastSeenAt: string; ip: string | null }[];
  events: AccountEvent[];
}

const MAX_SUPERADMINS = 2;

const ROLES: { value: Role; label: string; text: string }[] = [
  { value: "mitarbeit", label: "Mitarbeit", text: "Board sehen und bearbeiten, Karten öffnen, Notizen schreiben." },
  { value: "admin", label: "Admin", text: "Zusätzlich Eingangskorb, Spalten und Regeln verwalten." },
  { value: "superadmin", label: "Superadmin", text: "Zusätzlich Konten, Geräte, Sicherheitszentrale und Einstellungen. Höchstens zwei." },
];
const ROLE_TEXT: Record<string, string> = { superadmin: "Superadmin", admin: "Admin", mitarbeit: "Mitarbeit" };
// Nicht "brand": Diese Klasse ist in styles.css schon das Logo der Seitenleiste (display: flex).
const ROLE_CHIP: Record<string, string> = { superadmin: "acc-super", admin: "petrol", mitarbeit: "" };

const DEVICE_STATUS: Record<string, { text: string; chip: string }> = {
  pending: { text: "wartet", chip: "warn" },
  approved: { text: "freigegeben", chip: "ok" },
  rejected: { text: "abgelehnt", chip: "" },
  blocked: { text: "gesperrt", chip: "danger" },
};

const EVENT_TEXT: Record<string, string> = {
  "login.ok": "Angemeldet",
  "login.failed": "Anmeldung fehlgeschlagen",
  "login.new_country": "Anmeldung aus neuem Land",
  "login.superadmin": "Anmeldung als Superadmin",
  logout: "Abgemeldet",
  "reauth.ok": "Mit Passkey bestätigt",
  "reauth.failed": "Bestätigung fehlgeschlagen",
  "account.locked": "Konto vorübergehend gesperrt",
  "invite.created": "Einladung erstellt",
  "invite.used": "Einladung eingelöst",
  "invite.revoked": "Einladung widerrufen",
  "device.pending": "Neues Gerät wartet auf Freigabe",
  "device.bootstrap": "Erstes Gerät eingerichtet",
  "device.approved": "Gerät freigegeben",
  "device.rejected": "Gerät abgelehnt",
  "device.blocked": "Gerät gesperrt",
  "device.foreign_user": "Gerät einer anderen Person verwendet",
  "user.role_changed": "Rolle geändert",
  "user.activated": "Konto aktiviert",
  "user.deactivated": "Konto deaktiviert",
  "user.deleted": "Konto gelöscht",
  "session.ended_by_admin": "Sitzung beendet",
  "access.forbidden": "Zugriff ohne Rechte versucht",
  "passkey.counter_regression": "Passkey möglicherweise kopiert",
};

/** Meldungen zu Fehlern, die nur auf dieser Seite vorkommen; sonst die allgemeinen. */
const ERRORS: Record<string, string> = {
  max_two_superadmins: "Es gibt schon zwei Superadmins. Offene Superadmin-Einladungen zählen mit.",
  cannot_change_own_role: "Die eigene Rolle lässt sich nicht ändern.",
  cannot_deactivate_self: "Das eigene Konto lässt sich nicht deaktivieren.",
  cannot_delete_self: "Das eigene Konto lässt sich nicht löschen.",
  last_superadmin: "Mindestens ein aktiver Superadmin muss bleiben.",
  superadmin_needs_device_bound_passkey: "Superadmin geht nur mit einem fest an das Gerät gebundenen Passkey (z. B. Windows Hello). Diese Person hat keinen.",
  user_exists: "Für diese Adresse gibt es schon ein Konto.",
  invitation_exists: "Für diese Adresse gibt es schon eine offene Einladung. Zuerst widerrufen.",
  not_found: "Nicht mehr vorhanden. Die Liste ist aktualisiert.",
};
const messageOf = (err: unknown) => (err instanceof ApiError && ERRORS[err.code]) || errorText(err);

const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString("de-CH", { dateStyle: "short", timeStyle: "short" }) : "–");

/** Verbleibende Zeit bis zum Ablauf, grob. */
function remaining(iso: string) {
  const min = Math.max(0, Math.round((new Date(iso).getTime() - Date.now()) / 60_000));
  return min >= 60 ? `noch ${Math.floor(min / 60)} Std.` : `noch ${min} Min.`;
}

export function Accounts({ user }: { user: SessionUser }) {
  const qc = useQueryClient();
  const { data, error, isLoading } = useQuery({
    queryKey: ["admin", "accounts"],
    queryFn: () => withReauth(() => call<{ users: Account[]; openInvitations: Invitation[] }>("admin.users.list")),
    retry: false,
  });
  // Geräte, die nach einer Einladung oder Anmeldung auf ein neues Gerät auf Freigabe warten
  const devices = useQuery({
    queryKey: ["admin", "devices-pending"],
    queryFn: () => withReauth(() => call<DeviceRow[]>("admin.devices.list")),
    retry: false,
  });
  const pendingDevices = (devices.data ?? []).filter((d) => d.status === "pending");
  const [creating, setCreating] = useState(false);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setMsg("");
    try {
      await withReauth(fn);
    } catch (err) {
      setMsg(messageOf(err));
    } finally {
      setBusy(false);
      await qc.invalidateQueries({ queryKey: ["admin"] });
    }
  };

  const changeRole = (a: Account, role: Role) => {
    if (role === a.role) return;
    if (!confirm(`Rolle von ${a.name} ändern: ${ROLE_TEXT[a.role]} → ${ROLE_TEXT[role]}?\n\n${a.name} wird abgemeldet und meldet sich mit der neuen Rolle neu an.`)) return;
    void run(() => call("admin.users.setRole", { userId: a.id, role }));
  };
  const toggleActive = (a: Account) => {
    const text = a.active
      ? `${a.name} deaktivieren?\n\nAlle Sitzungen enden sofort. Anmelden ist danach nicht mehr möglich.`
      : `${a.name} wieder aktivieren?`;
    if (!confirm(text)) return;
    void run(() => call("admin.users.setActive", { userId: a.id, active: !a.active }));
  };
  const remove = (a: Account) => {
    if (
      !confirm(
        `Konto von ${a.name} (${a.email}) endgültig löschen?

` +
          "Die Passkeys werden gelöscht, die Geräte gesperrt, alle Sitzungen enden. Die E-Mail-Adresse wird frei: " +
          `${a.name} lässt sich danach neu einladen.

Im Verlauf und im Sicherheitsprotokoll bleibt der Name stehen. ` +
          "Das lässt sich nicht rückgängig machen.",
      )
    )
      return;
    void run(() => call("admin.users.delete", { userId: a.id }));
  };
  const decideDevice = (d: DeviceRow, status: "approved" | "rejected") => {
    const verb = status === "approved" ? "freigeben" : "ablehnen";
    if (!confirm(`Gerät «${d.name || "ohne Namen"}» von ${d.user ?? "?"} ${verb}?

Gerätecode: ${d.fingerprint}

Vorher mit dem Code vergleichen, den das neue Gerät anzeigt.`)) return;
    void run(() => call("admin.devices.setStatus", { deviceId: d.id, status }));
  };
  const revoke = (i: Invitation) => {
    if (!confirm(`Einladung für ${i.name} widerrufen?\n\nDer Link gilt danach nicht mehr.`)) return;
    void run(() => call("admin.invitations.revoke", { id: i.id }));
  };

  const users = data?.users ?? [];
  const invitations = data?.openInvitations ?? [];
  const activeSuperadmins = users.filter((u) => u.role === "superadmin" && u.active).length;
  const invitedSuperadmins = invitations.filter((i) => i.role === "superadmin").length;
  const superadminFull = activeSuperadmins + invitedSuperadmins >= MAX_SUPERADMINS;
  const names = new Map(users.map((u) => [u.id, u.name]));

  return (
    <>
      <header className="page-head">
        <div>
          <div className="eyebrow">Nur für Superadmins</div>
          <h1>Konten</h1>
          <p>Wer das Tool nutzen darf. Neue Konten entstehen per Einladung; die Person richtet den Passkey auf ihrem eigenen Gerät ein.</p>
        </div>
        <div className="page-actions">
          <button className="btn btn-primary" onClick={() => setCreating(true)} disabled={!data}>
            <Icon name="plus" />
            Neues Konto
          </button>
        </div>
      </header>

      <div className="page-body stack">
        {msg && (
          <div className="banner danger acc-banner" role="alert">
            <Icon name="alert" />
            {msg}
          </div>
        )}
        {!data ? (
          error ? (
            <div className="banner danger acc-banner"><Icon name="alert" />{messageOf(error)}</div>
          ) : (
            isLoading && <div className="loading"><span className="spinner" />Wird geladen …</div>
          )
        ) : (
          <>
            {pendingDevices.length > 0 && (
              <section className="section acc-pending" aria-labelledby="acc-pending-title">
                <div className="section-head">
                  <Icon name="device" size={16} />
                  <h3 id="acc-pending-title">Warten auf Freigabe</h3>
                  <span className="aside">{pendingDevices.length}</span>
                </div>
                <ul className="acc-pending-list">
                  {pendingDevices.map((d) => (
                    <li key={d.id}>
                      <span className="acc-pending-who">
                        <Avatar name={d.user ?? "?"} size={30} />
                        <span>
                          <strong>{d.user ?? "Unbekannt"}</strong>
                          <span className="muted small">{d.name || "Gerät ohne Namen"} · seit {fmt(d.createdAt)}{d.lastCountry ? ` · ${d.lastCountry}` : ""}</span>
                        </span>
                      </span>
                      <span className="acc-pending-code" title="Gerätecode: muss mit der Anzeige auf dem neuen Gerät übereinstimmen">
                        <span className="muted small">Gerätecode</span>
                        <code>{d.fingerprint}</code>
                      </span>
                      <span className="acc-pending-actions">
                        <button className="btn btn-sm" onClick={() => decideDevice(d, "rejected")} disabled={busy}>Ablehnen</button>
                        <button className="btn btn-sm btn-primary" onClick={() => decideDevice(d, "approved")} disabled={busy}>
                          <Icon name="check" size={14} />
                          Freigeben
                        </button>
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            )}
            <section aria-labelledby="acc-users">
              <div className="acc-head">
                <h2 id="acc-users">Konten <span className="acc-count">{users.length}</span></h2>
                <span className="acc-aside">
                  Superadmins: {activeSuperadmins} von {MAX_SUPERADMINS}
                  {invitedSuperadmins > 0 && `, ${invitedSuperadmins} eingeladen`}
                </span>
              </div>
              <div className="table-wrap acc-wrap">
                <table className="acc-table">
                  <thead>
                    <tr>
                      <th>Person</th>
                      <th>Rolle</th>
                      <th>Status</th>
                      <th>Geräte</th>
                      <th>Letzte Anmeldung</th>
                      <th><span className="acc-sr">Aktionen</span></th>
                    </tr>
                  </thead>
                  <tbody>
                    {users.map((a) => {
                      const self = a.id === user.id;
                      return (
                        <tr key={a.id} className={a.active ? undefined : "acc-inactive"}>
                          <td className="acc-person">
                            <div className="acc-who">
                              <Avatar name={a.name} size={32} />
                              <div className="acc-who-text">
                                <div className="acc-name-line">
                                  <button type="button" className="acc-name-btn" onClick={() => setDetailId(a.id)}>{a.name}</button>
                                  {self && <span className="chip outline">eigenes Konto</span>}
                                </div>
                                <span className="acc-email">{a.email}</span>
                              </div>
                            </div>
                          </td>
                          <td data-label="Rolle"><span className={`chip ${ROLE_CHIP[a.role] ?? ""}`}>{ROLE_TEXT[a.role] ?? a.role}</span></td>
                          <td data-label="Status">
                            <div className="acc-stack">
                              <span className={`chip ${a.active ? "ok" : ""}`}>{a.active ? "aktiv" : "deaktiviert"}</span>
                              {a.activeSessions > 0 && <span className="muted small">{a.activeSessions === 1 ? "1 Sitzung" : `${a.activeSessions} Sitzungen`}</span>}
                            </div>
                          </td>
                          <td data-label="Geräte">
                            <div className="acc-stack">
                              <span className="acc-nowrap">{a.devices.approved} freigegeben</span>
                              {a.devices.pending > 0 && (
                                <span className="chip warn" title="Freigabe in der Sicherheitszentrale unter Geräte">
                                  {a.devices.pending} wartet
                                </span>
                              )}
                            </div>
                          </td>
                          <td data-label="Letzte Anmeldung">
                            {a.lastLoginAt ? (
                              <div className="acc-stack">
                                <span className="acc-nowrap">{fmt(a.lastLoginAt)}</span>
                                {a.lastLoginCountry && <span className="muted small">{a.lastLoginCountry}</span>}
                              </div>
                            ) : (
                              <span className="muted">noch nie</span>
                            )}
                          </td>
                          <td className="acc-actions-cell">
                            <div className="acc-actions">
                              <select
                                className="input acc-select"
                                value={a.role}
                                onChange={(e) => changeRole(a, e.target.value as Role)}
                                disabled={self || busy}
                                aria-label={`Rolle von ${a.name} ändern`}
                                title={self ? "Die eigene Rolle lässt sich nicht ändern." : "Rolle ändern"}
                              >
                                {ROLES.map((r) => (
                                  <option key={r.value} value={r.value}>{r.label}</option>
                                ))}
                              </select>
                              <button
                                className={`btn btn-sm${a.active ? " btn-danger" : ""}`}
                                onClick={() => toggleActive(a)}
                                disabled={self || busy}
                                aria-label={`${a.name} ${a.active ? "deaktivieren" : "aktivieren"}`}
                              >
                                {a.active ? "Deaktivieren" : "Aktivieren"}
                              </button>
                              <button
                                className="btn btn-sm btn-danger icon-btn"
                                onClick={() => remove(a)}
                                disabled={self || busy}
                                aria-label={`Konto von ${a.name} löschen`}
                                title={self ? "Das eigene Konto lässt sich nicht löschen." : "Konto löschen"}
                              >
                                <Icon name="trash" size={16} />
                              </button>
                              <button className="btn btn-sm icon-btn" onClick={() => setDetailId(a.id)} aria-label={`Details zu ${a.name}`} title="Details">
                                <Icon name="chevron" size={16} />
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>

            <section aria-labelledby="acc-invites">
              <div className="acc-head">
                <h2 id="acc-invites">Offene Einladungen <span className="acc-count">{invitations.length}</span></h2>
              </div>
              <div className="table-wrap acc-wrap">
                {invitations.length === 0 ? (
                  <div className="acc-empty"><Icon name="mail" size={18} />Keine offenen Einladungen.</div>
                ) : (
                  <table className="acc-table">
                    <thead>
                      <tr>
                        <th>Person</th>
                        <th>Rolle</th>
                        <th>Gültig bis</th>
                        <th>Erstellt</th>
                        <th><span className="acc-sr">Aktionen</span></th>
                      </tr>
                    </thead>
                    <tbody>
                      {invitations.map((i) => (
                        <tr key={i.id}>
                          <td className="acc-person">
                            <div className="acc-who">
                              <Avatar name={i.name} size={32} />
                              <div className="acc-who-text">
                                <div className="acc-name-line"><span className="acc-name">{i.name}</span></div>
                                <span className="acc-email">{i.email}</span>
                              </div>
                            </div>
                          </td>
                          <td data-label="Rolle"><span className={`chip ${ROLE_CHIP[i.role] ?? ""}`}>{ROLE_TEXT[i.role] ?? i.role}</span></td>
                          <td data-label="Gültig bis">
                            <div className="acc-stack">
                              <span className="acc-nowrap">{fmt(i.expiresAt)}</span>
                              <span className="muted small">{remaining(i.expiresAt)}</span>
                            </div>
                          </td>
                          <td data-label="Erstellt"><span className="acc-nowrap">{fmt(i.createdAt)}</span></td>
                          <td className="acc-actions-cell">
                            <div className="acc-actions">
                              <button className="btn btn-sm btn-danger" onClick={() => revoke(i)} disabled={busy} aria-label={`Einladung für ${i.name} widerrufen`}>
                                <Icon name="x" size={15} />
                                Widerrufen
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </section>
          </>
        )}
      </div>

      {creating && <NewAccountDialog superadminFull={superadminFull} onClose={() => setCreating(false)} />}
      {detailId && <AccountPanel id={detailId} names={names} onClose={() => setDetailId(null)} />}
    </>
  );
}

/**
 * Dialogverhalten: Fokus beim Öffnen hinein (auf [data-autofocus] oder den Dialog), Tab bleibt im Dialog,
 * Escape schliesst, danach Fokus zurück auf das auslösende Element.
 */
function useDialog(ref: RefObject<HTMLElement | null>, onClose: () => void) {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const root = ref.current;
    (root?.querySelector<HTMLElement>("[data-autofocus]") ?? root)?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close.current();
        return;
      }
      if (e.key !== "Tab" || !ref.current) return;
      const items = [...ref.current.querySelectorAll<HTMLElement>("a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])")];
      const first = items[0];
      const last = items[items.length - 1];
      if (!first || !last) return;
      if (e.shiftKey && (document.activeElement === first || document.activeElement === ref.current)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (document.activeElement === last || !ref.current.contains(document.activeElement))) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      opener?.focus();
    };
  }, [ref]);
}

function NewAccountDialog({ superadminFull, onClose }: { superadminFull: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const ref = useRef<HTMLFormElement>(null);
  const [form, setForm] = useState<{ name: string; email: string; role: Role }>({ name: "", email: "", role: "mitarbeit" });
  const [result, setResult] = useState<{ name: string; email: string; link: string } | null>(null);
  const [mail, setMail] = useState<{ state: "" | "busy" | "sent" | "error"; text: string }>({ state: "", text: "" });
  const [copied, setCopied] = useState<"" | "ok" | "failed">("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useDialog(ref, onClose);

  // Beim Wechsel zwischen Formular und Link den Fokus mitnehmen (Kopieren-Knopf bzw. Namensfeld).
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>("[data-autofocus]")?.focus();
  }, [result]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const name = form.name.trim();
      const email = form.email.trim();
      const r = await withReauth(() => call<{ link: string }>("admin.users.invite", { name, email, role: form.role }));
      setResult({ name, email, link: r.link });
      setCopied("");
      setMail({ state: "", text: "" });
      setForm({ name: "", email: "", role: "mitarbeit" });
      await qc.invalidateQueries({ queryKey: ["admin"] });
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  };

  // Link per Mail über den eingerichteten Mailversand; der Server schickt ihn nur an die Adresse der Einladung.
  const sendMail = async () => {
    if (!result) return;
    setMail({ state: "busy", text: "" });
    try {
      const token = result.link.split("/#/einladung/")[1] ?? "";
      const r = await withReauth(() => call<{ to: string }>("admin.invitations.sendEmail", { token }));
      setMail({ state: "sent", text: `Gesendet an ${r.to}.` });
    } catch (err) {
      setMail({ state: "error", text: messageOf(err) });
    }
  };

  const copy = async () => {
    if (!result) return;
    try {
      await navigator.clipboard.writeText(result.link);
      setCopied("ok");
    } catch {
      setCopied("failed");
    }
  };

  return (
    // Solange der Link sichtbar ist, schliesst ein Klick daneben nicht: Er wird nur jetzt angezeigt.
    <div className="overlay center" onMouseDown={(e) => e.target === e.currentTarget && !result && onClose()}>
      <form ref={ref} className="modal" role="dialog" aria-modal="true" aria-labelledby="acc-new-title" tabIndex={-1} onSubmit={submit}>
        <header className="panel-head">
          <div className="panel-title">
            <h2 id="acc-new-title">Neues Konto</h2>
            <div className="panel-meta">Die Person erhält einen Einladungslink und richtet den Passkey auf ihrem eigenen Gerät ein. Das Gerät wartet danach auf Freigabe.</div>
          </div>
          <button type="button" className="btn btn-ghost icon-btn" onClick={onClose} aria-label="Schliessen"><Icon name="x" /></button>
        </header>

        {result ? (
          <div className="panel-body">
            <div className="banner ok acc-banner" role="status"><Icon name="check" />Einladung für {result.name} erstellt.</div>
            <div className="link-box acc-link">
              <code>{result.link}</code>
              <button type="button" className="btn btn-sm" onClick={copy} data-autofocus>
                <Icon name={copied === "ok" ? "check" : "copy"} size={15} />
                {copied === "ok" ? "Kopiert" : "Kopieren"}
              </button>
            </div>
            {copied === "failed" && <p className="error small" role="alert">Kopieren nicht möglich. Link markieren und von Hand kopieren.</p>}
            <div className="acc-mail">
              <button type="button" className="btn btn-sm" onClick={sendMail} disabled={mail.state === "busy" || mail.state === "sent"}>
                <Icon name={mail.state === "sent" ? "check" : "send"} size={15} />
                {mail.state === "busy" ? "Wird gesendet …" : mail.state === "sent" ? "Gesendet" : `Per E-Mail an ${result.email} senden`}
              </button>
              {mail.text && <span className={mail.state === "error" ? "error small" : "muted small"} role={mail.state === "error" ? "alert" : "status"}>{mail.text}</span>}
            </div>
            <p className="acc-hint"><Icon name="alert" size={16} />24 Stunden gültig, nur einmal verwendbar, wird nur jetzt angezeigt. Das neue Gerät muss danach in der Sicherheitszentrale freigegeben werden.</p>
          </div>
        ) : (
          <div className="panel-body">
            <div className="form-grid">
              <label className="field">
                <span>Name</span>
                <input className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required maxLength={120} autoComplete="off" data-autofocus />
              </label>
              <label className="field">
                <span>E-Mail</span>
                <input className="input" type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} required maxLength={200} autoComplete="off" />
              </label>
            </div>
            <fieldset className="acc-roles">
              <legend>Rolle</legend>
              {ROLES.map((r) => {
                const blocked = r.value === "superadmin" && superadminFull;
                return (
                  <label key={r.value} className={`acc-role${blocked ? " disabled" : ""}`}>
                    <input type="radio" name="role" value={r.value} checked={form.role === r.value} disabled={blocked} onChange={() => setForm({ ...form, role: r.value })} />
                    <span className="acc-role-text">
                      <strong>{r.label}</strong>
                      <span>{blocked ? "Schon zwei Superadmins (offene Einladungen zählen mit)." : r.text}</span>
                    </span>
                  </label>
                );
              })}
            </fieldset>
            {form.role === "superadmin" && (
              <p className="acc-hint"><Icon name="key" size={16} />Nur mit einem fest an das Gerät gebundenen Passkey, z. B. Windows Hello. Synchronisierte Passkeys gehen nicht.</p>
            )}
            {error && <div className="banner danger acc-banner" role="alert"><Icon name="alert" />{error}</div>}
          </div>
        )}

        <footer className="panel-foot">
          <span className="spacer" />
          {result ? (
            <>
              <button type="button" className="btn" onClick={() => setResult(null)}>Weiteres Konto</button>
              <button type="button" className="btn btn-primary" onClick={onClose}>Fertig</button>
            </>
          ) : (
            <>
              <button type="button" className="btn" onClick={onClose}>Abbrechen</button>
              <button type="submit" className="btn btn-primary" disabled={busy || !form.name.trim() || !form.email.trim()}>
                <Icon name="send" size={16} />
                {busy ? "Erstellt …" : "Einladung erstellen"}
              </button>
            </>
          )}
        </footer>
      </form>
    </div>
  );
}

function PanelSection({ title, icon, count, children }: { title: string; icon: IconName; count: number; children: ReactNode }) {
  return (
    <section className="section">
      <div className="section-head">
        <Icon name={icon} size={16} />
        <h3>{title}</h3>
        <span className="aside">{count}</span>
      </div>
      {children}
    </section>
  );
}

function eventText(e: AccountEvent) {
  const base = EVENT_TEXT[e.kind] ?? e.kind;
  const { from, to } = e.details;
  if (e.kind === "user.role_changed" && typeof from === "string" && typeof to === "string") {
    return `${base}: ${ROLE_TEXT[from] ?? from} → ${ROLE_TEXT[to] ?? to}`;
  }
  return base;
}

/** Zusatzzeile: wer es ausgelöst hat oder für wen, Land und Adresse. */
function eventSub(e: AccountEvent, userId: string, names: Map<string, string>) {
  const target = typeof e.details.targetUser === "string" ? e.details.targetUser : null;
  return [
    e.actor ? `durch ${e.actor}` : null,
    !e.actor && target && target !== userId ? `für ${names.get(target) ?? "andere Person"}` : null,
    [e.country, e.ip].filter(Boolean).join(" ") || null,
  ]
    .filter(Boolean)
    .join(" · ");
}

function AccountPanel({ id, names, onClose }: { id: string; names: Map<string, string>; onClose: () => void }) {
  const ref = useRef<HTMLElement>(null);
  useDialog(ref, onClose);
  const { data, error } = useQuery({
    queryKey: ["admin", "account", id],
    queryFn: () => withReauth(() => call<AccountDetail>("admin.users.detail", { userId: id })),
    retry: false,
  });
  const title = data?.user.name ?? names.get(id) ?? "Konto";

  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <aside ref={ref} className="panel" role="dialog" aria-modal="true" aria-labelledby="acc-panel-title" tabIndex={-1}>
        <header className="panel-head">
          <Avatar name={title} size={44} />
          <div className="panel-title">
            <h2 id="acc-panel-title">{title}</h2>
            {data && (
              <div className="panel-meta">
                <span className={`chip ${ROLE_CHIP[data.user.role] ?? ""}`}>{ROLE_TEXT[data.user.role] ?? data.user.role}</span>
                <span className={`chip ${data.user.active ? "ok" : ""}`}>{data.user.active ? "aktiv" : "deaktiviert"}</span>
                <span className="acc-email">{data.user.email}</span>
                <span>seit {new Date(data.user.createdAt).toLocaleDateString("de-CH", { dateStyle: "medium" })}</span>
              </div>
            )}
          </div>
          <button className="btn btn-ghost icon-btn" onClick={onClose} aria-label="Schliessen" data-autofocus>
            <Icon name="x" />
          </button>
        </header>

        <div className="panel-body">
          {error ? (
            <div className="banner danger acc-banner"><Icon name="alert" />{messageOf(error)}</div>
          ) : !data ? (
            <div className="loading"><span className="spinner" />Wird geladen …</div>
          ) : (
            <>
              <PanelSection title="Geräte" icon="device" count={data.devices.length}>
                {data.devices.length === 0 ? (
                  <p className="muted">Keine Geräte.</p>
                ) : (
                  <ul className="acc-list">
                    {data.devices.map((d) => (
                      <li key={d.id}>
                        <div className="acc-line">
                          <strong>{d.name || "Gerät ohne Namen"}</strong>
                          <span className={`chip ${DEVICE_STATUS[d.status]?.chip ?? ""}`}>{DEVICE_STATUS[d.status]?.text ?? d.status}</span>
                        </div>
                        <div className="acc-sub">
                          <span>Gerätecode <code>{d.fingerprint}</code></span>
                          <span>eingetragen {fmt(d.createdAt)}</span>
                          <span>zuletzt {fmt(d.lastSeenAt)}</span>
                          {(d.lastCountry || d.lastIp) && <span>{[d.lastCountry, d.lastIp].filter(Boolean).join(" ")}</span>}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </PanelSection>

              <PanelSection title="Passkeys" icon="key" count={data.passkeys.length}>
                {data.passkeys.length === 0 ? (
                  <p className="muted">Keine Passkeys.</p>
                ) : (
                  <ul className="acc-list">
                    {data.passkeys.map((p) => (
                      <li key={p.id}>
                        <div className="acc-line">
                          <strong>{p.deviceType === "singleDevice" ? "Fest auf dem Gerät" : "Synchronisiert"}</strong>
                          {p.blocked && <span className="chip danger">gesperrt</span>}
                        </div>
                        <div className="acc-sub">
                          <span>eingerichtet {fmt(p.createdAt)}</span>
                          <span>zuletzt verwendet {fmt(p.lastUsedAt)}</span>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </PanelSection>

              <PanelSection title="Laufende Sitzungen" icon="clock" count={data.sessions.length}>
                {data.sessions.length === 0 ? (
                  <p className="muted">Keine laufende Sitzung.</p>
                ) : (
                  <ul className="acc-list">
                    {data.sessions.map((s, i) => (
                      <li key={i}>
                        <div className="acc-line"><strong>{s.device || "Gerät"}</strong></div>
                        <div className="acc-sub">
                          <span>seit {fmt(s.createdAt)}</span>
                          <span>zuletzt aktiv {fmt(s.lastSeenAt)}</span>
                          {s.ip && <span>{s.ip}</span>}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </PanelSection>

              <PanelSection title="Letzte Ereignisse" icon="history" count={data.events.length}>
                {data.events.length === 0 ? (
                  <p className="muted">Keine Ereignisse.</p>
                ) : (
                  <ul className="acc-list">
                    {data.events.map((e) => {
                      const sub = eventSub(e, data.user.id, names);
                      return (
                        <li key={e.id}>
                          <div className="acc-line">
                            <span>{eventText(e)}</span>
                            {e.severity === "high" && <span className="chip danger">hoch</span>}
                            {e.severity === "warn" && <span className="chip warn">Warnung</span>}
                            <span className="acc-when">{fmt(e.createdAt)}</span>
                          </div>
                          {sub && <div className="acc-sub"><span>{sub}</span></div>}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </PanelSection>
            </>
          )}
        </div>
      </aside>
    </div>
  );
}
