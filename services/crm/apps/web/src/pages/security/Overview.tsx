/** Übersicht: Kennzahlen, Anfragen über die Zeit, auffällige Adressen, Länder, Pfade und letzte Warnungen. */
import { useState, type ReactNode } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { errorText } from "../../lib/api";
import { Icon, type IconName } from "../../components/Icon";
import { adminCall, Card, Country, fmtNum, fmtTime, IpLink, Kind, MeterList, RefreshButton, Segmented, Severity, State, Table, useSecurityNav, type Jump } from "./common";
import { RequestChart } from "./RequestChart";
import type { SecurityStats, StatsRange } from "./types";

const RANGES: { id: StatsRange; label: string }[] = [
  { id: "24h", label: "24 h" },
  { id: "7d", label: "7 Tage" },
  { id: "30d", label: "30 Tage" },
];

/** Ab dieser Stille gilt das Verbindungsprotokoll als stehengeblieben. */
const QUIET_AFTER_MS = 60 * 60_000;
/** Ab dieser Stille gilt die Server-Überwachung als stumm (wie der Wächter auf dem Server: 5 Minuten). */
const HOST_SILENT_MS = 5 * 60_000;

let lastRange: StatsRange = "24h";

export function Overview() {
  const nav = useSecurityNav();
  const [range, setRangeState] = useState<StatsRange>(lastRange);
  const [table, setTable] = useState(false);
  const setRange = (r: StatsRange) => {
    lastRange = r;
    setRangeState(r);
  };
  const q = useQuery({
    queryKey: ["admin", "stats", range],
    queryFn: () => adminCall<SecurityStats>("admin.security.stats", { range }),
    retry: false,
    placeholderData: keepPreviousData,
  });
  const s = q.data;

  return (
    <div className="stack">
      <div className="sec-bar">
        <Segmented label="Zeitraum" value={range} options={RANGES} onChange={setRange} />
        <span className="spacer" />
        {q.dataUpdatedAt > 0 && <span className="muted small sec-hide-sm">Stand {fmtTime(new Date(q.dataUpdatedAt).toISOString())}</span>}
        <RefreshButton onClick={() => void q.refetch()} busy={q.isFetching} />
      </div>

      {s && q.error && <div className="banner danger"><Icon name="alert" />{errorText(q.error)}</div>}
      {!s ? (
        <State error={q.error} loading={q.isLoading} onRetry={() => void q.refetch()} />
      ) : (
        <div className={`stack${q.isPlaceholderData ? " sec-stale" : ""}`}>
          <div className="sec-health-list">
            <Health ingest={s.ingest} />
            <HostHealth host={s.host} />
            <MailHealth mail={s.mail} />
          </div>
          <Tiles s={s} range={range} />

          <Card
            title={s.bucket === "hour" ? "Anfragen pro Stunde" : "Anfragen pro Tag"}
            icon="activity"
            aside={
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => setTable((t) => !t)} aria-pressed={table}>
                {table ? "Diagramm" : "Tabelle"}
              </button>
            }
          >
            <RequestChart series={s.series} bucket={s.bucket} table={table} />
          </Card>

          <RecentEvents s={s} />

          <Card title="Auffällige Adressen" icon="server" aside={`${fmtNum(s.topIps.length)} mit den meisten Anfragen`}>
            <Table
              label="Adressen mit den meisten Anfragen"
              empty={s.topIps.length === 0}
              head={
                <tr>
                  <th>Adresse</th>
                  <th>Land</th>
                  <th className="num">Anfragen</th>
                  <th className="num">Abgelehnt</th>
                  <th className="num">Fehlanmeldungen</th>
                  <th>Zuletzt</th>
                  <th>Personen</th>
                </tr>
              }
            >
              {s.topIps.map((r) => (
                <tr key={r.ip} className={r.loginsFailed > 0 ? "highlight" : ""}>
                  <td className="nowrap"><IpLink ip={r.ip} /></td>
                  <td><Country code={r.country} /></td>
                  <td className="num">{fmtNum(r.requests)}</td>
                  <td className="num">{fmtNum(r.rejected)}</td>
                  <td className="num">{r.loginsFailed > 0 ? <strong className="sec-warn-text">{fmtNum(r.loginsFailed)}</strong> : "0"}</td>
                  <td className="nowrap">{fmtTime(r.lastSeen)}</td>
                  <td>{r.users.length ? r.users.join(", ") : <span className="muted">–</span>}</td>
                </tr>
              ))}
            </Table>
          </Card>

          <div className="sec-grid two">
            <Card title="Länder" icon="globe">
              <MeterList
                label="Anfragen nach Land"
                rows={s.topCountries.map((c) => ({
                  key: c.country ?? "?",
                  value: c.requests,
                  note: `${fmtNum(c.uniqueIps)} Adr.`,
                  name: c.country ? (
                    <button type="button" className="sec-linkbtn" onClick={() => nav.jump({ tab: "connections", filter: { period: range, country: c.country ?? "" } })} title="Verbindungen aus diesem Land">
                      <Country code={c.country} name />
                    </button>
                  ) : (
                    <span className="muted">Unbekannt</span>
                  ),
                }))}
              />
            </Card>
            <Card title="Pfade" icon="search">
              <MeterList
                label="Anfragen nach Pfad"
                rows={s.topPaths.map((p) => ({
                  key: p.path,
                  value: p.requests,
                  note: p.rejected > 0 ? `${fmtNum(p.rejected)} abgel.` : undefined,
                  name: (
                    <button type="button" className="sec-linkbtn sec-mono sec-trunc" onClick={() => nav.jump({ tab: "connections", filter: { period: range, path: p.path } })} title={p.path}>
                      {p.path}
                    </button>
                  ),
                }))}
              />
            </Card>
          </div>
        </div>
      )}

      <ChainCheck />
      <p className="hint sec-hint"><Icon name="shield" size={16} />Was Cloudflare schon vorher abweist (Ländersperre, Überlastungsschutz, Anfragen-Limit), steht in der Cloudflare-Verwaltung.</p>
    </div>
  );
}

