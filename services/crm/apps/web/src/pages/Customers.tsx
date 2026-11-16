/** Kundenkartei: alle Personen, Register A–Z, Suche nach Name, E-Mail und Telefon, neue erfassen. */
import { useCallback, useEffect, useState } from "react";
import { keepPreviousData, useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { call, type SessionUser } from "../lib/api";
import { Avatar, Icon } from "../components/Icon";
import { boardKey, type BoardData } from "./Board";
import { CustomerPanel, StageChip } from "./customers/CustomerPanel";
import { NewCustomerDialog } from "./customers/NewCustomerDialog";
import { customerError, customerListKey, FILTERS, fmtAgo, fmtDateTime, fmtPaid, LETTERS, type CustomerPage, type CustomerRow, type Filter } from "./customers/shared";
import "../customers.css";

const PAGE_SIZE = 60;
const VIEW_KEY = "crm.kunden.ansicht";
type View = "kartei" | "tabelle";

/** Merkt sich nur die Ansicht (Kartei oder Tabelle) im Browser, nie Daten. */
function useViewMode(): [View, (v: View) => void] {
  const [view, setView] = useState<View>(() => {
    try {
      return localStorage.getItem(VIEW_KEY) === "tabelle" ? "tabelle" : "kartei";
    } catch {
      return "kartei";
    }
  });
  const change = useCallback((v: View) => {
    setView(v);
    try {
      localStorage.setItem(VIEW_KEY, v);
    } catch {
      // Speicher gesperrt: Ansicht gilt nur bis zum Neuladen
    }
  }, []);
  return [view, change];
}

function useDebounced<T>(value: T, ms: number) {
  const [out, setOut] = useState(value);
  useEffect(() => {
    const t = window.setTimeout(() => setOut(value), ms);
    return () => window.clearTimeout(t);
  }, [value, ms]);
  return out;
}

const cardsText = (n: number) => (n === 0 ? "keine Karte" : n === 1 ? "1 Karte" : `${n} Karten`);

function CustomerCard({ c, onOpen }: { c: CustomerRow; onOpen: (id: string) => void }) {
  const deal = c.openDeal ?? c.latestDeal;
  return (
    <li>
      <button type="button" className="cust-card" onClick={() => onOpen(c.id)}>
        <span className="cust-card-top">
          <Avatar name={c.name} size={40} />
          <span className="cust-card-who">
            <span className="cust-card-name">{c.name}</span>
            <span className="cust-card-line">
              <Icon name="mail" size={13} />
              <span className="cust-ellipsis">{c.email ?? "–"}</span>
              {c.extraEmails > 0 && <span className="cust-more" title="Weitere Adressen">+{c.extraEmails}</span>}
            </span>
            <span className="cust-card-line">
              <Icon name="phone" size={13} />
              <span className="cust-ellipsis">{c.phone ?? "–"}</span>
            </span>
          </span>
        </span>
        <span className="cust-card-mid">
          {deal ? <StageChip stage={deal.stage} /> : <span className="chip outline">ohne Karte</span>}
          {c.deals > 0 && <span className="cust-count">{cardsText(c.deals)}</span>}
        </span>
        <span className="cust-card-foot">
          <span title={fmtDateTime(c.lastActivity)}>
            <Icon name="clock" size={13} />
            {fmtAgo(c.lastActivity)}
          </span>
          {c.paid.length > 0 && (
            <span className="cust-paid" title="Bezahlt">
              <Icon name="euro" size={13} />
              {fmtPaid(c.paid)}
            </span>
          )}
        </span>
      </button>
    </li>
  );
}

function CustomerTable({ rows, onOpen }: { rows: CustomerRow[]; onOpen: (id: string) => void }) {
  return (
    <div className="table-wrap">
      <table className="cust-table">
        <thead>
          <tr>
            <th scope="col">Name</th>
            <th scope="col">Kontakt</th>
            <th scope="col">Stand</th>
            <th scope="col">Karten</th>
            <th scope="col">Zuletzt</th>
            <th scope="col">Bezahlt</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((c) => {
            const deal = c.openDeal ?? c.latestDeal;
            return (
              <tr key={c.id} onClick={() => onOpen(c.id)}>
                <td>
                  <button
                    type="button"
                    className="cust-row-open"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpen(c.id);
                    }}
                  >
                    <Avatar name={c.name} size={26} />
                    <span className="cust-ellipsis">{c.name}</span>
                  </button>
                </td>
                <td>
                  <span className="cust-td-contact">
                    <span className="cust-ellipsis" title={c.email ?? undefined}>{c.email ?? "–"}</span>
                    {c.extraEmails > 0 && <span className="cust-more">+{c.extraEmails}</span>}
                  </span>
                  {c.phone && <small className="cust-sub">{c.phone}</small>}
                </td>
                <td>{deal ? <StageChip stage={deal.stage} /> : <span className="muted">–</span>}</td>
                <td className="nowrap">{c.deals}</td>
                <td className="nowrap" title={fmtDateTime(c.lastActivity)}>{fmtAgo(c.lastActivity)}</td>
                <td className="nowrap">{fmtPaid(c.paid)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function Customers({ user: _user }: { user: SessionUser }) {
  const qc = useQueryClient();
  // Spalten und Personen für das Kartenpanel; dieselbe Abfrage wie das Board
  const board = useQuery({ queryKey: boardKey, queryFn: () => call<BoardData>("board.get") });
  const [search, setSearch] = useState("");
  const q = useDebounced(search.trim(), 300);
  const [filter, setFilter] = useState<Filter>("alle");
  const [letter, setLetter] = useState<string | null>(null);
  const [view, setView] = useViewMode();
  const [openId, setOpenId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | undefined>();
  const [creating, setCreating] = useState(false);

  // Live-Ereignisse (und Änderungen in Kartenpanels) erklären das Board für veraltet; dann auch die Liste neu laden
  useEffect(
    () =>
      qc.getQueryCache().subscribe((event) => {
        if (event.type === "updated" && event.action.type === "invalidate" && event.query.queryKey[0] === boardKey[0]) {
          void qc.invalidateQueries({ queryKey: customerListKey });
        }
      }),
    [qc],
  );

  const list = useInfiniteQuery({
    queryKey: [...customerListKey, { q, filter, letter }],
    queryFn: ({ pageParam }) =>
      call<CustomerPage>("customers.list", {
        ...(q ? { q } : {}),
        filter,
        ...(letter ? { letter } : {}),
        ...(pageParam ? { before: pageParam } : {}),
        limit: PAGE_SIZE,
      }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next,
    placeholderData: keepPreviousData,
  });

  const first = list.data?.pages[0];
  const rows = list.data?.pages.flatMap((p) => p.items) ?? [];
  const letters = first?.letters ?? {};
  const all = Object.values(letters).reduce((a, n) => a + n, 0);

  const open = useCallback((id: string) => {
    setNotice(undefined);
    setOpenId(id);
  }, []);
  const close = useCallback(() => {
    setOpenId(null);
    setNotice(undefined);
  }, []);
  const closeCreate = useCallback(() => setCreating(false), []);

  const created = (id: string, existed: boolean) => {
    setCreating(false);
    setOpenId(id);
    setNotice(existed ? "Diese E-Mail-Adresse ist schon erfasst. Hier ist die bestehende Person." : undefined);
  };

  return (
    <>
      <header className="page-head">
        <div>
          <div className="eyebrow">Kartei</div>
          <h1>Kunden</h1>
          <div className="cust-filters" role="group" aria-label="Filter">
            {FILTERS.map((f) => (
              <button key={f.id} type="button" className={`cust-filter${filter === f.id ? " active" : ""}`} aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>
                {f.label}
              </button>
            ))}
          </div>
        </div>
        <div className="page-actions cust-actions">
          <label className="search">
            <Icon name="search" />
            <input className="input" type="search" placeholder="Name, E-Mail, Telefon" value={search} onChange={(e) => setSearch(e.target.value)} maxLength={100} aria-label="Kunden suchen" />
          </label>
          <button className="btn btn-primary" onClick={() => setCreating(true)}>
            <Icon name="plus" />
            Neuer Kunde
          </button>
        </div>
      </header>

      <div className="page-body">
        <nav className="cust-letters" aria-label="Anfangsbuchstabe">
          <button type="button" className={`cust-letter cust-letter-all${letter === null ? " active" : ""}`} aria-pressed={letter === null} onClick={() => setLetter(null)}>
            Alle<small>{first ? all : ""}</small>
          </button>
          {LETTERS.map((l) => {
            const n = letters[l] ?? 0;
            return (
              <button
                key={l}
                type="button"
                className={`cust-letter${letter === l ? " active" : ""}`}
                aria-pressed={letter === l}
                aria-label={`${l === "#" ? "Andere Zeichen" : l}: ${n}`}
                disabled={n === 0 && letter !== l}
                onClick={() => setLetter(letter === l ? null : l)}
              >
                {l}
                <small aria-hidden="true">{n || ""}</small>
              </button>
            );
          })}
        </nav>

        <div className="cust-bar">
          <p className="cust-total" role="status">
            {!first ? "" : first.total === 1 ? "1 Person" : `${first.total} Personen`}
          </p>
          <div className="cust-view" role="group" aria-label="Ansicht">
            <button type="button" className={`cust-view-btn${view === "kartei" ? " active" : ""}`} aria-pressed={view === "kartei"} onClick={() => setView("kartei")}>
              <Icon name="users" size={16} />
              Kartei
            </button>
            <button type="button" className={`cust-view-btn${view === "tabelle" ? " active" : ""}`} aria-pressed={view === "tabelle"} onClick={() => setView("tabelle")}>
              <Icon name="form" size={16} />
              Tabelle
            </button>
          </div>
        </div>

        {first?.phoneLimited && (
          <div className="banner info">
            <Icon name="alert" />
            Telefonsuche unvollständig. Bitte genauer suchen oder kurz warten.
          </div>
        )}

        {list.isLoading ? (
          <div className="loading"><span className="spinner" />Wird geladen …</div>
        ) : list.error && !list.data ? (
          <div className="banner danger"><Icon name="alert" />{customerError(list.error)}</div>
        ) : rows.length === 0 ? (
          <div className="empty">
            <Icon name="users" size={28} />
            {q || letter || filter !== "alle" ? "Keine Treffer." : "Noch keine Kunden."}
          </div>
        ) : (
          <div className={`cust-results${list.isPlaceholderData ? " stale" : ""}`} aria-busy={list.isFetching}>
            {view === "kartei" ? (
              <ul className="cust-grid">
                {rows.map((c) => (
                  <CustomerCard key={c.id} c={c} onOpen={open} />
                ))}
              </ul>
            ) : (
              <CustomerTable rows={rows} onOpen={open} />
            )}
            {list.hasNextPage && (
              <div className="cust-more-wrap">
                <button type="button" className="btn" onClick={() => void list.fetchNextPage()} disabled={list.isFetchingNextPage}>
                  {list.isFetchingNextPage ? "Lädt …" : "Mehr laden"}
                </button>
              </div>
            )}
            {list.error && <div className="banner danger"><Icon name="alert" />{customerError(list.error)}</div>}
          </div>
        )}
      </div>

      {openId && <CustomerPanel id={openId} board={board.data} boardUpdatedAt={board.dataUpdatedAt} notice={notice} onOpenCustomer={open} onClose={close} />}
      {creating && <NewCustomerDialog stages={board.data?.stages ?? []} onClose={closeCreate} onDone={created} />}
    </>
  );
}
