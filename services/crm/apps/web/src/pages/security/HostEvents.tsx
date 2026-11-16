/**
 * Server: Ereignisse der Server-Überwachung (geschützte Dateien, Anmeldungen am Server, Änderungen an der
 * Überwachung, Ausfälle). Alle Angaben stammen vom Server selbst: nur als Text anzeigen.
 */
import { Fragment, useMemo, useState, type ReactNode } from "react";
import { Icon } from "../../components/Icon";
import { fmtNum, fmtTime, fmtTimeSec, IpLink, kindLabel, LoadMore, RefreshButton, Severity, State, Table, useLogPages } from "./common";
import type { EventSearch, EventsPage, SecurityEvent } from "./types";

const FILTERS: { id: string; label: string }[] = [
  { id: "", label: "Alle" },
  { id: "host.datei", label: "Geschützte Dateien" },
  { id: "host.anmeldung", label: "Anmeldungen am Server" },
  { id: "host.ueberwachung", label: "Überwachung geändert" },
  { id: "host.stumm", label: "Überwachung stumm" },
  { id: "host.wieder_da", label: "Überwachung wieder aktiv" },
  { id: "host.flut", label: "Sehr viele Ereignisse" },
];

const OP_TEXT: Record<string, string> = { lesen: "gelesen", schreiben: "geschrieben", attribute: "Rechte geändert", ausfuehren: "ausgeführt" };

/** Arten ohne handelnde Person (Meldungen des CRM über die Überwachung selbst). */
const NO_PERSON = new Set(["host.stumm", "host.wieder_da", "host.flut"]);

let lastFilter = "";

type Details = Record<string, unknown>;

function details(e: SecurityEvent): Details {
  return e.details && typeof e.details === "object" && !Array.isArray(e.details) ? (e.details as Details) : {};
}
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v : null);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const paths = (d: Details) => (Array.isArray(d.paths) ? d.paths.filter((p): p is string => typeof p === "string" && p !== "") : []);

function Result({ success }: { success: unknown }) {
  if (success === true) return <span className="chip ok"><Icon name="check" size={12} />ok</span>;
  if (success === false) return <span className="chip danger"><Icon name="x" size={12} />fehlgeschlagen</span>;
  return <span className="chip">unbekannt</span>;
}

function What({ e, d }: { e: SecurityEvent; d: Details }) {
  const list = paths(d);
  const cmd = str(d.cmd);
  const op = str(d.op);
  switch (e.kind) {
    case "host.anmeldung":
      return (
        <span className="sec-host-what">
          <Result success={d.success} />
          {str(d.terminal) && <span className="muted small">{str(d.terminal)}</span>}
        </span>
      );
    case "host.stumm": {
      const last = str(d.lastSeenAt);
      return <span>{last ? `Kein Lebenszeichen seit ${fmtTime(last)}` : "Noch nie ein Lebenszeichen"}</span>;
    }
    case "host.wieder_da":
      return <span>Wieder Lebenszeichen{str(d.silentSince) ? ` (still seit ${fmtTime(str(d.silentSince))})` : ""}</span>;
    case "host.flut":
      return <span>{fmtNum(num(d.count))} Ereignisse nur gezählt</span>;
    default:
      if (list.length) {
        return (
          <span className="sec-host-what" title={list.join("\n")}>
            {op && <span className="muted">{OP_TEXT[op] ?? op}:</span>}
            <span className="sec-mono sec-clamp">{list[0]}</span>
            {list.length > 1 && <span className="chip">+{list.length - 1}</span>}
          </span>
        );
      }
      if (cmd) return <span className="sec-mono sec-clamp" title={cmd}>{cmd}</span>;
      return <span className="sec-clamp">{str(d.detail) ?? (op ? (OP_TEXT[op] ?? op) : "–")}</span>;
  }
}

/** Programm kurz: Dateiname des ausgeführten Programms (exe, vom Kernel), sonst der Prozessname; voll im Titel und in den Details. */
function Program({ d }: { d: Details }) {
  const exe = str(d.exe);
  const comm = str(d.comm);
  if (!exe && !comm) return <span className="muted">–</span>;
  const short = exe ? (exe.split("/").filter(Boolean).at(-1) ?? exe) : comm!;
  return (
    <span className="sec-mono sec-clamp" title={exe && comm ? `${exe} (${comm})` : (exe ?? comm ?? "")}>
      {short}
    </span>
  );
}