function Health({ ingest }: { ingest: SecurityStats["ingest"] }) {
  let tone: "ok" | "warn" | "danger" | "off";
  let text: string;
  const last = ingest.lastLineAt ? new Date(ingest.lastLineAt).getTime() : NaN;
  if (!ingest.enabled) {
    tone = "off";
    text = "Verbindungsprotokoll ausgeschaltet";
  } else if (ingest.lastError) {
    tone = "danger";
    text = `Verbindungsprotokoll: ${ingest.lastError}`;
  } else if (Number.isNaN(last)) {
    tone = "warn";
    text = "Verbindungsprotokoll noch ohne Einträge";
  } else if (Date.now() - last > QUIET_AFTER_MS) {
    tone = "warn";
    text = `Protokoll seit ${fmtTime(ingest.lastLineAt)} ohne neue Einträge`;
  } else {
    tone = "ok";
    text = `Verbindungsprotokoll ok · letzter Eintrag ${fmtTime(ingest.lastLineAt)}`;
  }
  const icon: IconName = tone === "ok" ? "check" : tone === "off" ? "x" : "alert";
  return (
    <div className={`sec-health ${tone}`} role="status">
      <Icon name={icon} size={15} />
      <span className="grow">{text}</span>
      {ingest.enabled && <span className="muted small">Aufbewahrung {fmtNum(ingest.retentionDays)} Tage</span>}
    </div>
  );
}

function HealthLine({ tone, text, aside }: { tone: "ok" | "warn" | "danger" | "off"; text: string; aside?: ReactNode }) {
  const icon: IconName = tone === "ok" ? "check" : tone === "off" ? "x" : "alert";
  return (
    <div className={`sec-health ${tone}`} role="status">
      <Icon name={icon} size={15} />
      <span className="grow">{text}</span>
      {aside}
    </div>
  );
}

