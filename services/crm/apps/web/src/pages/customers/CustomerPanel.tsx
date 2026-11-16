/** Seitenpanel einer Person: Kontakt (änderbar), Adressen, Karten, Termine, Rechnungen, Notizen, Verlauf. */
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiError, call } from "../../lib/api";
import { Avatar, Icon, type IconName } from "../../components/Icon";
import { boardKey, PACKAGE_CHIP, stageColor, type BoardData, type Stage } from "../Board";
import { DealPanel } from "../DealDialog";
import { History } from "../board/History";
import {
  BOOKING_KIND,
  BOOKING_STATUS,
  customerError,
  customerKey,
  customerListKey,
  fmtAgo,
  fmtDate,
  fmtDateTime,
  fmtDay,
  fmtMoney,
  fmtPaid,
  INVOICE_STATUS,
  label,
  type CustomerDetail,
} from "./shared";

function Section({ title, icon, aside, children }: { title: string; icon: IconName; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="section">
      <div className="section-head">
        <Icon name={icon} size={16} />
        <h3>{title}</h3>
        {aside !== undefined && <span className="aside">{aside}</span>}
      </div>
      {children}
    </section>
  );
}

export function StageChip({ stage }: { stage: Stage }) {
  const color = stageColor(stage);
  return (
    <span className="chip cust-stage" style={{ background: `${color}1a`, color }} title={stage.name}>
      <i className="dot" style={{ background: color }} />
      <span className="cust-stage-name">{stage.name}</span>
    </span>
  );
}

