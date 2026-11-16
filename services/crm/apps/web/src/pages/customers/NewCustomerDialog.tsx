/** Neue Person erfassen, auf Wunsch gleich mit Karte. Bekannte Adresse: die bestehende Person wird geöffnet. */
import { useEffect, useState, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { call } from "../../lib/api";
import { Icon } from "../../components/Icon";
import { boardKey, type Stage } from "../Board";
import { customerError, customerListKey } from "./shared";

export function NewCustomerDialog({ stages, onClose, onDone }: { stages: Stage[]; onClose: () => void; onDone: (id: string, existed: boolean) => void }) {
  const qc = useQueryClient();
  const [form, setForm] = useState({ name: "", email: "", phone: "", note: "" });
  const [withDeal, setWithDeal] = useState(false);
  const [stageId, setStageId] = useState<number | null>(stages[0]?.id ?? null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    if (stageId === null && stages[0]) setStageId(stages[0].id);
  }, [stages, stageId]);

  const set = (key: keyof typeof form) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [key]: e.target.value }));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError("");
    setBusy(true);
    try {
      const res = await call<{ id: string; existed: boolean; dealId: string | null }>("customers.create", {
        name: form.name.trim(),
        email: form.email.trim() || null,
        phone: form.phone.trim() || null,
        note: withDeal ? form.note.trim() || null : null,
        createDeal: withDeal,
        ...(withDeal && stageId !== null ? { stageId } : {}),
      });
      void qc.invalidateQueries({ queryKey: customerListKey });
      if (res.dealId) void qc.invalidateQueries({ queryKey: boardKey });
      onDone(res.id, res.existed);
    } catch (err) {
      setError(customerError(err));
      setBusy(false);
    }
  };

  return (
    <div className="overlay center" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <form className="modal cust-modal" role="dialog" aria-modal="true" aria-labelledby="new-customer-title" onSubmit={submit}>
        <header className="panel-head">
          <div className="panel-title">
            <h2 id="new-customer-title">Neuer Kunde</h2>
          </div>
          <button type="button" className="btn btn-ghost icon-btn" onClick={onClose} aria-label="Schliessen"><Icon name="x" /></button>
        </header>
        <div className="panel-body">
          <div className="form-grid">
            <label className="field wide">
              <span>Name</span>
              <input className="input" value={form.name} onChange={set("name")} required maxLength={120} autoFocus autoComplete="off" />
            </label>
            <label className="field">
              <span>E-Mail</span>
              <input className="input" value={form.email} onChange={set("email")} type="email" maxLength={200} autoComplete="off" />
            </label>
            <label className="field">
              <span>Telefon</span>
              <input className="input" value={form.phone} onChange={set("phone")} type="tel" maxLength={40} autoComplete="off" />
            </label>
            <div className="field wide cust-deal-option">
              <label className="cust-check">
                <input type="checkbox" checked={withDeal} onChange={(e) => setWithDeal(e.target.checked)} />
                Gleich eine Karte anlegen
              </label>
              {withDeal && (
                <select className="input" value={stageId ?? ""} onChange={(e) => setStageId(Number(e.target.value))} aria-label="Spalte">
                  {stages.map((s) => (
                    <option key={s.id} value={s.id}>{s.name}</option>
                  ))}
                </select>
              )}
            </div>
            <label className="field wide">
              <span>Notiz</span>
              <textarea className="input" value={form.note} onChange={set("note")} rows={3} maxLength={10000} disabled={!withDeal} aria-describedby="new-customer-note-help" />
              <small id="new-customer-note-help" className="field-help">{withDeal ? "Wird auf der Karte gespeichert." : "Nur zusammen mit einer Karte."}</small>
            </label>
          </div>
          {error && <div className="banner danger"><Icon name="alert" />{error}</div>}
        </div>
        <footer className="panel-foot">
          <span className="spacer" />
          <button type="button" className="btn" onClick={onClose}>Abbrechen</button>
          <button type="submit" className="btn btn-primary" disabled={busy || !form.name.trim()}>
            <Icon name="plus" size={16} />
            Anlegen
          </button>
        </footer>
      </form>
    </div>
  );
}
