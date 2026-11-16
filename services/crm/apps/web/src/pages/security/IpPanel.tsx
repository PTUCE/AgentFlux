/** Seitenpanel zu einer IP-Adresse: was von dort kam, wer sie benutzt hat, welche Ereignisse sie ausgelöst hat. */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { errorText } from "../../lib/api";
import { Avatar, Icon } from "../../components/Icon";
import { adminCall, Card, Country, countryFlag, DeviceStatus, fmtDuration, fmtJson, fmtNum, fmtTime, fmtTimeSec, Kind, MeterList, Severity, StatusChip, useEscape, useFocusReturn } from "./common";
import type { IpDetail } from "./types";

const None = () => <p className="muted sec-none">Keine Einträge.</p>;

export function IpPanel({ ip, onClose, onShowConnections }: { ip: string; onClose: () => void; onShowConnections: (ip: string) => void }) {
  const { data, error, isLoading } = useQuery({
    queryKey: ["seclog", "ip", ip],
    queryFn: () => adminCall<IpDetail>("admin.ip.detail", { ip }),
    retry: false,
    staleTime: 30_000,
  });
  const [copied, setCopied] = useState(false);
  const closeRef = useFocusReturn<HTMLButtonElement>();
  useEscape(onClose);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(ip);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  const mainCountry = data?.countries[0]?.country ?? null;

  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <aside className="panel sec-panel" role="dialog" aria-modal="true" aria-label={`IP-Adresse ${ip}`}>
        <header className="panel-head">
          <div className="tile-icon sec-panel-icon" aria-hidden="true">{countryFlag(mainCountry) || <Icon name="server" size={18} />}</div>
          <div className="panel-title">
            <div className="eyebrow">IP-Adresse</div>
            <h2 className="sec-mono">{ip}</h2>
            {data && (
              <div className="panel-meta">
                {data.countries.slice(0, 3).map((c) => (
                  <Country key={c.country ?? "?"} code={c.country} name />
                ))}
                <span>{fmtTime(data.firstSeen)} – {fmtTime(data.lastSeen)}</span>
              </div>
            )}
          </div>
          <button type="button" className="btn btn-ghost icon-btn" onClick={copy} aria-label="Adresse kopieren" title={copied ? "Kopiert" : "Adresse kopieren"}>
            <Icon name={copied ? "check" : "copy"} />
          </button>
          <button ref={closeRef} type="button" className="btn btn-ghost icon-btn" onClick={onClose} aria-label="Schliessen">
            <Icon name="x" />
          </button>
        </header>

        <div className="panel-body">
          {error ? (
            <div className="banner danger"><Icon name="alert" />{errorText(error)}</div>
          ) : isLoading || !data ? (
            <div className="loading"><span className="spinner" />Wird geladen …</div>
          ) : (
            <>
              <dl className="sec-facts">
                <div><dt>Anfragen</dt><dd>{fmtNum(data.requests)}</dd></div>
                <div className={data.rejected > 0 ? "warn" : ""}><dt>Abgelehnt</dt><dd>{fmtNum(data.rejected)}</dd></div>
                <div><dt>Erstmals</dt><dd className="small-val">{fmtTime(data.firstSeen)}</dd></div>
                <div><dt>Zuletzt</dt><dd className="small-val">{fmtTime(data.lastSeen)}</dd></div>
              </dl>

              <Card title="Personen" icon="users" aside={data.users.length || undefined}>
                {data.users.length === 0 ? (
                  <None />
                ) : (
                  <ul className="sec-rows">
                    {data.users.map((u) => (
                      <li key={u.id}>
                        <span className="person"><Avatar name={u.name} size={24} />{u.name}</span>
                        <span className="muted small">zuletzt {fmtTime(u.lastSeen)}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </Card>

              <Card title="Geräte" icon="device" aside={data.devices.length || undefined}>
                {data.devices.length === 0 ? (
                  <None />
                ) : (
                  <ul className="sec-rows">
                    {data.devices.map((d) => (
                      <li key={d.id}>
                        <span className="sec-row-main">
                          <strong>{d.name || "Gerät"}</strong>
                          <span className="muted small">{d.user || "–"} · zuletzt {fmtTime(d.lastSeenAt)}</span>
                        </span>
                        <DeviceStatus s={d.status} />
                      </li>
                    ))}
                  </ul>
                )}
              </Card>

              <Card title="Sicherheitsereignisse" icon="shield" aside={data.events.length || undefined}>
                {data.events.length === 0 ? (
                  <None />
                ) : (
                  <ul className="sec-rows">
                    {data.events.map((e) => (
                      <li key={e.id} className="sec-row-event">
                        <details>
                          <summary>
                            <Severity s={e.severity} />
                            <span className="sec-row-main">
                              <Kind kind={e.kind} />
                              <span className="muted small">{e.user ?? "–"}</span>
                            </span>
                            <span className="muted small nowrap">{fmtTime(e.createdAt)}</span>
                          </summary>
                          <pre className="sec-json">{fmtJson(e.details)}</pre>
                        </details>
                      </li>
                    ))}
                  </ul>
                )}
              </Card>

              <div className="sec-grid two">
                <Card title="Status" icon="activity">
                  {data.statuses.length === 0 ? (
                    <None />
                  ) : (
                    <ul className="sec-rows compact">
                      {data.statuses.map((s) => (
                        <li key={s.status}>
                          <StatusChip status={s.status} />
                          <span className="sec-num">{fmtNum(s.requests)}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </Card>
                <Card title="Länder" icon="globe">
                  {data.countries.length === 0 ? (
                    <None />
                  ) : (
                    <ul className="sec-rows compact">
                      {data.countries.map((c) => (
                        <li key={c.country ?? "?"}>
                          <Country code={c.country} name />
                          <span className="sec-num">{fmtNum(c.requests)}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </Card>
              </div>

              <Card title="Pfade" icon="search">
                <MeterList
                  label="Anfragen nach Pfad"
                  rows={data.paths.map((p) => ({ key: p.path, value: p.requests, name: <span className="sec-mono sec-trunc" title={p.path}>{p.path}</span> }))}
                />
              </Card>

              <Card title="User-Agents" icon="device">
                {data.userAgents.length === 0 ? (
                  <None />
                ) : (
                  <ul className="sec-rows">
                    {data.userAgents.map((u, i) => (
                      <li key={`${i}-${u.userAgent ?? ""}`}>
                        <span className="sec-break small">{u.userAgent || "–"}</span>
                        <span className="sec-num">{fmtNum(u.requests)}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </Card>

              <Card title="Letzte Verbindungen" icon="history">
                {data.recent.length === 0 ? (
                  <None />
                ) : (
                  <div className="table-wrap sec-table">
                    <table aria-label="Letzte Verbindungen dieser Adresse">
                      <thead>
                        <tr><th>Zeit</th><th>Methode</th><th>Pfad</th><th>Status</th><th className="num">Dauer</th></tr>
                      </thead>
                      <tbody>
                        {data.recent.map((r) => (
                          <tr key={r.id}>
                            <td className="nowrap sec-mono-num">{fmtTimeSec(r.at)}</td>
                            <td><code className="sec-method">{r.method}</code></td>
                            <td><span className="sec-mono sec-trunc" title={r.path}>{r.path}</span></td>
                            <td><StatusChip status={r.status} /></td>
                            <td className="num">{fmtDuration(r.durationMs)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </Card>
            </>
          )}
        </div>

        <footer className="panel-foot">
          <span className="spacer" />
          <button type="button" className="btn" onClick={onClose}>Schliessen</button>
          <button type="button" className="btn btn-dark" onClick={() => onShowConnections(ip)}>
            <Icon name="activity" size={15} />
            Alle Verbindungen dieser Adresse
          </button>
        </footer>
      </aside>
    </div>
  );
}