function HostHealth({ host }: { host: SecurityStats["host"] | undefined }) {
  const nav = useSecurityNav();
  if (!host?.enabled) return <HealthLine tone="off" text="Server-Überwachung nicht eingerichtet" />;
  const times = [host.lastHeartbeatAt, host.lastEventAt].map((t) => (t ? new Date(t).getTime() : NaN)).filter((t) => !Number.isNaN(t));
  const alive = times.length ? Math.max(...times) : null;
  const aliveIso = alive === null ? null : new Date(alive).toISOString();
  let tone: "ok" | "warn" | "danger";
  let text: string;
  if (alive === null) {
    tone = host.lastError ? "danger" : "warn";
    text = host.lastError ? `Server-Überwachung: ${host.lastError}` : "Server-Überwachung noch ohne Lebenszeichen";
  } else if (Date.now() - alive > HOST_SILENT_MS) {
    tone = "danger";
    text = `Server-Überwachung seit ${fmtTime(aliveIso)} still${host.lastError ? ` (${host.lastError})` : ""}`;
  } else if (host.lastError) {
    tone = "warn";
    text = `Server-Überwachung: ${host.lastError}`;
  } else {
    tone = "ok";
    text = `Server-Überwachung ok · letztes Lebenszeichen ${fmtTime(aliveIso)}`;
  }
  return (
    <HealthLine
      tone={tone}
      text={text}
      aside={
        <button type="button" className="btn btn-sm btn-ghost" onClick={() => nav.jump({ tab: "host" })}>
          Ereignisse <Icon name="chevron" size={13} />
        </button>
      }
    />
  );
}

function MailHealth({ mail }: { mail: SecurityStats["mail"] | undefined }) {
  if (!mail?.enabled) return <HealthLine tone="off" text="Mail-Warnungen aus (Einstellungen → Mailversand)" />;
  if (mail.lastError) return <HealthLine tone="danger" text={`Mail-Warnungen an, letzter Versand fehlgeschlagen: ${mail.lastError}`} />;
  return <HealthLine tone="ok" text={`Mail-Warnungen an${mail.lastSentAt ? ` · zuletzt ${fmtTime(mail.lastSentAt)}` : ""}`} />;
}

interface TileDef {
  label: string;
  value: number;
  icon: IconName;
  sub?: string | undefined;
  tone?: "warn" | "danger" | undefined;
  jump?: Jump;
}

function Tiles({ s, range }: { s: SecurityStats; range: StatsRange }) {
  const nav = useSecurityNav();
  const t = s.totals;
  const tiles: TileDef[] = [
    { label: "Anfragen", value: t.requests, icon: "activity", sub: t.serverErrors > 0 ? `${fmtNum(t.serverErrors)} Serverfehler` : undefined, jump: { tab: "connections", filter: { period: range } } },
    { label: "Adressen", value: t.uniqueIps, icon: "server" },
    { label: "Länder", value: t.countries, icon: "globe" },
    { label: "Abgelehnt", value: t.rejected, icon: "shield", sub: t.rateLimited > 0 ? `${fmtNum(t.rateLimited)} durch Anfragen-Limit` : undefined, jump: { tab: "connections", filter: { period: range, status: "4xx" } } },
    { label: "Fehlgeschlagene Anmeldungen", value: t.loginsFailed, icon: "lock", sub: `${fmtNum(t.loginsOk)} erfolgreich`, tone: t.loginsFailed > 0 ? "warn" : undefined, jump: { tab: "logins", filter: { result: "failed" } } },
    { label: "Offene Warnungen", value: t.openAlerts, icon: "alert", tone: t.openAlerts > 0 ? "danger" : undefined, jump: { tab: "alerts" } },
    { label: "Aktive Sitzungen", value: t.activeSessions, icon: "users", jump: { tab: "sessions" } },
    { label: "Wartende Geräte", value: t.pendingDevices, icon: "device", tone: t.pendingDevices > 0 ? "warn" : undefined, jump: { tab: "devices" } },
  ];
  return (
    <div className="sec-tiles">
      {tiles.map((tile) => {
        const body = (
          <>
            <span className="sec-tile-head">
              <Icon name={tile.icon} size={15} />
              <span className="sec-tile-label">{tile.label}</span>
              {tile.jump && <Icon name="chevron" size={14} className="sec-tile-go" />}
            </span>
            <span className="sec-tile-value">{fmtNum(tile.value)}</span>
            {tile.sub && <span className="sec-tile-sub">{tile.sub}</span>}
          </>
        );
        const cls = `sec-tile${tile.tone ? ` ${tile.tone}` : ""}`;
        const jump = tile.jump;
        return jump ? (
          <button key={tile.label} type="button" className={cls} onClick={() => nav.jump(jump)}>
            {body}
          </button>
        ) : (
          <div key={tile.label} className={cls}>
            {body}
          </div>
        );
      })}
    </div>
  );
}

