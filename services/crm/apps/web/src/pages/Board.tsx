/** Kanban-Board mit Drag and Drop. */
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  TouchSensor,
  closestCorners,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { call, errorText, type SessionUser } from "../lib/api";
import { SyncStatus, useSyncState } from "../components/SyncStatus";
import { InboxPanel } from "./Inbox";
import { Avatar, Icon, type IconName } from "../components/Icon";
import { DealPanel, NewDealDialog } from "./DealDialog";
import { Tip } from "../components/Tip";
import { FlowHelp, StepBadge } from "./board/FlowHelp";
import { CardNote } from "./board/CardNote";
import { AttentionBox, AttentionToggle, attentionOf } from "./board/Attention";
import { DEFAULT_FLOW, STAGE_COLOR, STAGE_INFO, cardStatus, flagInfo, isClosedKey, knownFlags, stageKeyOf, stageTitle, visibleFlags, type FlowSettings } from "./board/status";

export interface Stage {
  id: number;
  name: string;
  position: number;
  kind: "open" | "won" | "lost";
  color: string;
  /** Fester Schlüssel der Spalte (anfrage, gebucht, gefuehrt, angebot, nachfassen, gewonnen, bezahlt, verloren). */
  key?: string;
}

export type BookingKind = "kennenlernen" | "coaching";

export interface Card {
  id: string;
  stageId: number;
  position: string;
  name: string;
  concernPreview: string | null;
  budget: string | null;
  source: "formular" | "email" | "hand" | "calendly" | "bexio";
  flags: string[];
  version: number;
  stageSince: string;
  /** Letzte Mail, letzter Termin, letzte Rechnung oder Bewegung. */
  lastActivityAt?: string;
  /** Gesetzt in Bezahlt und Verloren. */
  closedAt?: string | null;
  package: "klein" | "mittel" | "gross" | null;
  program: string | null;
  ownerId: string | null;
  paymentState?: string | null;
  /** Spalte vor der letzten Verschiebung (z. B. Nachfassen «nach Angebot»). */
  cameFromStageId?: number | null;
  /** Nächster kommender Termin aus Calendly. */
  nextBookingAt?: string | null;
  nextBookingKind?: BookingKind | null;
  /** Letzter vergangener Termin, der nicht abgesagt wurde. */
  lastBookingAt?: string | null;
  lastBookingKind?: BookingKind | null;
  /** Letzte automatische Erinnerung an die Person (Termin buchen). */
  lastReminderAt?: string | null;
  /** Wie oft nachgefasst wurde (seit die Karte zuletzt im Ablauf stand). */
  followUps?: number;
  /** Kurznotiz auf der Karte, wer sie zuletzt geändert hat und wann. */
  cardNote?: string | null;
  cardNoteBy?: string | null;
  cardNoteAt?: string | null;
  /** Achtung: etwas stimmt nicht und muss kontrolliert werden; was, wer zuletzt und wann. */
  attention?: boolean;
  attentionNote?: string | null;
  attentionBy?: string | null;
  attentionAt?: string | null;
}

export interface BoardData {
  stages: Stage[];
  deals: Card[];
  users: { id: string; name: string }[];
  settings?: { staleDays: number; followUpDays?: number; autoCloseDays?: number; maxFollowUps?: number };
}

export const boardKey = ["board"];

/** Farbe der Spalte: nach ihrem Schlüssel, sonst die auf dem Server hinterlegte. */
export const stageColor = (stage: Stage | undefined) => {
  const key = stageKeyOf(stage);
  return key ? STAGE_COLOR[key] : stage?.color ?? "#DCD1CA";
};

/** Fristen des Ablaufs aus den Einstellungen, mit den Standardwerten als Rückfall. */
export const flowSettings = (settings: BoardData["settings"]): FlowSettings => ({
  followUpDays: settings?.followUpDays || DEFAULT_FLOW.followUpDays,
  autoCloseDays: settings?.autoCloseDays || DEFAULT_FLOW.autoCloseDays,
  maxFollowUps: settings?.maxFollowUps || DEFAULT_FLOW.maxFollowUps,
});

