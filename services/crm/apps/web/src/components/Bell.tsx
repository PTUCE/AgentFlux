import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { call, type SessionUser } from "../lib/api";
import { Icon } from "./Icon";
import { useSyncState, type SyncState } from "./SyncStatus";

export const notificationsKey = ["notifications"];

interface Notifications {
  attention: { dealId: string; name: string; stage: string; note: string | null; byMe: boolean; byName: string | null; at: string }[];
}

const SOURCE_LABEL: Record<string, string> = { postfach: "Postfach", calendly: "Calendly", bexio: "Bexio", zoom: "Zoom" };
const fmtWhen = (iso: string) => new Date(iso).toLocaleString("de-CH", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

/** Abgleiche, die gerade nicht laufen (gleiche Regel wie die roten Felder über dem Board). */
export function syncProblems(state: SyncState | undefined) {
  if (!state?.live) return [];
  return state.sources
    .filter((s) => s.enabled)
    .flatMap((s) => {
      const stale = !s.lastOkAt || Date.now() - new Date(s.lastOkAt).getTime() > s.everyMs * 3;
      if (!s.lastError && !stale) return [];
      const label = SOURCE_LABEL[s.name] ?? s.name;
      return [
        {
          name: s.name,
          title: s.lastError ? `${label}: letzter Abgleich fehlgeschlagen` : `${label}: ${s.lastOkAt ? `seit ${fmtWhen(s.lastOkAt)} kein Abgleich` : "noch nie abgeglichen"}`,
          detail: s.lastError,
        },
      ];
    });
}

export function Bell({ user }: { user: SessionUser }) {
  const seenKey = `crm.glocke.gesehen.${user.id}`;
  const [open, setOpen] = useState(false);
  /** Zeitpunkt, bis zu dem Achtung-Markierungen als gesehen gelten (beim Öffnen festgehalten, damit „neu“ sichtbar bleibt). */
  const [seenAt, setSeenAt] = useState(() => localStorage.getItem(seenKey) ?? "");
  const [shownSince, setShownSince] = useState(seenAt);
  const wrap = useRef<HTMLDivElement>(null);
  const { data } = useQuery({ queryKey: notificationsKey, queryFn: () => call<Notifications>("notifications.list"), refetchInterval: 60_000 });
  const sync = useSyncState();

  const attention = data?.attention ?? [];
  const problems = syncProblems(sync.data);
  const isNewAttention = (a: Notifications["attention"][number], since: string) => !a.byMe && (!since || a.at > since);
  const total = problems.length + attention.length;
  const hasNew = problems.length > 0 || attention.some((a) => isNewAttention(a, seenAt));

  const toggle = () => {
    if (open) return setOpen(false);
    setShownSince(seenAt);
    const now = new Date().toISOString();
    localStorage.setItem(seenKey, now);
    setSeenAt(now);
    setOpen(true);
  };

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const go = (hash: string) => {
    setOpen(false);
    window.location.hash = hash;
  };

  return (
    <div className="bell-wrap" ref={wrap}>
      <button
        type="button"
        className={`bell${hasNew ? " has-new" : ""}${open ? " open" : ""}`}
        onClick={toggle}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={total ? `Warnungen: ${total}${hasNew ? ", davon neue" : ""}` : "Warnungen: keine"}
        title={total ? `${total} ${total === 1 ? "Warnung" : "Warnungen"}${hasNew ? " (neue dabei)" : ""}` : "Keine Warnungen"}
      >
        <Icon name="bell" size={19} />
        {total > 0 && <span className="bell-count">{total > 99 ? "99+" : total}</span>}
      </button>
      {open && (
        <div className="bell-panel" role="dialog" aria-label="Warnungen">
          <div className="bell-head">
            <strong>Warnungen</strong>
            <span className="muted small">{total ? `${total} offen` : "keine"}</span>
          </div>
          {total === 0 && (
            <div className="bell-empty">
              <Icon name="check" size={18} />
              Keine Warnungen. Alles in Ordnung.
            </div>
          )}
          {problems.length > 0 && (
            <section className="bell-group">
              <h4>Abgleich</h4>
              {problems.map((p) => (
                <div key={p.name} className="bell-item static sev-high">
                  <Icon name="refresh" size={15} />
                  <span className="bell-text">
                    <span className="bell-title">{p.title}</span>
                    {p.detail && <span className="bell-meta">{p.detail}</span>}
                  </span>
                </div>
              ))}
            </section>
          )}
          {attention.length > 0 && (
            <section className="bell-group">
              <h4>Karten mit Achtung</h4>
              {attention.map((a) => (
                <button key={a.dealId} type="button" className="bell-item attn" onClick={() => go(`#/karte/${a.dealId}`)}>
                  <Icon name="alert" size={15} />
                  <span className="bell-text">
                    <span className="bell-title">
                      {a.name}
                      {isNewAttention(a, shownSince) && <span className="bell-new">neu</span>}
                    </span>
                    <span className="bell-note">{a.note ?? "Muss kontrolliert werden"}</span>
                    <span className="bell-meta">{[a.stage, a.byName, fmtWhen(a.at)].filter(Boolean).join(" · ")}</span>
                  </span>
                </button>
              ))}
            </section>
          )}
        </div>
      )}
    </div>
  );
}
