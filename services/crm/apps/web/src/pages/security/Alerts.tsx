/** Warnungen: offene Hinweise sehen, einzeln oder alle erledigen; Hinweis, welche davon auch per Mail kommen. */
import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { errorText } from "../../lib/api";
import { Icon } from "../../components/Icon";
import { adminCall, fmtNum, fmtTime, IpLink, RefreshButton, Severity, State, Table, useAdmin } from "./common";
import type { AlertRow } from "./types";

const STATUS_CHIP: Record<string, string> = { offen: "warn", gesehen: "", erledigt: "ok" };

export function Alerts() {
  const qc = useQueryClient();
  const { data, error, isLoading, isFetching, refetch } = useAdmin<AlertRow[]>("alerts", "admin.alerts.list");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setMsg("");
    try {
      await fn();
      await qc.invalidateQueries({ queryKey: ["admin"] });
    } catch (err) {
      setMsg(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  const update = (id: number, status: "gesehen" | "erledigt") => run(() => adminCall("admin.alerts.update", { id, status }));
  const resolveAll = () => run(() => adminCall("admin.alerts.resolveAll"));

  if (!data) return <State error={error} loading={isLoading} onRetry={() => void refetch()} />;
  const open = data.filter((a) => a.status !== "erledigt").length;
  return (
    <>
      <div className="sec-bar">
        <span className="muted small">{open > 0 ? `${fmtNum(open)} nicht erledigt` : "Alles erledigt."}</span>
        <span className="spacer" />
        <RefreshButton onClick={() => void refetch()} busy={isFetching} />
        {open > 0 && (
          <button type="button" className="btn btn-sm btn-dark" onClick={resolveAll} disabled={busy}>
            <Icon name="check" size={14} />
            Alle erledigen
          </button>
        )}
      </div>
      <div className="sec-bar">
        <p className="hint">
          <Icon name="mail" size={16} />
          Per Mail kommen nur Warnungen, die auf einen Angriff hinweisen können oder eine Handlung brauchen, zum Beispiel ein neues Gerät, ein neues Land, ein gesperrtes Konto, ein Zugriff auf geschützte Dateien direkt auf dem Server oder eine Anmeldung am Server von einer neuen Adresse. Geänderte Zugangsdaten, die Bexio-Verbindung und auffällig viele abgelehnte Anfragen stehen nur hier.
        </p>
      </div>
      {msg && <div className="banner danger"><Icon name="alert" />{msg}</div>}
      <Table label="Warnungen" empty={data.length === 0} head={<tr><th>Zeit</th><th>Schwere</th><th>Warnung</th><th>Status</th><th /></tr>}>
        {data.map((a) => (
          <tr key={a.id} className={a.status === "offen" ? "highlight" : ""}>
            <td className="nowrap">{fmtTime(a.createdAt)}</td>
            <td><Severity s={a.severity} /></td>
            <td>
              <strong>{a.title}</strong>
              {a.why && <div className="muted small">{a.why}</div>}
              {a.facts && a.facts.length > 0 && (
                <dl className="alert-facts">
                  {a.facts.map((f, i) => (
                    <div key={`${f.label}-${i}`}>
                      <dt>{f.label}</dt>
                      <dd>{f.ip ? <IpLink ip={f.value} /> : f.value}</dd>
                    </div>
                  ))}
                </dl>
              )}
              {a.note && <div className="muted small">Notiz: {a.note}</div>}
            </td>
            <td><span className={`chip ${STATUS_CHIP[a.status] ?? ""}`}>{a.status}</span></td>
            <td className="actions">
              {a.status === "offen" && <button type="button" className="btn btn-sm" onClick={() => update(a.id, "gesehen")} disabled={busy}>Gesehen</button>}
              {a.status !== "erledigt" && <button type="button" className="btn btn-sm btn-dark" onClick={() => update(a.id, "erledigt")} disabled={busy}>Erledigt</button>}
            </td>
          </tr>
        ))}
      </Table>
    </>
  );
}