export const SOURCE: Record<Card["source"], { label: string; icon: IconName }> = {
  formular: { label: "Kontaktformular", icon: "form" },
  email: { label: "E-Mail", icon: "mail" },
  hand: { label: "von Hand", icon: "hand" },
  calendly: { label: "Calendly", icon: "calendar" },
  bexio: { label: "Bexio", icon: "euro" },
};

/** Bezahlt und Verloren zeigen ohne Suche nur, was in den letzten so vielen Tagen dorthin kam. */
const RECENT_CLOSED_DAYS = 30;
const dateFormat = new Intl.DateTimeFormat("de-CH", { day: "numeric", month: "short", year: "numeric" });
const fmtDate = (iso: string | null | undefined) => (iso ? dateFormat.format(new Date(iso)) : "–");
const isClosedStage = (stage: Stage) => isClosedKey(stageKeyOf(stage));

export const PACKAGE_CHIP: Record<NonNullable<Card["package"]>, string> = { klein: "outline", mittel: "petrol", gross: "brand" };

export function daysSince(iso: string) {
  return Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000));
}

interface CardContext {
  stages: Stage[];
  flow: FlowSettings;
  /** Namen der Mitarbeitenden (für «zuletzt geändert von»). */
  users: Map<string, string>;
}

function CardView({ card, stage, ctx, owner, focused = false, onOpen, dragging }: { card: Card; stage: Stage | undefined; ctx: CardContext; owner?: string; focused?: boolean; onOpen?: () => void; dragging?: boolean }) {
  const src = SOURCE[card.source] ?? SOURCE.hand;
  const status = cardStatus(card, stageKeyOf(stage), ctx.stages, ctx.flow);
  const chips = visibleFlags(card.flags, status);
  const explain = [
    [status.turn, status.next].filter(Boolean).join(": "),
    ...knownFlags(card.flags).map((f) => `${flagInfo(f).label}: ${flagInfo(f).tip}`),
    `In dieser Spalte seit ${fmtDate(card.stageSince)} · letzte Aktivität ${fmtDate(card.lastActivityAt ?? card.stageSince)}`,
  ];
  const [noteEditing, setNoteEditing] = useState(false);
  const [attnEditing, setAttnEditing] = useState(false);
  const attention = attentionOf(card);
  return (
    <div className={`deal-card${dragging ? " dragging" : ""}${onOpen ? "" : " static"}`} style={{ "--stage": stageColor(stage) } as React.CSSProperties} onClick={onOpen}>
      <div className="deal-top">
        <Avatar name={card.name} size={30} />
        <div className="deal-who">
          <div className="deal-name" title={card.name}>{card.name}</div>
          <div className="deal-sub">
            <Icon name={src.icon} size={13} />
            <span>
              {src.label}
              {card.program && <> · {card.program}</>}
            </span>
          </div>
        </div>
        {owner && (
          <span className="deal-owner" title={`Zuständig: ${owner}`}>
            <Avatar name={owner} size={22} />
          </span>
        )}
      </div>
      <Tip lines={dragging ? [] : explain} open={focused} className="deal-status-tip">
        <span className={`deal-status ${status.tone}`}>
          <Icon name={status.icon} size={13} />
          <span>{status.text}</span>
        </span>
      </Tip>
      <AttentionBox
        dealId={card.id}
        name={card.name}
        value={attention}
        users={ctx.users}
        editing={attnEditing && !dragging}
        onEditing={setAttnEditing}
        readOnly={dragging}
      />
      <CardNote
        dealId={card.id}
        name={card.name}
        value={{ note: card.cardNote ?? null, by: card.cardNoteBy ?? null, at: card.cardNoteAt ?? null }}
        users={ctx.users}
        editing={noteEditing && !dragging}
        onEditing={setNoteEditing}
        readOnly={dragging}
      />
      {card.concernPreview && <div className="deal-concern">{card.concernPreview}</div>}
      <div className="deal-foot">
        {chips.map((f) => {
          const info = flagInfo(f);
          return (
            <Tip key={f} lines={dragging ? [] : [info.tip]}>
              <span className={`chip flag ${info.tone}`}>{info.label}</span>
            </Tip>
          );
        })}
        {card.package && <span className={`chip ${PACKAGE_CHIP[card.package]}`} title={`Paket ${card.package}`}>{card.package}</span>}
        {card.budget && <span className="chip" title="Budget laut Anfrage">{card.budget}</span>}
        {/* Knöpfe unten rechts, damit der Name oben Platz behält */}
        <span className="deal-actions">
          {!card.cardNote && !noteEditing && !dragging && (
            <button
              type="button"
              className="deal-note-add"
              aria-label={`Kurznotiz für ${card.name} schreiben`}
              title="Kurznotiz schreiben"
              onClick={(e) => {
                e.stopPropagation();
                setNoteEditing(true);
              }}
              onPointerDown={(e) => e.stopPropagation()}
              onKeyDown={(e) => e.stopPropagation()}
            >
              <Icon name="note" size={15} />
            </button>
          )}
          {dragging ? (
            attention.active && <span className="attn-toggle on" aria-hidden="true"><Icon name="alert" size={15} /></span>
          ) : (
            <AttentionToggle name={card.name} on={attention.active || attnEditing} onClick={() => setAttnEditing(true)} />
          )}
        </span>
      </div>
    </div>
  );
}

