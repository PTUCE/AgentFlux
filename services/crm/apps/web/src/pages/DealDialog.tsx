/** Detailansicht (Seitenpanel) und Anlegen einer Karte. Mailinhalte und Notizen erscheinen nur als Text. */
import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { call, errorText } from "../lib/api";
import { Avatar, Icon } from "../components/Icon";
import { boardKey, daysSince, flowSettings, PACKAGE_CHIP, SOURCE, stageColor, type BoardData, type Stage } from "./Board";
import { STAGE_INFO, cardStatus, flagInfo, knownFlags, stageKeyOf, type StatusCard } from "./board/status";
import { History, type HistoryEntry } from "./board/History";
import { CardNote } from "./board/CardNote";
import { AttentionBox, attentionOf } from "./board/Attention";

interface Deal {
  id: string;
  stageId: number;
  version: number;
  name: string;
  email: string | null;
  phone: string | null;
  concern: string | null;
  budget: string | null;
  package: "klein" | "mittel" | "gross" | null;
  program: string | null;
  paymentState: string | null;
  ownerId: string | null;
  source: "formular" | "email" | "hand";
  flags: string[];
  createdAt: string;
  /** Kurznotiz auf der Karte (auch im Board sichtbar). */
  cardNote?: string | null;
  cardNoteBy?: string | null;
  cardNoteAt?: string | null;
  attention?: boolean;
  attentionNote?: string | null;
  attentionBy?: string | null;
  attentionAt?: string | null;
  notes: { id: string; author: string; createdAt: string; body: string }[];
  history: { kind: string; fromStage: number | null; toStage: number | null; actorSystem: string | null; signal: string | null; createdAt: string }[];
  /** Lesbarer Verlauf, neueste zuerst. */
  timeline: HistoryEntry[];
  timelineOlder: number;
}

const fmt = (iso: string) => new Date(iso).toLocaleString("de-CH", { dateStyle: "medium", timeStyle: "short" });
const fmtDate = (iso: string) => new Date(iso).toLocaleDateString("de-CH", { dateStyle: "medium" });

function useEscape(onClose: () => void) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
}

function Section({ title, icon, aside, children }: { title: string; icon: Parameters<typeof Icon>[0]["name"]; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="section">
      <div className="section-head">
        <Icon name={icon} size={16} />
        <h3>{title}</h3>
        {aside && <span className="aside">{aside}</span>}
      </div>
      {children}
    </section>
  );
}

function Field({ label, wide, children }: { label: string; wide?: boolean; children: ReactNode }) {
  return (
    <label className={`field${wide ? " wide" : ""}`}>
      <span>{label}</span>
      {children}
    </label>
  );
}

/** Zeitpunkt der letzten Verschiebung, sonst der Anlage. */
function lastMove(d: Deal) {
  let t = new Date(d.createdAt).getTime();
  for (const h of d.history) if (h.kind === "verschoben") t = Math.max(t, new Date(h.createdAt).getTime());
  return new Date(t).toISOString();
}

