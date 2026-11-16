/** Anmeldungen: erfolgreiche und fehlgeschlagene Anmeldeversuche mit Grund, Person, Adresse und Gerät. */
import { useMemo, useState, type FormEvent } from "react";
import { Icon } from "../../components/Icon";
import { clean, Country, DEFAULT_LOGINS, fmtNum, fmtTimeSec, IpLink, kindLabel, LoadMore, RefreshButton, State, Table, useAdmin, useLogPages } from "./common";
import type { DeviceRow, EventSearch, EventsPage, LoginsDraft } from "./types";

/** Gründe aus details.reason (Server: loginFailed). Unbekannte Codes erscheinen roh. */
const REASON: Record<string, string> = {
  keine_herausforderung: "Anfrage abgelaufen",
  adresse_ohne_konto: "Unbekannte E-Mail-Adresse",
  antwort_ungueltig: "Ungültige Antwort",
  passkey_unbekannt: "Passkey unbekannt oder gesperrt",
  passkey_anderes_konto: "Passkey eines anderen Kontos",
  person_inaktiv: "Konto deaktiviert",
  konto_gesperrt: "Konto vorübergehend gesperrt",
  passkey_ungueltig: "Passkey-Prüfung fehlgeschlagen",
  zaehler_rueckschritt: "Passkey möglicherweise kopiert",
  superadmin_passkey_synchronisiert: "Synchronisierter Passkey (Superadmin)",
  geraet_gehoert_anderer_person: "Gerät gehört einer anderen Person",
  geraet_gesperrt: "Gerät nicht freigegeben",
};

function detail(details: unknown, key: string): unknown {
  return details && typeof details === "object" && !Array.isArray(details) ? (details as Record<string, unknown>)[key] : undefined;
}

function Result({ kind }: { kind: string }) {
  if (kind === "login.ok") return <span className="chip ok"><Icon name="check" size={12} />ok</span>;
  if (kind === "login.failed") return <span className="chip danger"><Icon name="x" size={12} />fehlgeschlagen</span>;
  if (kind === "login.new_country") return <span className="chip warn">neues Land</span>;
  return <span className="chip">{kind === "login.superadmin" ? "Superadmin" : kindLabel(kind)}</span>;
}

function Reason({ kind, details }: { kind: string; details: unknown }) {
  if (kind !== "login.failed") return <span className="muted">–</span>;
  const reason = detail(details, "reason");
  const blocked = detail(details, "blockedSeconds");
  const code = typeof reason === "string" ? reason : null;
  return (
    <span className="sec-reason">
      {code ? <span title={code}>{REASON[code] ?? code}</span> : <span className="muted">–</span>}
      {typeof blocked === "number" && blocked > 0 && <small>Adresse {fmtNum(Math.round(blocked / 60) || 1)} Min. gesperrt</small>}
    </span>
  );
}

function toBody(d: LoginsDraft): EventSearch {
  const kind = d.result === "ok" ? "login.ok" : d.result === "failed" ? "login.failed" : undefined;
  return clean({ ...(kind ? { kind } : { kindPrefix: "login." }), ip: d.ip }) as EventSearch;
}

export function Logins({ initial, onApply }: { initial: LoginsDraft; onApply: (d: LoginsDraft) => void }) {
  const [draft, setDraft] = useState(initial);
  const [applied, setApplied] = useState(initial);
  const body = useMemo(() => toBody(applied), [applied]);
  const q = useLogPages<EventsPage>("logins", "admin.security.search", body as Record<string, unknown>, 100);
  const devices = useAdmin<DeviceRow[]>("devices", "admin.devices.list");
  const deviceNames = useMemo(() => new Map((devices.data ?? []).map((d) => [d.id, d] as const)), [devices.data]);
  const rows = useMemo(() => q.data?.pages.flatMap((p) => p.items) ?? [], [q.data]);

  const apply = (next: LoginsDraft) => {
    setDraft(next);
    setApplied(next);
    onApply(next);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    apply(draft);
  };
  const dirty = JSON.stringify(draft) !== JSON.stringify(applied);
  const filtered = JSON.stringify(applied) !== JSON.stringify(DEFAULT_LOGINS);

  return (
    <>
      <form className="sec-filters" onSubmit={submit} aria-label="Anmeldungen filtern">
        <label className="field">
          <span>Ergebnis</span>
          <select className="input" value={draft.result} onChange={(e) => apply({ ...draft, result: e.target.value as LoginsDraft["result"] })}>
            <option value="">Alle</option>
            <option value="ok">Erfolgreich</option>
            <option value="failed">Fehlgeschlagen</option>
          </select>
        </label>
        <label className="field">
          <span>IP-Adresse</span>
          <input className="input sec-mono" value={draft.ip} onChange={(e) => setDraft({ ...draft, ip: e.target.value })} maxLength={45} spellCheck={false} autoComplete="off" />
        </label>
        <div className="sec-filter-actions">
          <button type="submit" className={`btn btn-sm${dirty ? " btn-dark" : ""}`}>
            <Icon name="search" size={14} />
            Anwenden
          </button>
          {(filtered || dirty) && (
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => apply(DEFAULT_LOGINS)}>
              Zurücksetzen
            </button>
          )}
        </div>
      </form>

      <div className="sec-bar">
        <span className="muted small">{q.data ? `${fmtNum(rows.length)} Einträge geladen${q.hasNextPage ? ", ältere vorhanden" : ""}` : ""}</span>
        <span className="spacer" />
        <RefreshButton onClick={() => void q.refetch()} busy={q.isFetching && !q.isFetchingNextPage} />
      </div>

      {!q.data ? (
        <State error={q.error} loading={q.isLoading} />
      ) : (
        <>
          {q.error && <State error={q.error} loading={false} />}
          <Table
            label="Anmeldungen"
            tall
            dim={q.isFetching && !q.isFetchingNextPage}
            empty={rows.length === 0}
            head={
              <tr>
                <th>Zeit</th>
                <th>Ergebnis</th>
                <th>Grund</th>
                <th>Person</th>
                <th>IP-Adresse</th>
                <th>Land</th>
                <th>Gerät</th>
              </tr>
            }
          >
            {rows.map((e) => {
              const dev = e.deviceId ? deviceNames.get(e.deviceId) : undefined;
              return (
                <tr key={e.id} className={e.kind === "login.failed" ? "sec-row-failed" : ""}>
                  <td className="nowrap sec-mono-num">{fmtTimeSec(e.createdAt)}</td>
                  <td><Result kind={e.kind} /></td>
                  <td><Reason kind={e.kind} details={e.details} /></td>
                  <td className="nowrap">{e.user ?? <span className="muted">–</span>}</td>
                  <td className="nowrap"><IpLink ip={e.ip} /></td>
                  <td><Country code={e.country} /></td>
                  <td>
                    {dev ? (
                      <span className="sec-trunc" title={`${dev.name || "Gerät"} · ${dev.fingerprint}`}>{dev.name || "–"}</span>
                    ) : e.deviceId ? (
                      <code className="muted" title={e.deviceId}>{e.deviceId.slice(0, 8)}</code>
                    ) : (
                      <span className="muted">–</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </Table>
          <LoadMore hasNext={q.hasNextPage} loading={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()} />
        </>
      )}
    </>
  );
}
