import { describe, expect, it } from "vitest";
import { autoReplyHeaders, classify, htmlToText, invoiceNumberFromFilename, isAutoReply, nameKey, normPhone, parseCalendlyDate, slipNameFromFilename, type MailInput } from "./index.ts";

const mail = (over: Partial<MailInput>): MailInput => ({
  messageId: "<test@example.org>",
  date: new Date("2026-11-20T10:00:00Z"),
  from: "info@forms.example.test",
  to: ["info@team.example.test"],
  cc: [],
  subject: "",
  text: "",
  attachments: [],
  ...over,
});

describe("Kontaktformular", () => {
  it("liest das unbeschriftete Format (2024–2026) mit Quiz-Budget und Herkunft", () => {
    const html = `<p>Anna<br>Beispiel<br>anna.beispiel@example.org<br>anna.beispiel@example.org<br>079 123 45 67<br>
      Deine Nachricht an mich: Ich möchte ein Angebot erhalten.<br>Wie geht das?<br>
      grund: Klarheit über den nächsten Schritt<br>utm_source: ig<br>utm_medium: social<br>gclid: <br>fbclid: abc123<br>quiz_budget: 1500_3500</p>
      <p>---</p><p>Date: 20. November 2026<br>Time: 10:00<br>Page URL: https://forms.example.test/<br>Powered by: Elementor</p>`;
    const r = classify(mail({ subject: "New message from &quot;AgentFlux&quot;", text: htmlToText(html) }));
    expect(r).toMatchObject({
      kind: "anfrage",
      format: "unbeschriftet",
      name: "Anna Beispiel",
      email: "anna.beispiel@example.org",
      phone: "079 123 45 67",
      budgetRaw: "1500_3500",
      quiz: { quiz_budget: "1500_3500" },
      origin: { channel: "meta", utmSource: "ig", utmMedium: "social" },
      page: "https://forms.example.test/",
    });
    if (r.kind !== "anfrage") throw new Error();
    expect(r.concern).toContain("ein Angebot erhalten");
    expect(r.concern).toContain("Wie geht das?");
    expect(r.concern).toContain("Grund: Klarheit");
    expect(r.concern).not.toContain("utm_source");
  });

  it("liest das Format mit „Zusätzliche Kommentare“ (ab Nov. 2026)", () => {
    const text = [
      "Lea Muster",
      "lea@example.org",
      "lea@example.org",
      "+41 79 765 43 21",
      "Zusätzliche Kommentare: ",
      "grund: Bitte um Informationen zum Angebot",
      "utm_source: organic",
      "utm_medium: organic",
      "gclid: ",
      "quiz_budget: 1000_1500",
      "---",
      "Page URL: https://forms.example.test/",
    ].join("\n");
    const r = classify(mail({ subject: 'New message from "AgentFlux"', text }));
    expect(r).toMatchObject({ kind: "anfrage", format: "kommentare", name: "Lea Muster", email: "lea@example.org", phone: "+41 79 765 43 21", budgetRaw: "1000_1500", origin: { channel: "organisch" } });
    if (r.kind !== "anfrage") throw new Error();
    expect(r.concern).toBe("Grund: Bitte um Informationen zum Angebot");
  });

  it("liest das beschriftete Format (2022–2023)", () => {
    const text = "E-Mail: maria@example.org\nName: Maria Demo\nWas interessiert dich: Coaching\nNachricht: Bitte um Rückruf.\n---\nDate: 3. März 2023";
    expect(classify(mail({ from: "mail@forms.example.test", subject: "Neue Nachricht von AgentFlux", text }))).toMatchObject({
      kind: "anfrage",
      format: "beschriftet",
      name: "Maria Demo",
      email: "maria@example.org",
      concern: "Interesse: Coaching\n\nBitte um Rückruf.",
    });
  });

  it("erkennt Download- und Newsletter-Anmeldungen (keine Anfrage)", () => {
    expect(classify(mail({ subject: "New message from AgentFlux", text: "Dein Name: Eva\nDeine E-Mail Adresse: eva@example.org" }))).toEqual({ kind: "anmeldung", name: "Eva", email: "eva@example.org" });
  });

  it("nimmt Antworten auf Formularmails nicht als neue Anfrage", () => {
    expect(classify(mail({ subject: "Re: New message from AgentFlux", text: "Deine Nachricht an mich: x" })).kind).toBe("ignoriert");
  });
});