function SortableCard({ card, stage, ctx, owner, disabled, onOpen }: { card: Card; stage: Stage; ctx: CardContext; owner?: string; disabled: boolean; onOpen: () => void }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: card.id, disabled });
  const [focused, setFocused] = useState(false);
  const style = { transform: CSS.Transform.toString(transform), transition, opacity: isDragging ? 0.35 : 1 };
  return (
    <div
      ref={setNodeRef}
      className="deal-slot"
      data-deal-id={card.id}
      style={style}
      {...attributes}
      {...listeners}
      aria-label={`Karte ${card.name}`}
      onFocus={(e) => setFocused(e.target === e.currentTarget && e.currentTarget.matches(":focus-visible"))}
      onBlur={() => setFocused(false)}
    >
      <CardView card={card} stage={stage} ctx={ctx} owner={owner} focused={focused && !isDragging} onOpen={onOpen} />
    </div>
  );
}

/** In den letzten RECENT_CLOSED_DAYS Tagen abgeschlossen (oder in die Spalte gekommen). */
const recentlyClosed = (c: Card) => daysSince(c.closedAt ?? c.stageSince) < RECENT_CLOSED_DAYS;

/**
 * Welche Karten eine Spalte ohne Suche zeigt: Bezahlt und Verloren die letzten 30 Tage, „Gewonnen“ die Kundinnen
 * mit Aktivität (Termin, Mail, Zahlung) innerhalb von activeDays; alles Ältere auf Wunsch.
 */
function recentFilter(stage: Stage, activeDays: number): ((c: Card) => boolean) | null {
  if (isClosedStage(stage)) return recentlyClosed;
  if (stageKeyOf(stage) === "gewonnen") return (c) => daysSince(c.lastActivityAt ?? c.stageSince) < activeDays;
  return null;
}