/** Aufgeklappt: alle Angaben als Text. */
function DetailRow({ e, d, id }: { e: SecurityEvent; d: Details; id: string }) {
  const list = paths(d);
  const kinds = d.kinds && typeof d.kinds === "object" && !Array.isArray(d.kinds) ? Object.entries(d.kinds as Record<string, unknown>) : [];
  const at = str(d.at);
  const last = str(d.last);
  const rows: [string, ReactNode][] = [];
  rows.push(["Eintrag", <code>#{e.id}</code>]);
  rows.push(["Erfasst", fmtTimeSec(e.createdAt)]);
  if (at) rows.push(["Auf dem Server", last && last !== at ? `${fmtTimeSec(at)} bis ${fmtTimeSec(last)}` : fmtTimeSec(at)]);
  if (list.length)
    rows.push([
      "Pfade",
      <ul className="sec-paths">
        {list.map((p, i) => (
          <li key={i}><code className="sec-break">{p}</code></li>
        ))}
      </ul>,
    ]);
  if (str(d.cmd)) rows.push(["Befehl", <code className="sec-break">{str(d.cmd)}</code>]);
  if (str(d.exe)) rows.push(["Programm", <code className="sec-break">{str(d.exe)}</code>]);
  if (str(d.comm)) rows.push(["Prozessname", <code>{str(d.comm)}</code>]);
  if (!NO_PERSON.has(e.kind)) rows.push(["Person", str(d.user) ?? "Systemdienst"]);
  if (str(d.uid)) rows.push(["UID", <code>{str(d.uid)}</code>]);
  if (num(d.pid) !== null) rows.push(["PID", <code>{num(d.pid)}</code>]);
  if (str(d.terminal)) rows.push(["Terminal", <code>{str(d.terminal)}</code>]);
  if (str(d.key)) rows.push(["Regel", <code>{str(d.key)}</code>]);
  if (str(d.detail)) rows.push(["Hinweis", <span className="sec-break">{str(d.detail)}</span>]);
  if (kinds.length) rows.push(["Nach Art", kinds.map(([k, n]) => `${kindLabel(`host.${k}`)}: ${fmtNum(num(n))}`).join(", ")]);
  if (e.kind === "host.flut" && str(d.since) && str(d.until)) rows.push(["Zeitraum", `${fmtTimeSec(str(d.since))} bis ${fmtTimeSec(str(d.until))}`]);
  return (
    <tr className="sec-detail" id={id}>
      <td colSpan={8}>
        <dl className="sec-dl">
          {rows.map(([label, value]) => (
            <Fragment key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </Fragment>
          ))}
        </dl>
      </td>
    </tr>
  );
}

export function HostEvents() {
  const [filter, setFilterState] = useState(lastFilter);
  const [open, setOpen] = useState<Set<number>>(() => new Set());
  const setFilter = (f: string) => {
    lastFilter = f;
    setFilterState(f);
  };
  const body = useMemo<EventSearch>(() => (filter ? { kind: filter } : { kindPrefix: "host." }), [filter]);
  const q = useLogPages<EventsPage>("host", "admin.security.search", body as Record<string, unknown>, 100);
  const rows = useMemo(() => q.data?.pages.flatMap((p) => p.items) ?? [], [q.data]);
  const toggle = (id: number) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <>
      <div className="sec-filters" role="group" aria-label="Server-Ereignisse filtern">
        <label className="field">
          <span>Art</span>
          <select className="input" value={filter} onChange={(e) => setFilter(e.target.value)}>
            {FILTERS.map((f) => (
              <option key={f.id} value={f.id}>{f.label}</option>
            ))}
          </select>
        </label>
      </div>

      <div className="sec-bar">
        <span className="muted small">{q.data ? `${fmtNum(rows.length)} Einträge geladen${q.hasNextPage ? ", ältere vorhanden" : ""}` : ""}</span>
        <span className="spacer" />
        <RefreshButton onClick={() => void q.refetch()} busy={q.isFetching && !q.isFetchingNextPage} />
      </div>
      <div className="sec-bar">
        <p className="hint">
          <Icon name="mail" size={16} />
          Hier steht jedes Ereignis. Eine Warnung mit Mail gibt es nur für: geschützte Dateien direkt auf dem Server (nicht, wenn die CRM-Dienste in ihren Containern ihre eigenen Schlüssel lesen), Anmeldungen ohne IP-Adresse oder von einer Adresse, von der in den letzten 90 Tagen keine erfolgreiche Anmeldung kam, Änderungen an der Überwachung, Ausfall der Überwachung und sehr viele Ereignisse.
        </p>
      </div>

      {!q.data ? (
        <State error={q.error} loading={q.isLoading} />
      ) : (
        <>
          {q.error && <State error={q.error} loading={false} />}
          <div className="sec-host">
            <Table
              label="Ereignisse auf dem Server"
              tall
              dim={q.isFetching && !q.isFetchingNextPage}
              empty={rows.length === 0}
              head={
                <tr>
                  <th className="sec-col-toggle"><span className="sr-only">Details</span></th>
                  <th>Zeit</th>
                  <th>Art</th>
                  <th>Was</th>
                  <th>Programm</th>
                  <th>Person</th>
                  <th>IP-Adresse</th>
                  <th className="num">Anzahl</th>
                </tr>
              }
            >
              {rows.map((e) => {
                const d = details(e);
                const isOpen = open.has(e.id);
                const detailId = `sec-host-${e.id}`;
                const count = e.kind === "host.flut" ? num(d.count) : NO_PERSON.has(e.kind) ? null : num(d.count);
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
                      <td className="sec-mono-num sec-host-time">{fmtTimeSec(str(d.at) ?? e.createdAt)}</td>
                      <td>
                        <span className="sec-host-kind">
                          <span>{kindLabel(e.kind)}</span>
                          <Severity s={e.severity} />
                        </span>
                      </td>
                      <td><What e={e} d={d} /></td>
                      <td><Program d={d} /></td>
                      <td className="nowrap">{NO_PERSON.has(e.kind) ? <span className="muted">–</span> : (str(d.user) ?? <span className="muted">Systemdienst</span>)}</td>
                      <td className="nowrap"><IpLink ip={e.ip} /></td>
                      <td className="num">{count !== null ? fmtNum(count) : <span className="muted">–</span>}</td>
                    </tr>
                    {isOpen && <DetailRow e={e} d={d} id={detailId} />}
                  </Fragment>
                );
              })}
            </Table>
          </div>
          <LoadMore hasNext={q.hasNextPage} loading={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()} />
        </>
      )}
    </>
  );
}
