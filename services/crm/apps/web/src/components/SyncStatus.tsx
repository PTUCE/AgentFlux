/** Lebenszeichen der Abgleiche: wann Postfach, Calendly und Bexio zuletzt geprüft wurden. */
import { useQuery } from "@tanstack/react-query";
import { call } from "../lib/api";
import { Icon } from "./Icon";

interface SourceState {
  name: "postfach" | "calendly" | "bexio" | "zoom";
  enabled: boolean;
  everyMs: number;
  lastOkAt: string | null;
  lastError: string | null;
}

export interface SyncState {
  live: boolean;
  sources: SourceState[];
  inboxOpen: number;
}

export const syncKey = ["sync"];

const LABEL: Record<SourceState["name"], string> = { postfach: "Postfach", calendly: "Calendly", bexio: "Bexio", zoom: "Zoom" };

function ago(iso: string) {
  const min = Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
  if (min < 1) return "gerade eben";
  if (min < 60) return `vor ${min} Min.`;
  const h = Math.round(min / 60);
  return h < 24 ? `vor ${h} Std.` : `vor ${Math.round(h / 24)} T.`;
}

export function useSyncState() {
  return useQuery({ queryKey: syncKey, queryFn: () => call<SyncState>("sync.status"), refetchInterval: 60_000 });
}

/** onInbox fehlt für Mitarbeitende: der Eingangskorb ist Admins vorbehalten. */
export function SyncStatus({ state, onInbox }: { state: SyncState | undefined; onInbox?: () => void }) {
  if (!state) return null;
  return (
    <div className="sync-row">
      {!state.live && (
        <span className="chip outline" title="Es werden noch keine echten Daten übernommen">
          <Icon name="lock" size={12} />
          Abgleich noch nicht freigegeben
        </span>
      )}
      {state.live &&
        state.sources
          .filter((s) => s.enabled)
          .map((s) => {
            const stale = !s.lastOkAt || Date.now() - new Date(s.lastOkAt).getTime() > s.everyMs * 3;
            return (
              <span key={s.name} className={`chip ${s.lastError || stale ? "danger" : "ok"}`} title={s.lastError ?? undefined}>
                <Icon name={s.lastError || stale ? "alert" : "check"} size={12} />
                {LABEL[s.name]} {s.lastOkAt ? ago(s.lastOkAt) : "noch nie"}
              </span>
            );
          })}
      {onInbox && (
        <button className={`btn btn-sm${state.inboxOpen ? " btn-dark" : ""}`} onClick={onInbox}>
          <Icon name="inbox" size={15} />
          Eingangskorb{state.inboxOpen ? ` (${state.inboxOpen})` : ""}
        </button>
      )}
    </div>
  );
}