function RecentEvents({ s }: { s: SecurityStats }) {
  const nav = useSecurityNav();
  const rows = s.recent.slice(0, 8);
  return (
    <Card
      title="Letzte Warnungen"
      icon="alert"
      aside={
        <button type="button" className="btn btn-sm btn-ghost" onClick={() => nav.jump({ tab: "alerts" })}>
          Alle Warnungen <Icon name="chevron" size={13} />
        </button>
      }
    >
      {rows.length === 0 ? (
        <p className="muted sec-none">Keine Einträge.</p>
      ) : (
        <ul className="sec-events">
          {rows.map((e) => (
            <li key={e.id}>
              <span className="sec-event-sev"><Severity s={e.severity} /></span>
              <span className="sec-event-kind">
                {e.title ? <strong>{e.title}</strong> : <Kind kind={e.kind} />}
                {e.why && <span className="muted small sec-event-why">{e.why}</span>}
              </span>
              <span className="sec-event-meta">
                {(e.facts ?? [])
                  .filter((f) => f.label !== "Wann")
                  .slice(0, 3)
                  .map((f, i) => (
                    <span key={`${f.label}-${i}`}>
                      {f.ip ? <IpLink ip={f.value} /> : <>{f.label}: {f.value}</>}
                    </span>
                  ))}
                {!e.facts?.length && e.user && <span>{e.user}</span>}
                {!e.facts?.length && e.ip && <IpLink ip={e.ip} />}
                {e.country && <Country code={e.country} />}
              </span>
              <span className="sec-event-time">{fmtTime(e.createdAt)}</span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function ChainCheck() {
  const [chain, setChain] = useState<{ ok: boolean; text: string } | null>(null);
  const [checking, setChecking] = useState(false);
  const verify = async () => {
    setChecking(true);
    try {
      const r = await adminCall<{ ok: boolean; checked: number; brokenAtId?: number }>("admin.chain.verify");
      setChain(r.ok ? { ok: true, text: `Unverändert: ${fmtNum(r.checked)} Einträge geprüft.` } : { ok: false, text: `VERÄNDERT ab Eintrag ${r.brokenAtId ?? "?"}.` });
    } catch (err) {
      setChain({ ok: false, text: errorText(err) });
    } finally {
      setChecking(false);
    }
  };
  return (
    <div className="card-row sec-chain">
      <div className="tile-icon"><Icon name="history" size={17} /></div>
      <div className="text">
        <strong>Sicherheitsprotokoll prüfen</strong>
        <span>Jeder Eintrag enthält die Prüfsumme des vorherigen. Wird einer verändert oder gelöscht, fällt das hier auf.</span>
      </div>
      {chain && (
        <span className={`chip ${chain.ok ? "ok" : "danger"}`} role="status">
          <Icon name={chain.ok ? "check" : "alert"} size={13} />
          {chain.text}
        </span>
      )}
      <button type="button" className="btn" onClick={verify} disabled={checking}>{checking ? "Prüft …" : "Jetzt prüfen"}</button>
    </div>
  );
}
