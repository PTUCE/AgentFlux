/** Vergleichslauf: Paaren der Karten je Person und Erkennen der Abweichungen (ohne Netz). */
import { describe, expect, it } from "vitest";
import { compare, type DealSnap } from "./verify.ts";

const snap = (over: Partial<DealSnap>): DealSnap => ({ name: "Anna Beispiel", stage: "Neue Anfrage", position: 1, flags: [], createdAt: 1, emails: ["anna@example.org"], nameKey: "a|beispiel", lastMove: "", followUps: 0, ...over });

describe("Vergleichslauf: Board gegen Regeln", () => {
  it("paart Karten je Person über Adresse oder Namen und meldet nur Abweichungen", () => {
    const board = [
      snap({}),
      snap({ name: "Bea Muster", emails: ["bea@example.org"], nameKey: "b|muster", stage: "Gewonnen", position: 8, lastMove: "Admin · von Hand · 01.12.2026" }),
      snap({ name: "Cora Hand", emails: [], nameKey: "c|hand", stage: "Neue Anfrage" }),
    ];
    const rules = [
      snap({ emails: ["anna@example.org", "anna@arbeit.test"] }),
      snap({ name: "Bea Muster", emails: ["bea.privat@example.org"], nameKey: "b|muster", stage: "Angebot verschickt", position: 5 }),
      snap({ name: "Dora Neu", emails: ["dora@example.org"], nameKey: "d|neu" }),
    ];
    const r = compare(board, rules);
    expect(r.same).toBe(1);
    expect(r.differences).toEqual([
      { name: "Bea Muster", what: "spalte", board: "Gewonnen", rules: "Angebot verschickt", lastMove: "Admin · von Hand · 01.12.2026" },
      { name: "Cora Hand", what: "spalte", board: "Neue Anfrage", rules: null, lastMove: "" },
      { name: "Dora Neu", what: "spalte", board: null, rules: "Neue Anfrage", lastMove: "" },
    ]);
  });

  it("paart mehrere Karten einer Person nach dem Anlegedatum", () => {
    const board = [snap({ createdAt: 1, stage: "Bezahlt", position: 9 }), snap({ createdAt: 5, stage: "Neue Anfrage", position: 1 })];
    const rules = [snap({ createdAt: 6, stage: "Neue Anfrage", position: 1 }), snap({ createdAt: 2, stage: "Bezahlt", position: 9 })];
    expect(compare(board, rules)).toEqual({ same: 2, differences: [] });
  });

  it("meldet bei gleicher Spalte andere Markierungen und andere Nachfass-Runden, übergeht zeitabhängige Markierungen", () => {
    const board = [
      snap({ stage: "Nachfassen", position: 6, flags: ["Termin neu ansetzen", "Absender nicht bestätigt"] }),
      snap({ name: "Bea Muster", emails: ["bea@example.org"], nameKey: "b|muster", stage: "Nachgefasst", position: 7, followUps: 2 }),
      snap({ name: "Cora Hand", emails: ["cora@example.org"], nameKey: "c|hand", stage: "Verloren", position: 10, flags: ["ohne Rückmeldung"] }),
    ];
    const rules = [
      snap({ stage: "Nachfassen", position: 6, flags: ["Termin neu ansetzen"] }),
      snap({ name: "Bea Muster", emails: ["bea@example.org"], nameKey: "b|muster", stage: "Nachgefasst", position: 7, followUps: 1 }),
      snap({ name: "Cora Hand", emails: ["cora@example.org"], nameKey: "c|hand", stage: "Verloren", position: 10, flags: ["Termin abgesagt"] }),
    ];
    const r = compare(board, rules);
    expect(r.same).toBe(1);
    expect(r.differences).toEqual([
      { name: "Bea Muster", what: "nachfassen", board: "Nachgefasst, 2× nachgefasst", rules: "Nachgefasst, 1× nachgefasst", lastMove: "" },
      { name: "Cora Hand", what: "markierungen", board: "Verloren [ohne Rückmeldung]", rules: "Verloren [Termin abgesagt]", lastMove: "" },
    ]);
  });
});
