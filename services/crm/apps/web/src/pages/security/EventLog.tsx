/** Protokoll: alle Sicherheitsereignisse, filterbar, Details aufklappbar, als CSV exportierbar. */
import { Fragment, useEffect, useMemo, useState, type FormEvent } from "react";
import { Icon } from "../../components/Icon";
import {
  clean,
  Country,
  CsvButton,
  DEFAULT_LOG,
  downloadCsv,
  fileStamp,
  fmtJson,
  fmtNum,
  fmtTimeSec,
  IpLink,
  isRelative,
  Kind,
  kindLabel,
  LoadMore,
  PeriodFields,
  periodRange,
  RefreshButton,
  SEVERITIES,
  Severity,
  State,
  Table,
  useLogPages,
} from "./common";
import type { EventSearch, EventsPage, LogDraft } from "./types";

function toBody(d: LogDraft, now: number): EventSearch {
  return clean({ ...periodRange(d.period, d.from, d.to, now), kind: d.kind, severity: d.severity || undefined, ip: d.ip }) as EventSearch;
}

export function EventLog({ initial, onApply }: { initial: LogDraft; onApply: (d: LogDraft) => void }) {
  const [draft, setDraft] = useState(initial);
  const [applied, setApplied] = useState(initial);
  const [now, setNow] = useState(() => Date.now());
  const [open, setOpen] = useState<Set<number>>(() => new Set());
  const [kinds, setKinds] = useState<string[]>([]);
  const body = useMemo(() => toBody(applied, now), [applied, now]);
  const q = useLogPages<EventsPage>("events", "admin.security.search", body as Record<string, unknown>, 100);
  const rows = useMemo(() => q.data?.pages.flatMap((p) => p.items) ?? [], [q.data]);

  // Arten aus der Antwort merken, damit die Auswahl beim Filtern nicht schrumpft.
  const serverKinds = q.data?.pages[0]?.kinds;
  useEffect(() => {
    if (serverKinds?.length) setKinds((prev) => [...new Set([...prev, ...serverKinds])]);
  }, [serverKinds]);
  const kindOptions = useMemo(
    () => [...new Set([...kinds, ...(applied.kind ? [applied.kind] : [])])].sort((a, b) => kindLabel(a).localeCompare(kindLabel(b), "de-CH")),
    [kinds, applied.kind],
  );

  const apply = (next: LogDraft) => {
    setDraft(next);
    setApplied(next);
    setNow(Date.now());
    onApply(next);
  };
  const change = (patch: Partial<LogDraft>, immediate = false) => {
    const next = { ...draft, ...patch };
    if (immediate && next.period !== "custom") apply(next);
    else setDraft(next);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    apply(draft);
  };
  const refresh = () => (isRelative(applied.period) ? setNow(Date.now()) : void q.refetch());
  const toggle = (id: number) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const dirty = JSON.stringify(draft) !== JSON.stringify(applied);
  const filtered = JSON.stringify(applied) !== JSON.stringify(DEFAULT_LOG);

  const exportCsv = () =>
    downloadCsv(
      `sicherheitsprotokoll-${fileStamp()}.csv`,
      ["Zeit", "Art", "Schwere", "Person", "IP", "Land", "Gerät", "User-Agent", "Details"],
      rows.map((e) => [e.createdAt, e.kind, e.severity, e.user, e.ip, e.country, e.deviceId, e.userAgent, e.details === null || e.details === undefined ? "" : JSON.stringify(e.details)]),
    );

  return (
    <>
      <form className="sec-filters" onSubmit={submit} aria-label="Protokoll filtern">
        <label className="field">
          <span>Art</span>
          <select className="input" value={draft.kind} onChange={(e) => change({ kind: e.target.value }, true)}>
            <option value="">Alle</option>
            {kindOptions.map((k) => (
              <option key={k} value={k}>{kindLabel(k) === k ? k : `${kindLabel(k)} (${k})`}</option>
            ))}
          </select>
        </label>
        <label className="field narrow">
          <span>Schwere</span>
          <select className="input" value={draft.severity} onChange={(e) => change({ severity: e.target.value as LogDraft["severity"] }, true)}>
            <option value="">Alle</option>
            {SEVERITIES.map((s) => (
              <option key={s.id} value={s.id}>{s.label}</option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>IP-Adresse</span>
          <input className="input sec-mono" value={draft.ip} onChange={(e) => change({ ip: e.target.value })} maxLength={45} spellCheck={false} autoComplete="off" />
        </label>
        <PeriodFields period={draft.period} from={draft.from} to={draft.to} onChange={(p) => change(p, p.period !== undefined)} />
        <div className="sec-filter-actions">
          <button type="submit" className={`btn btn-sm${dirty ? " btn-dark" : ""}`}>
            <Icon name="search" size={14} />
            Anwenden
          </button>
          {(filtered || dirty) && (
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => apply(DEFAULT_LOG)}>
              Zurücksetzen
            </button>
          )}
        </div>
      </form>

      <div className="sec-bar">
        <span className="muted small">{q.data ? `${fmtNum(rows.length)} Einträge geladen${q.hasNextPage ? ", ältere vorhanden" : ""}` : ""}</span>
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
            label="Sicherheitsprotokoll"
            tall
            dim={q.isFetching && !q.isFetchingNextPage}
            empty={rows.length === 0}
            head={
              <tr>
                <th className="sec-col-toggle"><span className="sr-only">Details</span></th>
                <th>Zeit</th>
                <th>Art</th>
                <th>Schwere</th>
                <th>Person</th>
                <th>IP-Adresse</th>
                <th>Land</th>
              </tr>
            }
          >
            {rows.map((e) => {
              const isOpen = open.has(e.id);
              const detailId = `sec-ev-${e.id}`;
              return (
                <Fragment key={e.id}>
                  <tr className={`${e.severity === "high" ? "sec-row-high" : ""}${isOpen ? " sec-row-open" : ""}`}>
                    <td className="sec-col-toggle">
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm sec-expand"
                        aria-expanded={isOpen}
                        aria-controls={isOpen ? detailId : undefined}
                        aria-label={isOpen ? "Details ausblenden" : "Details anzeigen"}
                        onClick={() => toggle(e.id)}
                      >
                        <Icon name="chevron" size={14} />
                      </button>
                    </td>
                    <td className="nowrap sec-mono-num">{fmtTimeSec(e.createdAt)}</td>
                    <td><Kind kind={e.kind} /></td>
                    <td><Severity s={e.severity} /></td>
                    <td>{e.user ?? <span className="muted">–</span>}</td>
                    <td className="nowrap"><IpLink ip={e.ip} /></td>
                    <td><Country code={e.country} /></td>
                  </tr>
                  {isOpen && (
                    <tr className="sec-detail" id={detailId}>
                      <td colSpan={7}>
                        <dl className="sec-dl">
                          <dt>Eintrag</dt>
                          <dd><code>#{e.id}</code></dd>
                          <dt>Gerät</dt>
                          <dd>{e.deviceId ? <code>{e.deviceId}</code> : "–"}</dd>
                          <dt>User-Agent</dt>
                          <dd className="sec-break">{e.userAgent || "–"}</dd>
                        </dl>
                        <pre className="sec-json">{fmtJson(e.details)}</pre>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </Table>
          <LoadMore hasNext={q.hasNextPage} loading={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()} />
        </>
      )}
    </>
  );
}