const calendlyBody = (extra: string) =>
  htmlToText(`<p>Hallo Alex,</p><p>Ein neues Ereignis wurde geplant.</p>
  <p>Ereignistyp:</p><p>Kennenlerngespräch 30 Minuten</p>
  <p>Eingeladener:</p><p>Nora Test</p>
  <p>E-Mail-Adresse des Eingeladenen:</p><p><a href="mailto:Nora.Test@Example.org">Nora.Test@Example.org</a></p>
  <p>Ereignisdatum/-uhrzeit:</p><p>17:00 - Donnerstag, 8. Januar 2026 (Mitteleuropäische Zeit)</p>
  <p>Ort:</p><p>Zoom https://us06web.zoom.us/j/81234567890</p><p>Meeting-ID: 812 3456 7890</p>${extra}`);

describe("Calendly", () => {
  it("liest eine neue Buchung des Kennenlerngesprächs", () => {
    const r = classify(mail({ from: "notifications@calendly.com", subject: "Neues Ereignis: Nora Test - 17:00 Do, 8. Jan 2026 - Kennenlerngespräch 30 Minuten", text: calendlyBody("") }));
    expect(r).toMatchObject({ kind: "calendly", action: "neu", event: "kennenlernen", name: "Nora Test", email: "nora.test@example.org", meetingId: "81234567890" });
    if (r.kind !== "calendly") throw new Error();
    expect(r.start?.toISOString()).toBe("2026-01-08T16:00:00.000Z");
  });

  it("liest Verschiebungen von Coaching-Terminen und Absagen", () => {
    const moved = classify(mail({ from: "notifications@calendly.com", subject: "Aktualisiert: Nora Test - 10:00 Di, 15. Dez 2026 - Coaching 1:1 60 Minuten", text: calendlyBody("<p>Datum und Uhrzeit:</p><p>Vorherig:</p><p>11:00 - Montag, 14. Dezember 2026</p>") }));
    expect(moved).toMatchObject({ kind: "calendly", action: "verschoben", event: "coaching" });
    const cancelled = classify(mail({ from: "notifications@calendly.com", subject: "Abgesagt: Kennenlerngespräch 30 Minuten mit Nora Test am 8. Januar 2026", text: htmlToText("<p>Eingeladener:</p><p>Nora Test</p><p>E-Mail-Adresse des Eingeladenen:</p><p>nora.test@example.org</p><p>Ereignisdatum/-uhrzeit:</p><p>17:00 - Donnerstag, 8. Januar 2026</p><p>Abgesagt von:</p><p>Nora Test</p>") }));
    expect(cancelled).toMatchObject({ kind: "calendly", action: "abgesagt", event: "kennenlernen", email: "nora.test@example.org", cancelledBy: "Nora Test" });
  });

  it("ignoriert Systemmails von Calendly", () => {
    expect(classify(mail({ from: "notifications@calendly.com", subject: "Ihre Rechnung von Calendly" })).kind).toBe("ignoriert");
  });
});

describe("Zoom", () => {
  it("liest die Meeting-ID der Beitrittsmail", () => {
    expect(classify(mail({ from: "no-reply@zoom.us", subject: "NT ist dem Meeting beigetreten - Nora Test und Alex", text: "Meeting-ID\n\n812 3456 7890\n\n24. Nov. 2026" }))).toEqual({ kind: "zoom_beitritt", meetingId: "81234567890" });
  });
});

