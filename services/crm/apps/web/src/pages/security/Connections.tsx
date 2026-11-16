/** Verbindungen: jede Anfrage an den Server, filterbar, seitenweise, als CSV exportierbar. */
import { useMemo, useState, type FormEvent } from "react";
import { Icon } from "../../components/Icon";
import {
  clean,
  Country,
  CsvButton,
  DEFAULT_CONNECTIONS,
  downloadCsv,
  fileStamp,
  fmtBytes,
  fmtDuration,
  fmtNum,
  fmtTimeSec,
  IpLink,
  isRelative,
  LoadMore,
  PeriodFields,
  periodRange,
  RefreshButton,
  State,
  StatusChip,
  Table,
  useLogPages,
} from "./common";
import type { ConnectionsDraft, ConnectionsFilter, ConnectionsPage, StatusClass } from "./types";

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
const STATUSES: StatusClass[] = ["2xx", "3xx", "4xx", "5xx"];

function toBody(d: ConnectionsDraft, now: number): ConnectionsFilter {
  return clean({
    ...periodRange(d.period, d.from, d.to, now),
    ip: d.ip,
    country: d.country.toUpperCase(),
    status: d.status || undefined,
    method: d.method,
    path: d.path,
  }) as ConnectionsFilter;
}

export function Connections({ initial, onApply }: { initial: ConnectionsDraft; onApply: (d: ConnectionsDraft) => void }) {
  const [draft, setDraft] = useState(initial);
  const [applied, setApplied] = useState(initial);
  const [now, setNow] = useState(() => Date.now());
  const body = useMemo(() => toBody(applied, now), [applied, now]);
  const q = useLogPages<ConnectionsPage>("connections", "admin.connections.list", body as Record<string, unknown>, 200);
  const rows = useMemo(() => q.data?.pages.flatMap((p) => p.items) ?? [], [q.data]);

  const apply = (next: ConnectionsDraft) => {
    setDraft(next);
    setApplied(next);
    setNow(Date.now());
    onApply(next);
  };
  const change = (patch: Partial<ConnectionsDraft>, immediate = false) => {
    const next = { ...draft, ...patch };
    if (immediate && next.period !== "custom") apply(next);
    else setDraft(next);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    apply(draft);
  };
  const refresh = () => (isRelative(applied.period) ? setNow(Date.now()) : void q.refetch());
  const dirty = JSON.stringify(draft) !== JSON.stringify(applied);
  const filtered = JSON.stringify(applied) !== JSON.stringify(DEFAULT_CONNECTIONS);

  const exportCsv = () =>
    downloadCsv(
      `verbindungen-${fileStamp()}.csv`,
      ["Zeit", "IP", "Land", "Methode", "Pfad", "Status", "Dauer (ms)", "Grösse (Bytes)", "User-Agent", "Cloudflare-Ray"],
      rows.map((r) => [r.at, r.ip, r.country, r.method, r.path, r.status, r.durationMs, r.bytes, r.userAgent, r.cfRay]),
    );

  return (
    <>
      <form className="sec-filters" onSubmit={submit} aria-label="Verbindungen filtern">
        <PeriodFields period={draft.period} from={draft.from} to={draft.to} onChange={(p) => change(p, p.period !== undefined)} />
        <label className="field">
          <span>IP-Adresse</span>
          <input className="input sec-mono" value={draft.ip} onChange={(e) => change({ ip: e.target.value })} maxLength={45} spellCheck={false} autoComplete="off" />
        </label>
        <label className="field narrow">
          <span>Land</span>
          <input className="input" value={draft.country} onChange={(e) => change({ country: e.target.value.replace(/[^A-Za-z]/g, "").toUpperCase() })} maxLength={2} placeholder="CH" autoComplete="off" />
        </label>
        <label className="field narrow">
          <span>Status</span>
          <select className="input" value={draft.status} onChange={(e) => change({ status: e.target.value as ConnectionsDraft["status"] }, true)}>
            <option value="">Alle</option>
            {STATUSES.map((s) => (
              <option key={s} value={s}>{s}</option>
            ))}
          </select>
        </label>
        <label className="field narrow">
          <span>Methode</span>
          <select className="input" value={draft.method} onChange={(e) => change({ method: e.target.value }, true)}>
            <option value="">Alle</option>
            {METHODS.map((m) => (
              <option key={m} value={m}>{m}</option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Pfad enthält</span>
          <input className="input sec-mono" value={draft.path} onChange={(e) => change({ path: e.target.value })} maxLength={200} spellCheck={false} autoComplete="off" />
        </label>
        <div className="sec-filter-actions">
          <button type="submit" className={`btn btn-sm${dirty ? " btn-dark" : ""}`}>
            <Icon name="search" size={14} />
            Anwenden
          </button>
          {(filtered || dirty) && (
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => apply(DEFAULT_CONNECTIONS)}>
              Zurücksetzen
            </button>
          )}
        </div>
      </form>

      <div className="sec-bar">
        <span className="muted small">
          {q.data ? `${fmtNum(rows.length)} Verbindungen geladen${q.hasNextPage ? ", ältere vorhanden" : ""}` : ""}
        </span>
        <span className="spacer" />
        <RefreshButton onClick={refresh} busy={q.isFetching && !q.isFetchingNextPage} />
        <CsvButton onClick={exportCsv} disabled={rows.length === 0} />
      </div>

      {!q.data ? (
        <State error={q.error} loading={q.isLoading} />
      ) : (
        <>
          {q.error && <State error={q.error} loading={false} />}
          <Table
            label="Verbindungen"
            tall
            dim={q.isFetching && !q.isFetchingNextPage}
            empty={rows.length === 0}
            head={
              <tr>
                <th>Zeit</th>
                <th>IP-Adresse</th>
                <th>Land</th>
                <th>Methode</th>
                <th>Pfad</th>
                <th>Status</th>
                <th className="num">Dauer</th>
                <th className="num">Grösse</th>
                <th>User-Agent</th>
              </tr>
            }
          >
            {rows.map((r) => (
              <tr key={r.id}>
                <td className="nowrap sec-mono-num" title={r.cfRay ? `Cloudflare-Ray ${r.cfRay}` : undefined}>{fmtTimeSec(r.at)}</td>
                <td className="nowrap"><IpLink ip={r.ip} /></td>
                <td><Country code={r.country} /></td>
                <td><code className="sec-method">{r.method}</code></td>
                <td><span className="sec-mono sec-trunc wide" title={r.path}>{r.path}</span></td>
                <td><StatusChip status={r.status} /></td>
                <td className="num">{fmtDuration(r.durationMs)}</td>
                <td className="num">{fmtBytes(r.bytes)}</td>
                <td><span className="sec-trunc muted" title={r.userAgent ?? undefined}>{r.userAgent || "–"}</span></td>
              </tr>
            ))}
          </Table>
          <LoadMore hasNext={q.hasNextPage} loading={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()} />
        </>
      )}
    </>
  );
}
