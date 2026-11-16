/** Sicherheitszentrale, nur für Superadmins. */
import { useCallback, useEffect, useMemo, useState, type KeyboardEvent } from "react";
import "../security.css";
import { AccessLog } from "./security/AccessLog";
import { Alerts } from "./security/Alerts";
import { DEFAULT_CONNECTIONS, DEFAULT_LOG, DEFAULT_LOGINS, SecurityNavProvider, useAdmin, type Jump, type TabId } from "./security/common";
import { Connections } from "./security/Connections";
import { Devices } from "./security/Devices";
import { EventLog } from "./security/EventLog";
import { HostEvents } from "./security/HostEvents";
import { IpPanel } from "./security/IpPanel";
import { Logins } from "./security/Logins";
import { Overview } from "./security/Overview";
import { Sessions } from "./security/Sessions";
import type { ConnectionsDraft, LogDraft, LoginsDraft, Overview as OverviewCounts } from "./security/types";

const TABS: { id: TabId; label: string; slug: string }[] = [
  { id: "overview", label: "Übersicht", slug: "" },
  { id: "connections", label: "Verbindungen", slug: "verbindungen" },
  { id: "logins", label: "Anmeldungen", slug: "anmeldungen" },
  { id: "host", label: "Server", slug: "server" },
  { id: "log", label: "Protokoll", slug: "protokoll" },
  { id: "alerts", label: "Warnungen", slug: "warnungen" },
  { id: "devices", label: "Geräte", slug: "geraete" },
  { id: "sessions", label: "Sitzungen", slug: "sitzungen" },
  { id: "access", label: "Zugriffe", slug: "zugriffe" },
];

/** Reiter aus der Adresse (#/sicherheit/verbindungen), damit Neuladen auf dem Reiter bleibt. */
function tabFromHash(): TabId {
  const slug = window.location.hash.replace(/^#\/sicherheit\/?/, "").split(/[/?]/)[0] ?? "";
  return TABS.find((t) => t.slug && t.slug === slug)?.id ?? "overview";
}

export function Security() {
  const [tab, setTabState] = useState<TabId>(tabFromHash);
  const [ip, setIp] = useState<string | null>(null);
  const [jumpKey, setJumpKey] = useState(0);
  const [connections, setConnections] = useState<ConnectionsDraft>(DEFAULT_CONNECTIONS);
  const [logins, setLogins] = useState<LoginsDraft>(DEFAULT_LOGINS);
  const [log, setLog] = useState<LogDraft>(DEFAULT_LOG);
  const overview = useAdmin<OverviewCounts>("overview", "admin.overview");

  const setTab = useCallback((t: TabId) => {
    setTabState(t);
    const slug = TABS.find((x) => x.id === t)?.slug ?? "";
    window.history.replaceState(window.history.state, "", `#/sicherheit${slug ? `/${slug}` : ""}`);
  }, []);

  // Klick auf «Sicherheitszentrale» in der Navigation (#/sicherheit) führt zurück zur Übersicht.
  useEffect(() => {
    const onHash = () => setTabState(tabFromHash());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  // Aktiven Reiter auf schmalen Bildschirmen sichtbar halten.
  useEffect(() => {
    document.getElementById(`sec-tab-${tab}`)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [tab]);

  const nav = useMemo(
    () => ({
      openIp: (next: string) => setIp(next),
      jump: (j: Jump) => {
        if (j.tab === "connections") setConnections({ ...DEFAULT_CONNECTIONS, ...j.filter });
        if (j.tab === "logins") setLogins({ ...DEFAULT_LOGINS, ...j.filter });
        if (j.tab === "log") setLog({ ...DEFAULT_LOG, ...j.filter });
        setJumpKey((k) => k + 1);
        setIp(null);
        setTab(j.tab);
        window.scrollTo({ top: 0 });
      },
    }),
    [setTab],
  );
  const closeIp = useCallback(() => setIp(null), []);

  const badge: Partial<Record<TabId, number>> = {
    devices: overview.data?.pendingDevices ?? 0,
    alerts: overview.data?.openAlerts ?? 0,
  };

  // Pfeiltasten zwischen den Reitern (Tab-Muster nach WAI-ARIA).
  const onTabKey = (e: KeyboardEvent<HTMLElement>) => {
    const i = TABS.findIndex((t) => t.id === tab);
    const next = e.key === "ArrowRight" ? i + 1 : e.key === "ArrowLeft" ? i - 1 : e.key === "Home" ? 0 : e.key === "End" ? TABS.length - 1 : null;
    if (next === null) return;
    e.preventDefault();
    const t = TABS[(next + TABS.length) % TABS.length]!;
    setTab(t.id);
    document.getElementById(`sec-tab-${t.id}`)?.focus();
  };

  return (
    <SecurityNavProvider value={nav}>
      <div className="sec">
        <header className="page-head">
          <div>
            <div className="eyebrow">Nur für Superadmins</div>
            <h1>Sicherheitszentrale</h1>
            <p>Verbindungen, Anmeldungen, Server, Geräte und Angriffsversuche.</p>
          </div>
        </header>
        <div className="page-body">
          <nav className="tabs sec-tabs" role="tablist" aria-label="Bereiche" onKeyDown={onTabKey}>
            {TABS.map((t) => (
              <button
                key={t.id}
                id={`sec-tab-${t.id}`}
                type="button"
                role="tab"
                aria-selected={t.id === tab}
                aria-controls="sec-panel"
                tabIndex={t.id === tab ? 0 : -1}
                className={`tab${t.id === tab ? " active" : ""}`}
                onClick={() => setTab(t.id)}
              >
                {t.label}
                {(badge[t.id] ?? 0) > 0 && <span className="count">{badge[t.id]}</span>}
              </button>
            ))}
          </nav>
          <div id="sec-panel" role="tabpanel" aria-labelledby={`sec-tab-${tab}`}>
            {tab === "overview" && <Overview />}
            {tab === "connections" && <Connections key={jumpKey} initial={connections} onApply={setConnections} />}
            {tab === "logins" && <Logins key={jumpKey} initial={logins} onApply={setLogins} />}
            {tab === "host" && <HostEvents key={jumpKey} />}
            {tab === "log" && <EventLog key={jumpKey} initial={log} onApply={setLog} />}
            {tab === "alerts" && <Alerts />}
            {tab === "devices" && <Devices />}
            {tab === "sessions" && <Sessions />}
            {tab === "access" && <AccessLog />}
          </div>
        </div>
        {ip && <IpPanel key={ip} ip={ip} onClose={closeIp} onShowConnections={(addr) => nav.jump({ tab: "connections", filter: { ip: addr, period: "all" } })} />}
      </div>
    </SecurityNavProvider>
  );
}