describe("Gesendete Mails", () => {
  const sent = (over: Partial<MailInput>) => mail({ from: "info@team.example.test", to: ["kundin@example.org"], ...over });

  it("erkennt die Angebotsmail am Anhang, auch mit anderem Betreff", () => {
    expect(classify(sent({ subject: "Unser Kennenlerngespräch", attachments: ["Angebote.pdf"] }))).toEqual({ kind: "angebot", to: ["kundin@example.org"], via: "anhang" });
    expect(classify(sent({ subject: "AgentFlux: Coaching-Programme" }))).toMatchObject({ kind: "angebot", via: "betreff" });
    // Antwort im Angebotsverlauf ohne Anhang ist kein neues Angebot
    expect(classify(sent({ subject: "Re: AgentFlux: Coaching-Programme", text: "Gerne, bis bald." })).kind).toBe("gesendet");
  });

  it("erkennt die Zusage mit Rechnungsnummern aus den Einzahlungsscheinen und dem Programm", () => {
    const r = classify(
      sent({
        subject: "Re: Unser Kennenlerngespräch - meine Angebote",
        attachments: ["AgentFlux - Coaching - Fragebogen.pdf", "634 A. Beispiel.pdf", "635 A. Beispiel.pdf"],
        text: "Guten Tag Anna\n\nIm Anhang erhalten Sie den Einzahlungsschein sowie den Fragebogen für Ihr Coaching-Programm Premium Coaching.\n\nAm 1. Juli 2026 schrieb Anna:\n> Ich habe mich für Standard-Mentoring entschieden",
      }),
    );
    expect(r).toEqual({ kind: "zusage", to: ["kundin@example.org"], via: "anhang", invoiceNumbers: ["634", "635"], slipNames: ["a|beispiel"], program: "Premium Coaching", installment: false });
  });

  it("erkennt den Einzahlungsschein für eine weitere Rate, nicht für die erste", () => {
    const rate = (subject: string, text = "") => (classify(sent({ subject, text, attachments: ["A. Beispiel.pdf"] })) as { installment?: boolean }).installment;
    expect(rate("Coaching: Einzahlungsschein nächste Teilzahlung")).toBe(true);
    expect(rate("Coaching: Offene Ratenzahlung", "Anbei der Einzahlungsschein.")).toBe(true);
    expect(rate("Dein Coaching - Informationen", "Anbei der Einzahlungsschein für die zweite Teilzahlung.")).toBe(true);
    expect(rate("Start Ihres Coachings", "Im Anhang der Einzahlungsschein für die erste Rate sowie der Fragebogen.")).toBe(false);
  });

  it("Terminvorschläge für das Coaching-Programm sind eine Zusage, kein Angebot", () => {
    expect(classify(sent({ subject: "Dein Coaching-Programm - Terminvorschläge" }))).toMatchObject({ kind: "zusage", via: "betreff" });
    expect(classify(sent({ subject: "Dein Coaching-Programm – neue Terminvorschläge" }))).toMatchObject({ kind: "zusage", via: "betreff" });
  });

  it("erkennt die Einladung zum Kennenlerngespräch", () => {
    expect(classify(sent({ subject: "Ihre Anfrage – Einladung zum Kennenlerngespräch" }))).toEqual({ kind: "einladung", to: ["kundin@example.org"] });
    expect(classify(sent({ subject: "Ihre Anfrage" })).kind).toBe("einladung");
    expect(classify(sent({ subject: "Deine Anfrage für ein Kennenlerngespräch" })).kind).toBe("einladung");
  });

  it("wertet Alexs handgeschriebene Mails nicht nach Formulierungen aus (Absage, Terminverschiebung)", () => {
    expect(classify(sent({ subject: "Alles Gute für Ihre Zukunft!", text: "Ich verstehe Ihre Entscheidung." }))).toEqual({ kind: "gesendet", to: ["kundin@example.org"] });
    expect(classify(sent({ subject: "Terminverschiebung Kennenlerngespräch", text: "Leider muss ich den Termin verschieben." }))).toEqual({ kind: "gesendet", to: ["kundin@example.org"] });
  });

  it("ignoriert Systemmails der Website", () => {
    expect(classify(mail({ from: "wordpress@forms.example.test", subject: "Neuer Benutzer" })).kind).toBe("ignoriert");
  });
});