export function CustomerPanel({
  id,
  board,
  boardUpdatedAt,
  notice,
  onOpenCustomer,
  onClose,
}: {
  id: string;
  board: BoardData | undefined;
  boardUpdatedAt: number;
  notice?: string;
  onOpenCustomer: (id: string) => void;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const { data, error, refetch } = useQuery({ queryKey: customerKey(id), queryFn: () => call<CustomerDetail>("customers.get", { id }) });
  const [form, setForm] = useState({ name: "", email: "", phone: "" });
  const [status, setStatus] = useState("");
  const [taken, setTaken] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [dealId, setDealId] = useState<string | null>(null);
  const dealOpen = useRef(false);
  const boardAtDealOpen = useRef(0);
  const closeRef = useRef<HTMLButtonElement>(null);
  dealOpen.current = dealId !== null;

  useEffect(() => {
    if (data) setForm({ name: data.name, email: data.email ?? "", phone: data.phone ?? "" });
  }, [data]);

  useEffect(() => {
    setStatus("");
    setTaken(null);
    setDealId(null);
  }, [id]);

  // Escape schliesst das oberste Fenster: zuerst die Karte, dann die Person
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !dealOpen.current) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Fokus ins Panel, beim Schliessen zurück an die auslösende Stelle
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    return () => before?.focus?.();
  }, []);

  const set = (key: keyof typeof form) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [key]: e.target.value }));

  const save = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!data) return;
    const changes: Record<string, string | null> = {};
    const name = form.name.trim();
    const email = form.email.trim() || null;
    const phone = form.phone.trim() || null;
    if (name !== data.name) changes.name = name;
    if (email !== data.email) changes.email = email;
    if (phone !== data.phone) changes.phone = phone;
    setTaken(null);
    if (Object.keys(changes).length === 0) return setStatus("Keine Änderungen.");
    setSaving(true);
    try {
      await call("customers.update", { id, ...changes });
      setStatus("Gespeichert.");
      await refetch();
      void qc.invalidateQueries({ queryKey: customerListKey });
      void qc.invalidateQueries({ queryKey: boardKey });
    } catch (err) {
      if (err instanceof ApiError && err.code === "email_taken" && typeof err.extra.contactId === "string") {
        // Hinweis mit „Öffnen“ steht direkt beim Kontakt
        setTaken(err.extra.contactId);
        setStatus("");
      } else {
        setStatus(customerError(err));
      }
    } finally {
      setSaving(false);
    }
  };

  const openDeal = (dealId: string) => {
    boardAtDealOpen.current = boardUpdatedAt;
    setDealId(dealId);
  };

  const closeDeal = () => {
    setDealId(null);
    // Nur neu laden, wenn sich auf dem Board etwas geändert hat (jedes Laden steht im Zugriffsprotokoll)
    if (boardUpdatedAt !== boardAtDealOpen.current) void refetch();
  };

  // Stand: offene Karte, sonst die neueste
  const current = data?.deals.find((d) => d.stage.kind === "open") ?? data?.deals[0];
  const dealLabel = (dealId: string | null) => {
    if (!dealId || !data || data.deals.length < 2) return null;
    const d = data.deals.find((x) => x.id === dealId);
    return d ? `Karte vom ${fmtDate(d.createdAt)}` : null;
  };

  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <aside className="panel cust-panel" role="dialog" aria-modal="true" aria-label={data?.name ?? "Person"}>
        <header className="panel-head">
          {data && <Avatar name={data.name} size={44} />}
          <div className="panel-title">
            <h2>{data?.name ?? "Person"}</h2>
            {data && (
              <div className="panel-meta">
                {current && <StageChip stage={current.stage} />}
                <span>Erfasst {fmtDate(data.firstSeenAt)}</span>
                <span>Zuletzt {fmtAgo(data.lastActivity)}</span>
                {data.paid.length > 0 && <span>Bezahlt {fmtPaid(data.paid)}</span>}
              </div>
            )}
          </div>
          <button ref={closeRef} className="btn btn-ghost icon-btn" onClick={onClose} aria-label="Schliessen">
            <Icon name="x" />
          </button>
        </header>

        {error ? (
          <div className="panel-body">
            <div className="banner danger"><Icon name="alert" />{customerError(error)}</div>
          </div>
        ) : !data ? (
          <div className="panel-body"><div className="loading"><span className="spinner" />Wird geladen …</div></div>
        ) : (
          <form className="panel-body" onSubmit={save} id="customer-form">
            {notice && <div className="banner info"><Icon name="alert" />{notice}</div>}

            <Section title="Kontakt" icon="user">
              <div className="form-grid">
                <label className="field wide">
                  <span>Name</span>
                  <input className="input" value={form.name} onChange={set("name")} required maxLength={120} autoComplete="off" />
                </label>
                <label className="field">
                  <span>E-Mail</span>
                  <input className="input" value={form.email} onChange={set("email")} type="email" maxLength={200} autoComplete="off" />
                </label>
                <label className="field">
                  <span>Telefon</span>
                  <input className="input" value={form.phone} onChange={set("phone")} type="tel" maxLength={40} autoComplete="off" />
                </label>
              </div>
              {(data.email || data.phone) && (
                <div className="contact-links">
                  {data.email && <a className="btn btn-sm" href={`mailto:${data.email}`}><Icon name="mail" size={15} />E-Mail schreiben</a>}
                  {data.phone && <a className="btn btn-sm" href={`tel:${data.phone.replace(/[^\d+]/g, "")}`}><Icon name="phone" size={15} />Anrufen</a>}
                </div>
              )}
              {taken && (
                <div className="banner cust-banner-gap">
                  <Icon name="alert" />
                  Diese Adresse gehört schon zu einer anderen Person.
                  <button type="button" className="btn btn-sm" onClick={() => onOpenCustomer(taken)}>Öffnen</button>
                </div>
              )}
            </Section>

            <Section title="Adressen" icon="mail" aside={data.emails.length || undefined}>
              {data.emails.length === 0 ? (
                <p className="muted">Keine E-Mail-Adresse.</p>
              ) : (
                <ul className="cust-list">
                  {data.emails.map((e) => (
                    <li key={e.email}>
                      <a href={`mailto:${e.email}`} className="cust-mail">{e.email}</a>
                      {e.main ? <span className="chip petrol">Haupt</span> : <span className="chip outline">weitere</span>}
                    </li>
                  ))}
                </ul>
              )}
            </Section>

            <Section title="Karten" icon="board" aside={data.deals.length || undefined}>
              {data.deals.length === 0 ? (
                <p className="muted">Keine Karte.</p>
              ) : (
                <ul className="cust-deals">
                  {data.deals.map((d) => (
                    <li key={d.id}>
                      <button
                        type="button"
                        className="cust-deal"
                        style={{ "--stage": stageColor(d.stage) } as React.CSSProperties}
                        onClick={() => openDeal(d.id)}
                        disabled={!board}
                        aria-label={`Karte vom ${fmtDate(d.createdAt)} öffnen, ${d.stage.name}`}
                      >
                        <span className="cust-deal-top">
                          <StageChip stage={d.stage} />
                          <span className="cust-deal-date">vom {fmtDate(d.createdAt)}</span>
                          <Icon name="chevron" size={16} className="cust-deal-go" />
                        </span>
                        <span className="cust-deal-facts">
                          {d.program && <span>{d.program}</span>}
                          {d.budget && <span>Budget {d.budget}</span>}
                          {d.paymentState && <span>{d.paymentState}</span>}
                          {d.package && <span className={`chip ${PACKAGE_CHIP[d.package]}`}>{d.package}</span>}
                          {d.flags.map((f) => (
                            <span key={f} className="chip warn">{f}</span>
                          ))}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </Section>

            <Section title="Termine" icon="calendar" aside={data.bookings.length || undefined}>
              {data.bookings.length === 0 ? (
                <p className="muted">Keine Termine.</p>
              ) : (
                <ul className="cust-list">
                  {data.bookings.map((b) => {
                    const st = BOOKING_STATUS[b.status] ?? { label: label({}, b.status), chip: "outline" };
                    return (
                      <li key={b.id}>
                        <span className="grow">
                          <strong>{label(BOOKING_KIND, b.kind)}</strong>
                          <small className="cust-sub">{fmtDateTime(b.startAt)}</small>
                        </span>
                        <span className={`chip ${st.chip}`}>{st.label}</span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </Section>

            <Section title="Rechnungen" icon="euro" aside={data.paid.length ? `bezahlt ${fmtPaid(data.paid)}` : data.invoices.length || undefined}>
              {data.invoices.length === 0 ? (
                <p className="muted">Keine Rechnungen.</p>
              ) : (
                <ul className="cust-list">
                  {data.invoices.map((i) => {
                    const st = INVOICE_STATUS[i.status] ?? { label: label({}, i.status), chip: "outline" };
                    return (
                      <li key={i.id}>
                        <span className="grow">
                          <strong>{i.number}</strong>
                          <small className="cust-sub">
                            {fmtDay(i.issuedAt)}
                            {i.program && <> · {i.program}</>}
                          </small>
                        </span>
                        <span className="cust-amounts">
                          <span>{fmtMoney(i.total, i.currency)}</span>
                          <small className="cust-sub">bezahlt {fmtMoney(i.paid, i.currency)}</small>
                        </span>
                        <span className={`chip ${st.chip}`}>{st.label}</span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </Section>

            <Section title="Notizen" icon="note" aside={data.notes.length || undefined}>
              {data.notes.length === 0 ? (
                <p className="muted">Keine Notizen.</p>
              ) : (
                <ul className="timeline">
                  {data.notes.map((n) => (
                    <li key={n.id}>
                      <Avatar name={n.author} size={28} />
                      <div className="grow">
                        <div className="who">
                          {n.author}
                          <span className="when">{fmtDateTime(n.createdAt)}</span>
                          {dealLabel(n.dealId) && <span className="when">{dealLabel(n.dealId)}</span>}
                        </div>
                        <div className="note-body pre">{n.body}</div>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </Section>

            <Section title="Verlauf" icon="history" aside={data.timeline?.length ? "neueste zuerst" : undefined}>
              <History entries={data.timeline ?? []} older={data.timelineOlder ?? 0} stages={board?.stages ?? []} dealLabel={dealLabel} />
            </Section>
          </form>
        )}

        {data && (
          <footer className="panel-foot">
            <span className="status" role="status">{status}</span>
            <span className="spacer" />
            <button type="button" className="btn" onClick={onClose}>Schliessen</button>
            <button type="submit" form="customer-form" className="btn btn-primary" disabled={saving}>
              <Icon name="check" size={16} />
              {saving ? "Speichert …" : "Speichern"}
            </button>
          </footer>
        )}
      </aside>
      {dealId && board && <DealPanel id={dealId} stages={board.stages} users={board.users} onClose={closeDeal} />}
    </div>
  );
}
