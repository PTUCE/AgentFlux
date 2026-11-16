/**
 * Kurznotiz auf der Karte: ein kurzer Text je Karte, direkt im Board sichtbar und dort bearbeitbar (auch im Seitenpanel).
 * Gespeichert wird beim Klick auf «Speichern», mit Enter oder beim Verlassen des Felds; Esc verwirft die Änderung.
 * Hat jemand anderes die Notiz inzwischen geändert, überschreibt sie der Server nicht, sondern liefert den aktuellen Stand.
 */
import { useEffect, useRef, useState, type KeyboardEvent, type SyntheticEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { call, errorText } from "../../lib/api";
import { Icon } from "../../components/Icon";
import { boardKey, type BoardData } from "../Board";

export const CARD_NOTE_MAX = 500;

export interface CardNoteValue {
  note: string | null;
  by: string | null;
  at: string | null;
}

interface SaveResult extends CardNoteValue {
  conflict?: true;
  changed?: boolean;
}

const fmtWhen = (iso: string) => new Date(iso).toLocaleString("de-CH", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });

/** Wer die Notiz zuletzt geändert hat und wann, als kurzer Satz. */
export function noteMeta(value: CardNoteValue, users: Map<string, string>): string {
  if (!value.note) return "";
  const who = value.by ? users.get(value.by) : undefined;
  return [who, value.at ? fmtWhen(value.at) : null].filter(Boolean).join(", ");
}

/** Ereignisse im Feld nicht an die Karte weitergeben: kein Öffnen, kein Ziehen, keine Tastatur-Verschiebung. */
const stop = (e: SyntheticEvent) => e.stopPropagation();

export function CardNote({
  dealId,
  name,
  value,
  users,
  editing,
  onEditing,
  variant = "card",
  readOnly = false,
}: {
  dealId: string;
  name: string;
  value: CardNoteValue;
  users: Map<string, string>;
  editing: boolean;
  onEditing: (on: boolean) => void;
  variant?: "card" | "panel";
  readOnly?: boolean;
}) {
  const qc = useQueryClient();
  const [draft, setDraft] = useState(value.note ?? "");
  const [base, setBase] = useState(value.note);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const area = useRef<HTMLTextAreaElement>(null);
  /** Läuft gerade ein Speichern oder wurde verworfen? Verhindert ein zweites Speichern beim Verlassen des Felds. */
  const busy = useRef(false);

  // Beim Öffnen vom aktuellen Stand ausgehen
  useEffect(() => {
    if (!editing) return;
    setDraft(value.note ?? "");
    setBase(value.note);
    setError("");
    busy.current = false;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing]);

  useEffect(() => {
    if (editing && area.current) {
      const el = area.current;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }
  }, [editing]);

  const apply = (r: CardNoteValue) => {
    const patch = { cardNote: r.note, cardNoteBy: r.by, cardNoteAt: r.at };
    qc.setQueryData<BoardData>(boardKey, (d) => (d ? { ...d, deals: d.deals.map((c) => (c.id === dealId ? { ...c, ...patch } : c)) } : d));
    qc.setQueryData<Record<string, unknown>>(["deal", dealId], (d) => (d ? { ...d, ...patch } : d));
  };

  const save = async () => {
    if (busy.current) return;
    const next = draft.trim();
    busy.current = true;
    if (next === (base ?? "")) return onEditing(false);
    setSaving(true);
    setError("");
    try {
      const r = await call<SaveResult>("deal.setCardNote", { id: dealId, note: next || null, previous: base ?? null });
      apply(r);
      if (r.conflict) {
        setBase(r.note);
        setDraft(r.note ?? "");
        setError("Jemand hat die Notiz inzwischen geändert. Hier ist der aktuelle Stand – bitte prüfen und nochmals speichern.");
        busy.current = false;
        return;
      }
      onEditing(false);
      void qc.invalidateQueries({ queryKey: boardKey });
    } catch (err) {
      setError(errorText(err));
      busy.current = false;
    } finally {
      setSaving(false);
    }
  };

  const cancel = () => {
    busy.current = true;
    setDraft(value.note ?? "");
    setError("");
    onEditing(false);
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      cancel();
    } else if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void save();
    }
  };

  const meta = noteMeta(value, users);

  if (editing && !readOnly) {
    return (
      <div className={`card-note editing ${variant}`} onClick={stop} onPointerDown={stop} onMouseDown={stop} onTouchStart={stop} onKeyDown={stop}>
        <textarea
          ref={area}
          className="input"
          rows={variant === "panel" ? 4 : 3}
          maxLength={CARD_NOTE_MAX}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKey}
          onBlur={(e) => {
            // Klick auf «Speichern»/«Abbrechen» behält den Fokus (onMouseDown unten); sonst beim Verlassen speichern
            if (busy.current || e.currentTarget.parentElement?.contains(e.relatedTarget as Node | null)) return;
            void save();
          }}
          placeholder="Kurze Notiz, z. B. «meldet sich nach den Ferien»"
          aria-label={`Kurznotiz für ${name}`}
          title="Enter speichert · Shift+Enter neue Zeile · Esc verwirft"
          readOnly={saving}
        />
        <div className="card-note-actions">
          <span className="card-note-count" aria-live="polite">{draft.length > CARD_NOTE_MAX - 100 ? `${draft.length}/${CARD_NOTE_MAX}` : ""}</span>
          <button type="button" className="btn btn-sm btn-ghost" onMouseDown={(e) => e.preventDefault()} onClick={cancel} disabled={saving}>
            Abbrechen
          </button>
          <button type="button" className="btn btn-sm btn-dark" onMouseDown={(e) => e.preventDefault()} onClick={() => void save()} disabled={saving}>
            {saving ? "…" : "Speichern"}
          </button>
        </div>
        {error && <div className="card-note-error" role="alert">{error}</div>}
      </div>
    );
  }

  if (!value.note) {
    if (variant !== "panel" || readOnly) return null;
    return (
      <button type="button" className="card-note-empty" onClick={() => onEditing(true)}>
        <Icon name="plus" size={14} />
        Kurznotiz schreiben
      </button>
    );
  }

  const open = () => !readOnly && onEditing(true);
  return (
    <div
      className={`card-note ${variant}`}
      role={readOnly ? undefined : "button"}
      tabIndex={readOnly ? undefined : 0}
      title={readOnly ? undefined : `Kurznotiz${meta ? ` · ${meta}` : ""} – klicken zum Bearbeiten`}
      onClick={(e) => {
        e.stopPropagation();
        open();
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          e.stopPropagation();
          open();
        }
      }}
    >
      <Icon name="note" size={13} />
      <span className="card-note-text">{value.note}</span>
      {variant === "panel" && meta && <span className="card-note-meta">{meta}</span>}
    </div>
  );
}
