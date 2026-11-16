import { useEffect, useState } from "react";
import { Users } from "lucide-react";
import "./crm.css";

type Status = "loading" | "disabled" | "offline" | "ready" | "wrong-origin";

export function CrmPage({ active }: { active: boolean }) {
  const [status, setStatus] = useState<Status>("loading");
  const [origin, setOrigin] = useState("");

  useEffect(() => {
    if (!active || status !== "loading") return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
    async function check() {
      const config = await (await fetch("/api/crm", { signal })).json();
      if (!config.enabled) return setStatus("disabled");
      if (config.origin !== location.origin) {
        setOrigin(config.origin);
        return setStatus("wrong-origin");
      }
      const health = await fetch("/crm/api/v1/health", { signal });
      setStatus(health.ok && (await health.json()).ok ? "ready" : "offline");
    }
    check().catch(() => {
      if (!controller.signal.aborted) setStatus("offline");
    });
    return () => controller.abort();
  }, [active, status]);

  // Keep the in-memory passkey session when switching between tools.
  if (status === "ready") {
    return (
      <div hidden={!active} className="crm-workspace">
        <iframe src="/crm/" title="AgentFlux CRM" />
      </div>
    );
  }
  if (!active) return null;
  if (status === "loading") return <div className="page" role="status">Connecting to CRM…</div>;
  return (
    <section className="page crm-setup">
      <span className="icon-box large blue"><Users size={24} /></span>
      <h1>Customer relationships</h1>
      <p>Track enquiries, appointments, offers and payments on a shared board. The CRM uses a separate passkey login and a German interface.</p>
      {status === "wrong-origin" ? (
        <>
          <p>Passkeys require the address configured for this workspace.</p>
          <a className="button primary" href={origin + "/#crm"}>Open CRM at {origin}</a>
        </>
      ) : (
        <>
          {status === "disabled" ? (
            <>
              <h2>Enable CRM with Docker</h2>
              <p>Run this command from the AgentFlux source folder, then follow the setup guide to register your first passkey.</p>
              <pre>docker compose -f compose.yaml -f compose.crm.yaml up -d --build</pre>
            </>
          ) : <p role="alert">CRM is unavailable. Check that the crm and crm-db services are running.</p>}
          <div className="heading-actions">
            <button className="button primary" onClick={() => setStatus("loading")}>Check connection</button>
            <a className="button" href="https://github.com/davemessew/AgentFlux/blob/main/docs/crm.md" target="_blank" rel="noreferrer">Setup guide</a>
          </div>
        </>
      )}
    </section>
  );
}