export function DealPanel({ id, stages, users, onClose }: { id: string; stages: Stage[]; users: { id: string; name: string }[]; onClose: () => void }) {
  const qc = useQueryClient();
  const { data, error, refetch } = useQuery({ queryKey: ["deal", id], queryFn: () => call<Deal>("deal.get", { id }) });
  const [form, setForm] = useState<Partial<Deal>>({});
  const [note, setNote] = useState("");
  const [status, setStatus] = useState("");
  const [saving, setSaving] = useState(false);
  const [marking, setMarking] = useState(false);
  const [noteEditing, setNoteEditing] = useState(false);
  const [attnEditing, setAttnEditing] = useState(false);
  const userNames = useMemo(() => new Map(users.map((u) => [u.id, u.name])), [users]);
  useEscape(onClose);

  useEffect(() => {
    if (data) setForm(data);
  }, [data]);

  // Termine und Fristen kommen vom Board (gleicher Zwischenspeicher, kein zusätzlicher Abruf)
  const board = useQuery<BoardData>({ queryKey: boardKey, queryFn: () => call<BoardData>("board.get"), enabled: false }).data;
  const stage = data ? stages.find((s) => s.id === data.stageId) : undefined;
  const stageKey = stageKeyOf(stage);
  const boardCard = data ? board?.deals.find((c) => c.id === data.id && c.stageId === data.stageId) : undefined;
  const statusCard: StatusCard | null = data ? { ...(boardCard ?? { stageSince: lastMove(data) }), flags: data.flags } : null;
  const flow = flowSettings(board?.settings);
  const cardState = statusCard ? cardStatus(statusCard, stageKey, stages, flow) : null;
  const flags = data ? knownFlags(data.flags) : [];
  const field = (key: keyof Deal) => ({
    className: "input",
    value: (form[key] as string | null | undefined) ?? "",
    onChange: (e: { target: { value: string } }) => setForm((f) => ({ ...f, [key]: e.target.value })),
  });

  const save = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!data) return;
    const changes: Record<string, unknown> = {};
    for (const key of ["name", "email", "phone", "concern", "budget", "program", "paymentState"] as const) {
      const v = (form[key] ?? "") as string;
      const before = (data[key] ?? "") as string;
      if (v !== before) changes[key] = key === "name" ? v : v.trim() === "" ? null : v;
    }
    if ((form.package ?? null) !== data.package) changes.package = form.package || null;
    if ((form.ownerId ?? null) !== data.ownerId) changes.ownerId = form.ownerId || null;
    if (Object.keys(changes).length === 0) return setStatus("Keine Änderungen.");
    setSaving(true);
    try {
      const res = await call<{ conflict?: boolean }>("deal.update", { id, version: data.version, changes });
      setStatus(res.conflict ? "Jemand hat die Karte inzwischen geändert. Die Ansicht ist aktualisiert." : "Gespeichert.");
      await refetch();
      await qc.invalidateQueries({ queryKey: boardKey });
    } catch (err) {
      setStatus(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  /** Sie kam nicht zum Kennenlerngespräch: Markierung «nicht erschienen», Karte nach «Nicht erschienen». */
  const markNoShow = async () => {
    if (!data) return;
    setMarking(true);
    try {
      const res = await call<{ conflict?: boolean }>("deal.markNoShow", { id, version: data.version });
      setStatus(res.conflict ? "Jemand hat die Karte inzwischen geändert. Die Ansicht ist aktualisiert." : "Als nicht erschienen vermerkt.");
      await refetch();
      await qc.invalidateQueries({ queryKey: boardKey });
    } catch (err) {
      setStatus(errorText(err));
    } finally {
      setMarking(false);
    }
  };
  const canMarkNoShow = !!data && (stageKey === "gebucht" || stageKey === "gefuehrt") && !data.flags.includes("nicht erschienen");

  const addNote = async () => {
    if (!note.trim()) return;
    try {
      await call("deal.addNote", { id, body: note });
      setNote("");
      await refetch();
    } catch (err) {
      setStatus(errorText(err));
    }
  };

  const src = data ? SOURCE[data.source] ?? SOURCE.hand : null;

  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <aside className="panel panel-deal" role="dialog" aria-modal="true" aria-label={data?.name ?? "Karte"}>
        <header className="panel-head">
          {data && <Avatar name={data.name} size={44} />}
          <div className="panel-title">
            <h2>{data?.name ?? "Karte"}</h2>
            {data && (
              <div className="panel-meta">
                <span className="chip" style={{ background: `${stageColor(stage)}1a`, color: stageColor(stage) }}>
                  <i className="dot" style={{ background: stageColor(stage) }} />
                  {stage?.name}
                </span>
                {data.package && <span className={`chip ${PACKAGE_CHIP[data.package]}`}>Paket {data.package}</span>}
                {src && (
                  <span className="chip outline">
                    <Icon name={src.icon} size={12} />
                    {src.label}
                  </span>
                )}
                <span>seit {fmtDate(data.createdAt)}</span>
              </div>
            )}
          </div>
          <button className="btn btn-ghost icon-btn" onClick={onClose} aria-label="Schliessen">
            <Icon name="x" />
          </button>
        </header>

        {error ? (
          <div className="panel-body"><div className="banner danger"><Icon name="alert" />{errorText(error)}</div></div>
        ) : !data ? (
          <div className="panel-body"><div className="loading"><span className="spinner" />Wird geladen …</div></div>
        ) : (
          <form className="panel-body" onSubmit={save} id="deal-form">
            <div className="deal-body">
            {cardState && (
              <section className={`deal-state ${cardState.tone}`} aria-label="Stand der Karte" style={{ "--stage": stageColor(stage) } as React.CSSProperties}>
                <div className="deal-state-label">Stand</div>
                <div className="deal-state-main">
                  <Icon name={cardState.icon} size={18} />
                  <strong>{cardState.text}</strong>
                  {cardState.turn && <span className="turn-tag">{cardState.turn}</span>}
                </div>
                <dl className="deal-state-facts">
                  {stageKey && (
                    <>
                      <dt>Spalte</dt>
                      <dd>{stage?.name}: {STAGE_INFO[stageKey].hint(flow)}.</dd>
                    </>
                  )}
                  {cardState.next && (
                    <>
                      <dt>Nächster Schritt</dt>
                      <dd>{cardState.next}</dd>
                    </>
                  )}
                </dl>
                {flags.length > 0 && (
                  <ul className="deal-state-flags">
                    {flags.map((f) => {
                      const info = flagInfo(f);
                      return (
                        <li key={f}>
                          <span className={`chip flag ${info.tone}`}>{info.label}</span>
                          <span>{info.tip}</span>
                        </li>
                      );
                    })}
                  </ul>
                )}
                {canMarkNoShow && (
                  <div className="deal-state-actions">
                    <button type="button" className="btn btn-sm" onClick={markNoShow} disabled={marking}>
                      <Icon name="x" size={15} />
                      Nicht erschienen
                    </button>
                    <span>Sie kam nicht zum Kennenlerngespräch. Die Karte geht nach «Nicht erschienen».</span>
                  </div>
                )}
              </section>
            )}

            <Section title="Achtung" icon="alert" aside="etwas stimmt nicht und muss kontrolliert werden">
              <AttentionBox
                dealId={data.id}
                name={data.name}
                value={attentionOf(data)}
                users={userNames}
                editing={attnEditing}
                onEditing={setAttnEditing}
                variant="panel"
              />
            </Section>

            <Section title="Kurznotiz" icon="note" aside="auf der Karte im Board sichtbar">
              <CardNote
                dealId={data.id}
                name={data.name}
                value={{ note: data.cardNote ?? null, by: data.cardNoteBy ?? null, at: data.cardNoteAt ?? null }}
                users={userNames}
                editing={noteEditing}
                onEditing={setNoteEditing}
                variant="panel"
              />
            </Section>

            <Section title="Kontakt" icon="user">
              <div className="form-grid">
                <Field label="Name" wide><input {...field("name")} required maxLength={120} /></Field>
                <Field label="E-Mail"><input {...field("email")} type="email" maxLength={200} /></Field>
                <Field label="Telefon"><input {...field("phone")} maxLength={40} /></Field>
              </div>
              {(data.email || data.phone) && (
                <div className="contact-links">
                  {data.email && <a className="btn btn-sm" href={`mailto:${data.email}`}><Icon name="mail" size={15} />E-Mail schreiben</a>}
                  {data.phone && <a className="btn btn-sm" href={`tel:${data.phone.replace(/\s+/g, "")}`}><Icon name="phone" size={15} />Anrufen</a>}
                </div>
              )}
            </Section>

            <Section title="Anliegen" icon="note">
              <textarea {...field("concern")} rows={5} maxLength={5000} placeholder="Worum geht es?" />
            </Section>

            <Section title="Vorgang" icon="board" aside={`${daysSince(lastMove(data))} Tage in dieser Spalte`}>
              <div className="form-grid">
                <Field label="Paket">
                  <select className="input" value={form.package ?? ""} onChange={(e) => setForm((f) => ({ ...f, package: (e.target.value || null) as Deal["package"] }))}>
                    <option value="">nicht festgelegt</option>
                    <option value="klein">klein</option>
                    <option value="mittel">mittel</option>
                    <option value="gross">gross</option>
                  </select>
                </Field>
                <Field label="Programm"><input {...field("program")} maxLength={120} placeholder="z. B. Premium Coaching" /></Field>
                <Field label="Budget"><input {...field("budget")} maxLength={40} /></Field>
                <Field label="Zahlungsstand"><input {...field("paymentState")} maxLength={80} placeholder="z. B. 1. Rate bezahlt" /></Field>
                <Field label="Zuständig" wide>
                  <select className="input" value={form.ownerId ?? ""} onChange={(e) => setForm((f) => ({ ...f, ownerId: e.target.value || null }))}>
                    <option value="">niemand</option>
                    {users.map((u) => (
                      <option key={u.id} value={u.id}>{u.name}</option>
                    ))}
                  </select>
                </Field>
              </div>
            </Section>

            <Section title="Notizen" icon="note" aside={data.notes.length ? `${data.notes.length}` : undefined}>
              {data.notes.length === 0 ? (
                <p className="muted">Noch keine Notizen.</p>
              ) : (
                <ul className="timeline">
                  {data.notes.map((n) => (
                    <li key={n.id}>
                      <Avatar name={n.author} size={28} />
                      <div className="grow">
                        <div className="who">{n.author}<span className="when">{fmt(n.createdAt)}</span></div>
                        <div className="note-body pre">{n.body}</div>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              <div className="note-compose">
                <textarea className="input" value={note} onChange={(e) => setNote(e.target.value)} rows={2} placeholder="Notiz schreiben …" maxLength={10000} />
                <button type="button" className="btn btn-sm btn-dark" onClick={addNote} disabled={!note.trim()}>
                  <Icon name="plus" size={15} />
                  Notiz hinzufügen
                </button>
              </div>
            </Section>

            <Section title="Verlauf" icon="history" aside={data.timeline?.length ? "neueste zuerst" : undefined}>
              <History entries={data.timeline ?? []} older={data.timelineOlder ?? 0} stages={stages} />
            </Section>
            </div>
          </form>
        )}

        {data && (
          <footer className="panel-foot">
            <span className="status" role="status">{status}</span>
            <span className="spacer" />
            <button type="button" className="btn" onClick={onClose}>Schliessen</button>
            <button type="submit" form="deal-form" className="btn btn-primary" disabled={saving}>
              <Icon name="check" size={16} />
              {saving ? "Speichert …" : "Speichern"}
            </button>
          </footer>
        )}
      </aside>
    </div>
  );
}

export function NewDealDialog({ stages, onClose }: { stages: Stage[]; onClose: () => void }) {
  const qc = useQueryClient();
  const [form, setForm] = useState({ name: "", email: "", phone: "", concern: "", budget: "", stageId: stages[0]?.id ?? 1 });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEscape(onClose);
  const set = (key: keyof typeof form) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [key]: e.target.value }));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await call("deal.create", {
        name: form.name,
        email: form.email || null,
        phone: form.phone || null,
        concern: form.concern || null,
        budget: form.budget || null,
        stageId: Number(form.stageId),
      });
      await qc.invalidateQueries({ queryKey: boardKey });
      onClose();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };
  return (
    <div className="overlay center" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <form className="modal" role="dialog" aria-modal="true" aria-label="Neue Anfrage" onSubmit={submit}>
        <header className="panel-head">
          <div className="panel-title">
            <h2>Neue Anfrage</h2>
            <div className="panel-meta">Von Hand erfassen, zum Beispiel nach einem Anruf.</div>
          </div>
          <button type="button" className="btn btn-ghost icon-btn" onClick={onClose} aria-label="Schliessen"><Icon name="x" /></button>
        </header>
        <div className="panel-body">
          <div className="form-grid">
            <Field label="Name" wide><input className="input" value={form.name} onChange={set("name")} required maxLength={120} autoFocus /></Field>
            <Field label="E-Mail"><input className="input" value={form.email} onChange={set("email")} type="email" maxLength={200} /></Field>
            <Field label="Telefon"><input className="input" value={form.phone} onChange={set("phone")} maxLength={40} /></Field>
            <Field label="Budget"><input className="input" value={form.budget} onChange={set("budget")} maxLength={40} /></Field>
            <Field label="Spalte">
              <select className="input" value={form.stageId} onChange={set("stageId")}>
                {stages.map((s) => (
                  <option key={s.id} value={s.id}>{s.name}</option>
                ))}
              </select>
            </Field>
            <Field label="Anliegen" wide><textarea className="input" value={form.concern} onChange={set("concern")} rows={4} maxLength={5000} /></Field>
          </div>
          {error && <div className="banner danger"><Icon name="alert" />{error}</div>}
        </div>
        <footer className="panel-foot">
          <span className="spacer" />
          <button type="button" className="btn" onClick={onClose}>Abbrechen</button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            <Icon name="plus" size={16} />
            Anlegen
          </button>
        </footer>
      </form>
    </div>
  );
}
