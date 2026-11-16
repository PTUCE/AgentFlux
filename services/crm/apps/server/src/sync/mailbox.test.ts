/**
 * Postfach: Fortschritt je Ordner und Konto, Beginn beim ersten Abruf, Ordner „Gesendet“.
 * Nur die Entscheidungen, ohne Verbindung zu einem Mailserver.
 */
import { describe, expect, it } from "vitest";
import { continueFrom, firstRunSince, mailOrigin } from "./mail.ts";
import { SYNC_SINCE } from "./rules.ts";

describe("Postfach: Fortschritt je Ordner und Konto", () => {
  const account = "info@team.example.test@mail.cyon.ch";
  it("macht weiter ab der letzten UID, solange Ordner und Konto gleich sind", () => {
    expect(continueFrom({ uidValidity: "17", lastUid: 185, account }, "17", account)).toBe(185);
    expect(continueFrom({ uidValidity: "17", lastUid: 185 }, "17", account)).toBe(185);
  });

  it("beginnt neu bei anderem Konto, anderem Ordner oder ohne Fortschritt", () => {
    expect(continueFrom({ uidValidity: "17", lastUid: 185, account: "crm@team.example.test@mail.cyon.ch" }, "17", account)).toBeNull();
    expect(continueFrom({ uidValidity: "17", lastUid: 185, account }, "18", account)).toBeNull();
    expect(continueFrom({ uidValidity: "17", lastUid: 0, account }, "17", account)).toBeNull();
    expect(continueFrom({}, "17", account)).toBeNull();
  });

  it("liest beim ersten Abruf ab „Neue Mails ab“, nie vor dem Stichtag", () => {
    expect(firstRunSince("")).toEqual(SYNC_SINCE);
    expect(firstRunSince("2026-11-25").toISOString()).toBe("2026-11-24T23:00:00.000Z");
    expect(firstRunSince("2025-06-01")).toEqual(SYNC_SINCE);
    expect(firstRunSince("Unsinn")).toEqual(SYNC_SINCE);
  });
});

describe("Postfach: Ordner „Gesendet“", () => {
  it("nimmt eigene Mails aus „Gesendet“ als bestätigt und von uns, auch ohne Kopfzeilen von cyon", () => {
    expect(mailOrigin({ inSent: true, froms: ["info@team.example.test"], headers: {} })).toMatchObject({ direction: "aus", auth: { trusted: true, via: "gesendet" } });
    expect(mailOrigin({ inSent: true, froms: ["alex@forms.example.test"], headers: {} })).toMatchObject({ direction: "aus", auth: { trusted: true } });
    // Fremder Absender im Ordner „Gesendet“ (z. B. weitergeleitet abgelegt): nicht bestätigt
    expect(mailOrigin({ inSent: true, froms: ["fremd@example.org"], headers: {} }).auth.trusted).toBe(false);
  });

  it("prüft eigene Absender im Posteingang weiterhin über die Kopfzeilen", () => {
    expect(mailOrigin({ inSent: false, froms: ["info@team.example.test"], headers: {} })).toMatchObject({ direction: "aus", auth: { trusted: false } });
    expect(mailOrigin({ inSent: false, froms: ["anna@example.org"], headers: {} })).toMatchObject({ direction: "ein" });
  });
});

describe("Postfach: welche Ordner", () => {
  it("liest Posteingang, Gesendet und alle weiteren Ordner, ausser Entwürfe, Spam und Papierkorb", async () => {
    const { foldersToRead } = await import("./mail.ts");
    const list = [
      { path: "INBOX", specialUse: "\\Inbox" },
      { path: "INBOX.Sent", specialUse: "\\Sent" },
      { path: "INBOX.Drafts", specialUse: "\\Drafts" },
      { path: "INBOX.Junk", specialUse: "\\Junk" },
      { path: "INBOX.Trash", specialUse: "\\Trash" },
      { path: "INBOX.Trash.spam" },
      { path: "INBOX.Erledigt" },
      { path: "INBOX.Zoom & Calendly" },
      { path: "INBOX.Belege" },
      { path: "Ordner", flags: new Set(["\\Noselect"]) },
    ];
    expect(foldersToRead(list, "INBOX", "INBOX.Sent")).toEqual(["INBOX", "INBOX.Sent", "INBOX.Belege", "INBOX.Erledigt", "INBOX.Zoom & Calendly"]);
  });
});