function Column({ stage, cards, owners, ctx, activeDays, disabled, searching, onOpen }: { stage: Stage; cards: Card[]; owners: Map<string, string>; ctx: CardContext; activeDays: number; disabled: boolean; searching: boolean; onOpen: (id: string) => void }) {
  const { setNodeRef, isOver } = useDroppable({ id: `stage-${stage.id}` });
  const [showAll, setShowAll] = useState(false);
  const key = stageKeyOf(stage);
  const info = key ? STAGE_INFO[key] : null;
  const closed = isClosedStage(stage);
  const filter = recentFilter(stage, activeDays);
  // Karten mit Achtung bleiben immer sichtbar, auch wenn sie älter sind
  const shown = filter && !showAll && !searching ? cards.filter((c) => c.attention || filter(c)) : cards;
  const hidden = cards.length - shown.length;
  const flagged = cards.filter((c) => c.attention);
  const nextFlag = useRef(0);
  /** Klick auf das Achtung-Symbol der Spalte: zur nächsten markierten Karte springen. */
  const showFlagged = () => {
    const c = flagged[nextFlag.current++ % flagged.length];
    const el = c ? document.querySelector<HTMLElement>(`.deal-slot[data-deal-id="${c.id}"]`) : null;
    if (!el) return;
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    el.classList.remove("attn-flash");
    void el.offsetWidth;
    el.classList.add("attn-flash");
    window.setTimeout(() => el.classList.remove("attn-flash"), 1600);
  };
  const recentText = closed ? `in den letzten ${RECENT_CLOSED_DAYS} Tagen` : `mit Aktivität in den letzten ${activeDays} Tagen`;
  return (
    <section className={`column${isOver ? " over" : ""}${key ? ` column-${key}` : ""}`} aria-label={stage.name} style={{ "--stage": stageColor(stage) } as React.CSSProperties}>
      <header className={`column-head${flagged.length > 0 ? " has-attn" : ""}`}>
        <StepBadge stage={stage} />
        <h3 title={stage.name}>{stageTitle(stage, key)}</h3>
        <span className="column-badges">
          {flagged.length > 0 && (
            <button
              type="button"
              className="column-attn"
              onClick={showFlagged}
              title={`Achtung: ${flagged.length === 1 ? "1 Karte muss" : `${flagged.length} Karten müssen`} kontrolliert werden – klicken zum Hinspringen`}
              aria-label={`${flagged.length} ${flagged.length === 1 ? "Karte" : "Karten"} mit Achtung in ${stage.name}`}
            >
              <Icon name="alert" size={13} />
              {flagged.length}
            </button>
          )}
          <span className="column-count" title={hidden > 0 ? `${shown.length} ${recentText}, ${cards.length} insgesamt` : `${cards.length} ${cards.length === 1 ? "Karte" : "Karten"}`}>
            {hidden > 0 ? `${shown.length} / ${cards.length}` : cards.length}
          </span>
        </span>
        {info && <span className="turn-tag">{info.turn}</span>}
        {info && <p className="column-hint">{info.hint(ctx.flow)}</p>}
      </header>
      <SortableContext items={shown.map((c) => c.id)} strategy={verticalListSortingStrategy}>
        <div ref={setNodeRef} className="column-body">
          {shown.map((c) => (
            <SortableCard key={c.id} card={c} stage={stage} ctx={ctx} owner={c.ownerId ? owners.get(c.ownerId) : undefined} disabled={disabled} onOpen={() => onOpen(c.id)} />
          ))}
          {shown.length === 0 && <div className="drop-hint">{disabled ? "Keine Treffer" : hidden > 0 ? `Nichts ${recentText}` : "Keine Karten"}</div>}
          {filter && !searching && (hidden > 0 || showAll) && cards.length > 0 && (
            <button className="btn btn-sm btn-ghost column-more" onClick={() => setShowAll((v) => !v)} title={showAll ? undefined : `Zeigt auch Karten ohne Aktivität ${recentText}`}>
              {showAll ? "Nur aktuelle" : `${hidden} ältere anzeigen`}
            </button>
          )}
        </div>
      </SortableContext>
    </section>
  );
}

