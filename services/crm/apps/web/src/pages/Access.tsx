/** Einladung annehmen, Anmeldung, Warten auf Geräte-Freigabe. */
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { startRegistration } from "@simplewebauthn/browser";
import { call, errorText, guessDeviceName, login, type LoginResult, ApiError } from "../lib/api";
import { getDevice } from "../lib/deviceStore";
import { Icon } from "../components/Icon";

/** Schlichte Anmeldeseite: Marke und der jeweilige Schritt. */
function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <div className="auth">
      <div className="auth-card">
        <div className="brand auth-brand">
          <img className="brand-mark" src="/crm/favicon.svg" alt="" />
          <strong>AgentFlux CRM</strong>
        </div>
        {children}
      </div>
    </div>
  );
}

function Fingerprint() {
  const [fp, setFp] = useState("");
  useEffect(() => {
    void getDevice().then((d) => setFp(d.fingerprint));
  }, []);
  return <code className="fingerprint">{fp || "…"}</code>;
}

function ErrorBanner({ text }: { text: string }) {
  return text ? <div className="banner danger"><Icon name="alert" />{text}</div> : null;
}

export function PendingApproval({ onRetry }: { onRetry: () => void }) {
  return (
    <AuthLayout>
      <h2>Gerät wartet auf Freigabe</h2>
      <p className="lead">Gerätecode:</p>
      <Fingerprint />
      <button className="btn btn-lg btn-dark btn-block" onClick={onRetry}>
        Erneut anmelden
      </button>
    </AuthLayout>
  );
}

export function Login({ onLoggedIn }: { onLoggedIn: (r: LoginResult) => void }) {
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      onLoggedIn(await login(email));
    } catch (err) {
      // Abbruch oder kein passender Passkey: gleicher Hinweis für bekannte und unbekannte Adressen
      // (das Tool verrät nicht, welche Adressen ein Konto haben). Häufigster Grund: Tippfehler.
      const cancelled = err instanceof Error && (err.name === "NotAllowedError" || err.name === "AbortError");
      const failed = err instanceof ApiError && err.code === "login_failed";
      setError(cancelled || failed ? `Anmeldung nicht möglich. Stimmt die E-Mail-Adresse „${email.trim()}“?` : errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <AuthLayout>
      <h2>Anmelden</h2>
      <form className="auth-form" onSubmit={submit}>
        <label className="field">
          <span>E-Mail-Adresse</span>
          <input className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" required autoFocus />
        </label>
        <button type="submit" className="btn btn-lg btn-primary btn-block" disabled={busy || !email}>
          <Icon name="key" />
          {busy ? "Bitte am Gerät bestätigen …" : "Mit Passkey anmelden"}
        </button>
      </form>
      <ErrorBanner text={error} />
    </AuthLayout>
  );
}

export function BrokenInvite() {
  return (
    <AuthLayout>
      <h2>Einladung</h2>
      <div className="banner danger"><Icon name="alert" />Dieser Einladungslink ist unvollständig.</div>
    </AuthLayout>
  );
}

/** Mac (nicht iPhone oder iPad): Dort braucht ein Passkey auf dem Gerät den iCloud-Schlüsselbund. */
const isMac = typeof navigator !== "undefined" && /Macintosh/.test(navigator.userAgent) && !(navigator.maxTouchPoints > 1);

export function AcceptInvite({ token, onDone }: { token: string; onDone: () => void }) {
  const [invite, setInvite] = useState<{ name: string; role: string } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ status: string; fingerprint: string; approval?: "server" | "superadmin" } | null>(null);

  useEffect(() => {
    call<{ name: string; role: string }>("invite.check", { token }).then(setInvite, (e) => setError(errorText(e)));
  }, [token]);

  const register = async () => {
    setBusy(true);
    setError("");
    try {
      const { options } = await call<{ options: Parameters<typeof startRegistration>[0]["optionsJSON"] }>("invite.registerOptions", { token });
      const response = await startRegistration({ optionsJSON: options });
      setResult(await call("invite.complete", { token, response, deviceName: guessDeviceName() }));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const toLogin = () => {
    window.location.hash = "#/";
    onDone();
  };

  if (result) {
    return (
      <AuthLayout>
        {result.status === "approved" ? (
          <>
            <h2>Passkey eingerichtet</h2>
            <div className="banner ok"><Icon name="check" />Dieses Gerät ist freigegeben.</div>
          </>
        ) : result.approval === "server" ? (
          <>
            <h2>Passkey eingerichtet</h2>
            <p className="lead">Dieses Gerät wird auf dem Server freigegeben. Gerätecode:</p>
            <code className="fingerprint">{result.fingerprint}</code>
          </>
        ) : (
          <>
            <h2>Passkey eingerichtet</h2>
            <p className="lead">Der Superadmin muss dieses Gerät noch freigeben. Gerätecode:</p>
            <code className="fingerprint">{result.fingerprint}</code>
          </>
        )}
        <button className="btn btn-lg btn-primary btn-block" onClick={toLogin}>
          Zur Anmeldung
        </button>
      </AuthLayout>
    );
  }

  return (
    <AuthLayout>
      {invite ? (
        <>
          <h2>Einladung für {invite.name}</h2>
          {isMac && (
            <p className="muted small">
              Auf dem Mac speichert Safari den Passkey im iCloud-Schlüsselbund. Ist er ausgeschaltet, bietet der Mac nur iPhone oder
              Sicherheitsschlüssel an. Dann zuerst einschalten: Systemeinstellungen → Ihr Name → iCloud → Passwörter → „Diesen Mac
              synchronisieren“.
            </p>
          )}
          <button className="btn btn-lg btn-primary btn-block" onClick={register} disabled={busy}>
            <Icon name="key" />
            {busy ? "Bitte am Gerät bestätigen …" : "Passkey einrichten"}
          </button>
        </>
      ) : (
        !error && <div className="loading" style={{ padding: 0 }}><span className="spinner" />Einladung wird geprüft …</div>
      )}
      <ErrorBanner text={error} />
    </AuthLayout>
  );
}
