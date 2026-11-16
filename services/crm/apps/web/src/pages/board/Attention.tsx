/**
 * Achtung auf der Karte: etwas stimmt nicht und muss kontrolliert werden.
 * Jede Karte hat oben rechts ein graues Achtung-Symbol. Ein Klick färbt es orange und öffnet das Feld «Was stimmt nicht?».
 * Gespeichert wird mit Enter, «Speichern» oder beim Verlassen des Felds; Esc oder «Abbrechen» verwirft. Eine neue
 * Markierung ohne Text wird beim Verlassen des Felds nicht gesetzt (versehentlicher Klick), mit «Speichern» schon.
 * «Erledigt» entfernt die Markierung, das Symbol wird wieder grau. Hat jemand anderes die Markierung inzwischen geändert,
 * überschreibt der Server nichts, sondern liefert den aktuellen Stand.
 */
import { useEffect, useRef, useState, type KeyboardEvent, type SyntheticEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { call, errorText } from "../../lib/api";
import { Icon } from "../../components/Icon";
import { boardKey, type BoardData } from "../Board";
import { noteMeta } from "./CardNote";

export const ATTENTION_MAX = 500;

export interface AttentionValue {
  active: boolean;
  note: string | null;
  by: string | null;
  at: string | null;
}

interface AttentionFields {
  attention?: boolean;
  attentionNote?: string | null;
  attentionBy?: string | null;
  attentionAt?: string | null;
}

/** Stand der Markierung aus einer Karte (Board) oder der Detailansicht. */
export const attentionOf = (c: AttentionFields): AttentionValue => ({
  active: Boolean(c.attention),
  note: c.attentionNote ?? null,
  by: c.attentionBy ?? null,
  at: c.attentionAt ?? null,
});

interface SaveResult extends Required<AttentionFields> {
  conflict?: true;
  changed?: boolean;
}

/** Ereignisse nicht an die Karte weitergeben: kein Öffnen, kein Ziehen, keine Tastatur-Verschiebung. */
const stop = (e: SyntheticEvent) => e.stopPropagation();

/** Das Symbol oben rechts auf der Karte: grau, orange, solange die Markierung aktiv ist oder das Feld offen ist. */
export function AttentionToggle({ name, on, onClick }: { name: string; on: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      className={`attn-toggle${on ? " on" : ""}`}
      aria-pressed={on}
      aria-label={on ? `Achtung bei ${name}: ansehen oder erledigen` : `Achtung bei ${name} setzen: etwas stimmt nicht`}
      title={on ? "Achtung: muss kontrolliert werden" : "Achtung setzen: etwas stimmt nicht und muss kontrolliert werden"}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      // Fokus im offenen Feld lassen, damit der Klick es nicht erst speichert und schliesst
      onMouseDown={(e) => e.preventDefault()}
      onPointerDown={stop}
      onKeyDown={stop}
    >
      <Icon name="alert" size={15} />
    </button>
  );
}

export function AttentionBox({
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
  value: AttentionValue;
  users: Map<string, string>;
  editing: boolean;
  onEditing: (on: boolean) => void;
  variant?: "card" | "panel";
  readOnly?: boolean;
}) {
  const qc = useQueryClient();
  const [draft, setDraft] = useState(value.note ?? "");
  const [base, setBase] = useState<AttentionValue>(value);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const area = useRef<HTMLTextAreaElement>(null);
  /** Läuft gerade ein Speichern oder wurde verworfen? Verhindert ein zweites Speichern beim Verlassen des Felds. */
  const busy = useRef(false);

  // Beim Öffnen vom aktuellen Stand ausgehen
  useEffect(() => {
    if (!editing) return;
    setDraft(value.note ?? "");
    setBase(value);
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

  const apply = (r: SaveResult) => {
    const patch = { attention: r.attention, attentionNote: r.attentionNote, attentionBy: r.attentionBy, attentionAt: r.attentionAt };
    qc.setQueryData<BoardData>(boardKey, (d) => (d ? { ...d, deals: d.deals.map((c) => (c.id === dealId ? { ...c, ...patch } : c)) } : d));
    qc.setQueryData<Record<string, unknown>>(["deal", dealId], (d) => (d ? { ...d, ...patch } : d));
  };

  const send = async (active: boolean, note: string | null) => {
    busy.current = true;
    setSaving(true);
    setError("");
    try {
      const r = await call<SaveResult>("deal.setAttention", { id: dealId, active, note, previous: { active: base.active, note: base.note } });
      apply(r);
      if (r.conflict) {
        const current = attentionOf(r);
        setBase(current);
        setDraft(current.note ?? "");
        setError(
          current.active
            ? "Jemand hat diese Markierung inzwischen geändert. Hier ist der aktuelle Stand – bitte prüfen und nochmals speichern."
            : "Jemand hat diese Markierung inzwischen erledigt. Zum erneuten Setzen nochmals speichern.",
        );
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

  const save = () => {
    if (busy.current) return;
    const next = draft.trim();
    if (base.active && next === (base.note ?? "")) {
      busy.current = true;
      return onEditing(false);
    }
    void send(true, next || null);
  };

  const resolve = () => {
    if (busy.current) return;
    void send(false, null);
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
      save();
    }
  };

  const meta = noteMeta({ note: value.active ? (value.note ?? "–") : null, by: value.by, at: value.at }, users);

  if (editing && !readOnly) {
    return (
      <div className={`attn-box editing ${variant}`} onClick={stop} onPointerDown={stop} onMouseDown={stop} onTouchStart={stop} onKeyDown={stop}>
        <label className="attn-label" htmlFor={`attn-${variant}-${dealId}`}>
          <Icon name="alert" size={13} />
          Was stimmt nicht?
        </label>
        <textarea
          ref={area}
          id={`attn-${variant}-${dealId}`}
          className="input"
          rows={variant === "panel" ? 4 : 3}
          maxLength={ATTENTION_MAX}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKey}
          onBlur={(e) => {
            // Klick auf die Knöpfe behält den Fokus (onMouseDown unten); sonst beim Verlassen speichern
            if (busy.current || e.currentTarget.parentElement?.contains(e.relatedTarget as Node | null)) return;
            // Neue Markierung ohne Text: wohl ein versehentlicher Klick, nichts setzen
            if (!base.active && !draft.trim()) return cancel();
            save();
          }}
          placeholder="z. B. «Rechnung ist bezahlt, Karte steht noch in Gewonnen»"
          aria-label={`Was bei ${name} nicht stimmt`}
          title="Enter speichert · Shift+Enter neue Zeile · Esc verwirft"
          readOnly={saving}
        />
        <div className="attn-actions">
          {base.active && (
            <button type="button" className="btn btn-sm attn-done" onMouseDown={(e) => e.preventDefault()} onClick={resolve} disabled={saving} title="Kontrolliert: Markierung entfernen">
              <Icon name="check" size={14} />
              Erledigt
            </button>
          )}
          <span className="attn-count" aria-live="polite">{draft.length > ATTENTION_MAX - 100 ? `${draft.length}/${ATTENTION_MAX}` : ""}</span>
          <button type="button" className="btn btn-sm btn-ghost" onMouseDown={(e) => e.preventDefault()} onClick={cancel} disabled={saving}>
            Abbrechen
          </button>
          <button type="button" className="btn btn-sm attn-save" onMouseDown={(e) => e.preventDefault()} onClick={save} disabled={saving}>
            {saving ? "…" : "Speichern"}
          </button>
        </div>
        {error && <div className="attn-error" role="alert">{error}</div>}
      </div>
    );
  }

  if (!value.active) {
    if (variant !== "panel" || readOnly) return null;
    return (
      <button type="button" className="attn-empty" onClick={() => onEditing(true)}>
        <Icon name="alert" size={14} />
        Achtung setzen: etwas stimmt nicht
      </button>
    );
  }

  const open = () => !readOnly && onEditing(true);
  return (
    <div
      className={`attn-box ${variant}`}
      role={readOnly ? undefined : "button"}
      tabIndex={readOnly ? undefined : 0}
      title={readOnly ? undefined : `Achtung${meta ? ` · ${meta}` : ""} – klicken zum Bearbeiten oder Erledigen`}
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
      <Icon name="alert" size={13} />
      <span className={`attn-text${value.note ? "" : " empty"}`}>{value.note ?? "Muss kontrolliert werden"}</span>
      {variant === "panel" && meta && <span className="attn-meta">{meta}</span>}
    </div>
  );
}