export function Board({ user }: { user: SessionUser }) {
  const qc = useQueryClient();
  const { data, error, isLoading } = useQuery({ queryKey: boardKey, queryFn: () => call<BoardData>("board.get") });
  const [cards, setCards] = useState<Card[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [message, setMessage] = useState("");
  const [query, setQuery] = useState("");
  const [inbox, setInbox] = useState(false);
  const [help, setHelp] = useState(false);
  const sync = useSyncState();

  useEffect(() => {
    if (data && !activeId) setCards(data.deals);
  }, [data, activeId]);

  // Karte aus der Adresse öffnen (#/karte/<id>), z. B. aus der Glocke
  useEffect(() => {
    const fromHash = () => {
      const m = window.location.hash.match(/^#\/karte\/([0-9a-f-]{36})$/i);
      if (m) setOpenId(m[1]!);
    };
    fromHash();
    window.addEventListener("hashchange", fromHash);
    return () => window.removeEventListener("hashchange", fromHash);
  }, []);
  const closeDeal = () => {
    setOpenId(null);
    if (window.location.hash.startsWith("#/karte/")) window.history.replaceState(window.history.state, "", "#/");
  };

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const needle = query.trim().toLowerCase();
  const visible = useMemo(
    () =>
      needle
        ? cards.filter((c) => [c.name, c.concernPreview, c.program, c.cardNote, c.attentionNote].some((t) => (t ?? "").toLowerCase().includes(needle)))
        : cards,
    [cards, needle],
  );

  const byStage = useMemo(() => {
    const map = new Map<number, Card[]>();
    for (const s of data?.stages ?? []) map.set(s.id, []);
    for (const c of visible) map.get(c.stageId)?.push(c);
    return map;
  }, [visible, data]);

  const owners = useMemo(() => new Map((data?.users ?? []).map((u) => [u.id, u.name])), [data]);
  const staleDays = data?.settings?.staleDays ?? 30;
  const flow = useMemo(() => flowSettings(data?.settings), [data]);
  const activeDays = flow.autoCloseDays;
  const ctx = useMemo<CardContext>(() => ({ stages: data?.stages ?? [], flow, users: owners }), [data, flow, owners]);

  const stats = useMemo(() => {
    const kind = new Map((data?.stages ?? []).map((s) => [s.id, s.kind]));
    let open = 0;
    let won = 0;
    let stale = 0;
    let followUp = 0;
    const followUpId = (data?.stages ?? []).find((s) => stageKeyOf(s) === "nachfassen")?.id;
    for (const c of cards) {
      const k = kind.get(c.stageId);
      if (c.stageId === followUpId) followUp++;
      if (k === "open") {
        open++;
        if (daysSince(c.stageSince) >= staleDays) stale++;
      }
      if (k === "won") won++;
    }
    return { open, won, stale, followUp };
  }, [cards, data, staleDays]);

  const stageOf = (id: string | number): number | null => {
    if (typeof id === "string" && id.startsWith("stage-")) return Number(id.slice(6));
    return cards.find((c) => c.id === id)?.stageId ?? null;
  };

  const onDragStart = (e: DragStartEvent) => setActiveId(String(e.active.id));

  const onDragOver = (e: DragOverEvent) => {
    const { active, over } = e;
    if (!over) return;
    const toStage = stageOf(over.id);
    const fromStage = stageOf(active.id);
    if (toStage === null || fromStage === null || toStage === fromStage) return;
    setCards((prev) => prev.map((c) => (c.id === active.id ? { ...c, stageId: toStage } : c)));
  };

  const onDragEnd = async (e: DragEndEvent) => {
    const { active, over } = e;
    setActiveId(null);
    if (!over) return setCards(data?.deals ?? []);
    const id = String(active.id);
    const card = cards.find((c) => c.id === id);
    const toStage = stageOf(over.id);
    if (!card || toStage === null) return;
    // Reihenfolge in der Zielspalte bestimmen
    const column = cards.filter((c) => c.stageId === toStage && c.id !== id);
    let index = column.length;
    if (!String(over.id).startsWith("stage-")) {
      const overIndex = column.findIndex((c) => c.id === over.id);
      if (overIndex >= 0) index = overIndex;
    }
    const afterId = index > 0 ? column[index - 1]!.id : null;
    const beforeId = index < column.length ? column[index]!.id : null;
    const original = data?.deals.find((c) => c.id === id);
    if (original && original.stageId === toStage && column.length === 0) return;
    const reordered = [...column.slice(0, index), { ...card, stageId: toStage }, ...column.slice(index)];
    setCards((prev) => [...prev.filter((c) => c.stageId !== toStage && c.id !== id), ...reordered]);
    try {
      const res = await call<{ conflict?: boolean }>("deal.move", { id, version: card.version, toStageId: toStage, afterId, beforeId });
      if (res.conflict) setMessage("Diese Karte wurde gerade von jemand anderem geändert. Das Board ist aktualisiert.");
    } catch (err) {
      setMessage(errorText(err));
    }
    await qc.invalidateQueries({ queryKey: boardKey });
  };

  const firstName = user.name.split(/\s+/)[0] ?? user.name;

  return (
    <>
      <header className="page-head">
        <div>
          <div className="eyebrow">Verkaufsablauf</div>
          <h1>Guten Tag, {firstName}</h1>
          <div className="stats">
            <span className="stat"><strong>{stats.open}</strong> offen</span>
            <span className="stat"><strong>{stats.won}</strong> gewonnen</span>
            {stats.followUp > 0 && (
              <span className="stat stat-late" title={`Seit ${flow.followUpDays} Tagen keine Reaktion – bitte nachfragen`}>
                <strong>{stats.followUp}</strong> zum Nachfassen
              </span>
            )}
            {stats.stale > 0 && (
              <span className="stat" title={`Offene Karten, die seit ${staleDays} Tagen oder länger in derselben Spalte liegen`}>
                <strong>{stats.stale}</strong> seit {staleDays}+ Tagen ohne Schritt
              </span>
            )}
            <button type="button" className="help-link" onClick={() => setHelp(true)} aria-haspopup="dialog">
              <i aria-hidden="true">?</i>
              Wie funktioniert der Ablauf?
            </button>
          </div>
        </div>
        <div className="page-actions">
          <SyncStatus state={sync.data} onInbox={user.role === "mitarbeit" ? undefined : () => setInbox(true)} />
          <label className="search">
            <Icon name="search" />
            <input className="input" type="search" placeholder="Name, Anliegen, Notiz" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Karten suchen" />
          </label>
          <button className="btn btn-primary" onClick={() => setCreating(true)}>
            <Icon name="plus" />
            Neue Anfrage
          </button>
        </div>
      </header>
      <div className="page-body">
        {message && (
          <div className="banner info">
            <Icon name="alert" />
            {message}
            <button className="btn btn-sm btn-ghost" onClick={() => setMessage("")}>Schliessen</button>
          </div>
        )}
        {needle && <div className="banner info"><Icon name="search" />Suche aktiv: Verschieben ist ausgeschaltet, bis das Suchfeld leer ist.</div>}
        {isLoading ? (
          <div className="loading"><span className="spinner" />Board wird geladen …</div>
        ) : error || !data ? (
          <div className="banner danger"><Icon name="alert" />{errorText(error)}</div>
        ) : (
          <DndContext sensors={sensors} collisionDetection={closestCorners} onDragStart={onDragStart} onDragOver={onDragOver} onDragEnd={onDragEnd}>
            <div className="board-wrap">
              <div className="board" style={{ "--cols": data.stages.length, "--half": Math.ceil(data.stages.length / 2) } as React.CSSProperties}>
                {data.stages.map((stage) => (
                  <Column key={stage.id} stage={stage} cards={byStage.get(stage.id) ?? []} owners={owners} ctx={ctx} activeDays={activeDays} disabled={Boolean(needle)} searching={Boolean(needle)} onOpen={setOpenId} />
                ))}
              </div>
            </div>
            <DragOverlay>
              {activeId
                ? (() => {
                    const c = cards.find((x) => x.id === activeId);
                    const st = data.stages.find((s) => s.id === c?.stageId);
                    return c ? <CardView card={c} stage={st} ctx={ctx} owner={c.ownerId ? owners.get(c.ownerId) : undefined} dragging /> : null;
                  })()
                : null}
            </DragOverlay>
          </DndContext>
        )}
      </div>
      {openId && data && <DealPanel id={openId} stages={data.stages} users={data.users} onClose={closeDeal} />}
      {creating && data && <NewDealDialog stages={data.stages} onClose={() => setCreating(false)} />}
      {inbox && (
        <InboxPanel
          onClose={() => setInbox(false)}
          onOpenDeal={(id) => {
            setInbox(false);
            setOpenId(id);
          }}
        />
      )}
      {help && data && <FlowHelp stages={data.stages} settings={flow} onClose={() => setHelp(false)} />}
    </>
  );
}