describe("Übrige eingehende Mails", () => {
  it("ignoriert Online-Produkte, Plattformen und Massenmails", () => {
    expect(classify(mail({ from: "service@copecart.com", subject: "Neue Bestellung" }))).toEqual({ kind: "ignoriert", reason: "online_produkte" });
    expect(classify(mail({ from: "news@example.org", subject: "Newsletter", bulk: true }))).toEqual({ kind: "ignoriert", reason: "massenmail" });
  });

  it("erkennt automatische Antworten an Kopfzeilen und Betreff", () => {
    expect(autoReplyHeaders(new Map([["auto-submitted", ["auto-replied"]]]))).toBe(true);
    expect(autoReplyHeaders(new Map([["auto-submitted", ["no"]]]))).toBe(false);
    expect(autoReplyHeaders(new Map([["x-autoreply", ["yes"]]]))).toBe(true);
    expect(autoReplyHeaders(new Map([["precedence", ["auto_reply"]]]))).toBe(true);
    expect(autoReplyHeaders(new Map([["precedence", ["bulk"]]]))).toBe(false);
    expect(isAutoReply({ subject: "Re: Termin", autoReply: true })).toBe(true);
    expect(isAutoReply({ subject: "Abwesenheitsnotiz: Ihre Nachricht" })).toBe(true);
    expect(isAutoReply({ subject: "Re: Termin" })).toBe(false);
  });

  it("gibt unbekannte Mails zur Entscheidung an den Abgleich weiter", () => {
    expect(classify(mail({ from: "Nora.Test@Example.org", subject: "Frage zum Coaching", attachments: ["scan.jpg"] }))).toEqual({ kind: "eingang", from: "nora.test@example.org", hasAttachment: true, signed: false, meeting: null });
  });
});

describe("Hilfen", () => {
  it("rechnet Zürcher Zeit mit Sommer- und Winterzeit in UTC um", () => {
    expect(parseCalendlyDate("10:00 - Montag, 2. März 2026 (Mitteleuropäische Zeit)")?.toISOString()).toBe("2026-03-02T09:00:00.000Z");
    expect(parseCalendlyDate("10:00 - Mittwoch, 1. Juli 2026 (Mitteleuropäische Sommerzeit)")?.toISOString()).toBe("2026-07-01T08:00:00.000Z");
    expect(parseCalendlyDate("kein Datum")).toBeNull();
  });

  it("vereinheitlicht Telefonnummern", () => {
    expect(normPhone("079 123 45 67")).toBe("+41791234567");
    expect(normPhone("0041 79 123 45 67")).toBe("+41791234567");
    expect(normPhone("+49 151 1234567")).toBe("+491511234567");
    expect(normPhone("12")).toBeNull();
  });

  it("liest Initiale und Nachname aus Einzahlungsscheinen (Format 2026)", () => {
    expect(slipNameFromFilename("A. Müller.pdf")).toBe("a|muller");
    expect(slipNameFromFilename("A. von Muster 2.pdf")).toBe("a|von muster");
    expect(slipNameFromFilename("A. Muster-Beispiel.pdf")).toBe("a|muster-beispiel");
    expect(slipNameFromFilename("Coaching-Fragebogen.pdf")).toBeNull();
    expect(nameKey("Ä", "Zürcher")).toBe("a|zurcher");
  });

  it("liest Rechnungsnummern nur aus Einzahlungsscheinen", () => {
    expect(invoiceNumberFromFilename("634 A. Beispiel.pdf")).toBe("634");
    expect(invoiceNumberFromFilename("RE-00712.pdf")).toBe("712");
    expect(invoiceNumberFromFilename("Coaching-Fragebogen.pdf")).toBeNull();
    expect(invoiceNumberFromFilename("Angebote 2.pdf")).toBeNull();
    // Kein Einzahlungsschein, obwohl mit Zahl am Anfang
    expect(invoiceNumberFromFilename("10 Tipps.pdf")).toBeNull();
  });
});
