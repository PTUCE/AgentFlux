import { useEffect, useState } from "react";
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from "@tanstack/react-query";
import { call, currentUser, logout, onSessionChange, openLive, type LoginResult, type SessionUser } from "./lib/api";
import { AcceptInvite, BrokenInvite, Login, PendingApproval } from "./pages/Access";
import { Board, boardKey } from "./pages/Board";
import { Security } from "./pages/Security";
import { Settings } from "./pages/Settings";
import { Rules } from "./pages/Rules";
import { Accounts } from "./pages/Accounts";
import { Customers } from "./pages/Customers";
import { Avatar, Icon } from "./components/Icon";
import { Bell, notificationsKey } from "./components/Bell";

/** Prüft, ob eine neuere Version ausgeliefert wird (anderer Name der Hauptdatei), und bietet Neuladen an. */
function useNewVersion() {
  const [fresh, setFresh] = useState(false);
  useEffect(() => {
    const current = document.querySelector<HTMLScriptElement>('script[type="module"][src*="/assets/"]')?.getAttribute("src");
    if (!current) return;
    const check = async () => {
      try {
        const html = await (await fetch("/crm/", { cache: "no-store", credentials: "same-origin" })).text();
        const served = html.match(/<script[^>]+type="module"[^>]+src="([^"]*\/assets\/[^"]+)"/)?.[1];
        if (served && served !== current) setFresh(true);
      } catch {
        // offline: später erneut
      }
    };
    const timer = window.setInterval(check, 5 * 60_000);
    const onFocus = () => void check();
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, []);
  return fresh;
}

function UpdateNotice() {
  if (!useNewVersion()) return null;
  return (
    <div className="update-notice" role="status">
      <Icon name="alert" size={16} />
      Neue Version verfügbar
      <button className="btn btn-sm btn-primary" onClick={() => window.location.reload()}>Neu laden</button>
    </div>
  );
}

const queryClient = new QueryClient({ defaultOptions: { queries: { refetchOnWindowFocus: false, staleTime: 10_000 } } });

function useHash() {
  const [hash, setHash] = useState(window.location.hash);
  useEffect(() => {
    const on = () => setHash(window.location.hash);
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return hash;
}

function Shell({ user }: { user: SessionUser }) {
  const qc = useQueryClient();
  const hash = useHash();
  const [live, setLive] = useState(false);
  const superadmin = user.role === "superadmin";
  // Zähler wartender Geräte in der Seitenleiste. Ohne erneute Passkey-Abfrage: ausserhalb des Lese-Fensters
  // bleibt der Zähler einfach leer. Live-Ereignisse „device.changed“ laden ihn neu (Schlüssel ["admin", …]).
  const badge = useQuery({
    queryKey: ["admin", "nav-badge"],
    queryFn: () => call<{ pendingDevices?: number }>("admin.overview"),
    enabled: superadmin,
    retry: false,
    refetchInterval: 60_000,
  });
  const pendingDevices = badge.data?.pendingDevices ?? 0;
  const page =
    superadmin && hash.startsWith("#/sicherheit")
      ? "security"
      : superadmin && hash.startsWith("#/einstellungen")
        ? "settings"
        : superadmin && hash.startsWith("#/regeln")
          ? "rules"
        : superadmin && hash.startsWith("#/konten")
          ? "accounts"
          : hash.startsWith("#/kunden")
            ? "customers"
            : "board";

  useEffect(
    () =>
      openLive((event) => {
        if (event.type === "deal.changed" || event.type === "board.changed") {
          void qc.invalidateQueries({ queryKey: boardKey });
          void qc.invalidateQueries({ queryKey: ["sync"] });
          void qc.invalidateQueries({ queryKey: ["inbox"] });
          void qc.invalidateQueries({ queryKey: notificationsKey });
          if (event.dealId) void qc.invalidateQueries({ queryKey: ["deal", event.dealId] });
        }
        if (event.type === "device.changed" || event.type === "alert.new") void qc.invalidateQueries({ queryKey: ["admin"] });
      }, setLive),
    [qc],
  );

  return (
    <div className={window.self === window.top ? "app" : "app embedded"}>
      <aside className="sidebar">
        <a className="brand" href="#/">
          <img className="brand-mark" src="/crm/favicon.svg" alt="" />
          <span className="brand-text">
            <strong>AgentFlux</strong>
            <small>Verkaufsablauf</small>
          </span>
        </a>
        <nav className="nav" aria-label="Hauptnavigation">
          <div className="nav-label">Arbeiten</div>
          <a href="#/" aria-label="Board" title="Board" className={`nav-link${page === "board" ? " active" : ""}`} aria-current={page === "board" ? "page" : undefined}>
            <Icon name="board" />
            <span>Board</span>
          </a>
          <a href="#/kunden" title="Kunden" className={`nav-link${page === "customers" ? " active" : ""}`} aria-current={page === "customers" ? "page" : undefined}>
            <Icon name="users" />
            <span>Kunden</span>
          </a>
          {superadmin && (
            <>
              <div className="nav-label nav-label-gap">Verwaltung</div>
              <a href="#/konten" title="Konten" className={`nav-link${page === "accounts" ? " active" : ""}`} aria-current={page === "accounts" ? "page" : undefined}>
                <Icon name="user" />
                <span>Konten</span>
                {pendingDevices > 0 && <span className="badge" title={`${pendingDevices} Gerät(e) warten auf Freigabe`}>{pendingDevices}</span>}
              </a>
              <a href="#/sicherheit" title="Sicherheitszentrale" className={`nav-link${page === "security" ? " active" : ""}`} aria-current={page === "security" ? "page" : undefined}>
                <Icon name="shield" />
                <span>Sicherheitszentrale</span>
              </a>
              <a href="#/einstellungen" title="Einstellungen" className={`nav-link${page === "settings" ? " active" : ""}`} aria-current={page === "settings" ? "page" : undefined}>
                <Icon name="sliders" />
                <span>Einstellungen</span>
              </a>
              <a href="#/regeln" title="Regeln" className={`nav-link${page === "rules" ? " active" : ""}`} aria-current={page === "rules" ? "page" : undefined}>
                <Icon name="note" />
                <span>Regeln</span>
              </a>
            </>
          )}
        </nav>
        <div className="sidebar-foot">
          <div className={`conn${live ? " on" : ""}`} title="Live-Abgleich zwischen Geräten, mit Zusatzverschlüsselung">
            <i className="pulse" />
            <span>{live ? "Verschlüsselt verbunden" : "Verbinde …"}</span>
          </div>
          <div className="me">
            <Avatar name={user.name} size={32} />
            <div className="me-text">
              <strong>{user.name}</strong>
              <small>{ROLE_TEXT[user.role] ?? user.role}</small>
            </div>
            <button className="btn btn-ghost icon-btn" onClick={() => void logout()} title="Abmelden" aria-label="Abmelden">
              <Icon name="logout" />
            </button>
          </div>
        </div>
      </aside>
      <main className="main">
        <Bell user={user} />
        {page === "security" ? <Security /> : page === "settings" ? <Settings /> : page === "rules" ? <Rules /> : page === "accounts" ? <Accounts user={user} /> : page === "customers" ? <Customers user={user} /> : <Board user={user} />}
      </main>
    </div>
  );
}

const ROLE_TEXT: Record<string, string> = { superadmin: "Superadmin", admin: "Admin", mitarbeit: "Mitarbeit" };

/** Liest den Einladungscode aus dem Link. Leerzeichen und Zeilenumbrüche vom Kopieren werden entfernt. */
export function inviteToken(hash: string): string | null {
  let raw = hash.replace(/^#\/einladung\/?/, "");
  try {
    raw = decodeURIComponent(raw);
  } catch {
    // ungültige Kodierung: Link bleibt, wie er ist, und wird unten abgelehnt
  }
  const token = raw.replace(/\s+/g, "");
  return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
}

function Root() {
  const hash = useHash();
  const [user, setUser] = useState<SessionUser | null>(currentUser());
  const [pending, setPending] = useState(false);
  useEffect(
    () =>
      onSessionChange((u) => {
        setUser(u);
        // Abgemeldet: entschlüsselte Daten nicht im Zwischenspeicher der Seite lassen
        if (!u) queryClient.clear();
      }),
    [],
  );

  if (hash.startsWith("#/einladung")) {
    const token = inviteToken(hash);
    if (token) return <AcceptInvite token={token} onDone={() => setPending(false)} />;
    // Ein abgeschnittener Link soll nicht stillschweigend auf die Anmeldung führen.
    return <BrokenInvite />;
  }
  if (user) return <Shell user={user} />;
  if (pending) return <PendingApproval onRetry={() => setPending(false)} />;
  return <Login onLoggedIn={(r: LoginResult) => setPending(r.status === "pending")} />;
}

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <Root />
      <UpdateNotice />
    </QueryClientProvider>
  );
}
