/**
 * Absenderprüfung mit erfundenen Kopfzeilen im Aufbau der echten (cyon, rspamd, Exim/Postfix, Dovecot LMTP).
 */
import { describe, expect, it } from "vitest";
import {
  accountFromAuthenticatedSender,
  accountFromSenderVia,
  authHeaders,
  headerFields,
  lowestCyonHop,
  parseAddress,
  parseReceived,
  recipients,
  rspamdSymbols,
  senderGroup,
  senderTrusted,
  sentFolderAuth,
  verifySender,
  type AuthHeaders,
  type MailInput,
} from "./index.ts";

const LMTP = "from sample.cyon.net by sample.cyon.net with LMTP id Ab12Cd (envelope-from <bounce@example.org>) for <lese@team.example.test>; Tue, 24 Nov 2026 10:00:02 +0100";
const INBOUND = (from = "mail-out.calendly.com (mail-out.calendly.com [198.51.100.7])") =>
  `from ${from} by mx01.cyon.net (Postfix) with ESMTPS id 4Xyz (using TLSv1.3 with cipher TLS_AES_256_GCM_SHA384 (256/256 bits)) for <info@team.example.test>; Tue, 24 Nov 2026 10:00:01 +0100`;
const EXTERNAL = "from localhost (localhost [127.0.0.1]) by mail-out.calendly.com with ESMTP id 777; Tue, 24 Nov 2026 10:00:00 +0100";
const SUBMISSION =
  "from [203.0.113.45] (port=51234 helo=[192.168.1.20]) by sample.cyon.net with esmtpsa (TLS1.3) tls TLS_AES_128_GCM_SHA256 (Exim 4.98) (envelope-from <info@team.example.test>) id 1tAbCd-0000001-2x for lese@team.example.test; Tue, 24 Nov 2026 11:00:00 +0100";
const VIA = "sample.cyon.net: authenticated_id: info@team.example.test";
const AUTH_SENDER = "sample.cyon.net: info@team.example.test";
const HAM_ALLOW = "No, score=-0.40 required=7.00 tests=ARC_NA,DKIM_TRACE,DMARC_POLICY_ALLOW,MIME_GOOD autolearn=no";
const REPORT_ALLOW =
  'Spam detection software, running on the system "mx01.cyon.net", has NOT identified this incoming email as spam. Content analysis details: (-0.4 points, 7.0 required) pts rule name description ---- ---------------------- ---- -0.5 DMARC_POLICY_ALLOW DMARC permit policy 0.0 ARC_NA ARC signature absent';

const trustedVia = (from: string, headers: AuthHeaders) => verifySender({ from, headers });

describe("Absender-Domains", () => {
  it("erkennt eigene Domains, Calendly und Zoom, auch Unterdomains und versteckte Adressen", () => {
    expect(senderGroup("info@team.example.test")).toBe("eigen");
    expect(senderGroup("INFO@forms.example.test")).toBe("eigen");
    expect(senderGroup("x@news.team.example.test")).toBe("eigen");
    expect(senderGroup("notifications@calendly.com")).toBe("calendly");
    expect(senderGroup("no-reply@zoom.us")).toBe("zoom");
    expect(senderGroup("x@example.org info@calendly.com")).toBe("calendly");
    expect(senderGroup("anna@example.org")).toBeNull();
    expect(senderGroup("x@notcalendly.com")).toBeNull();
    expect(senderGroup("x@calendly.com.evil.example")).toBeNull();
    expect(senderGroup("")).toBeNull();
  });
});

describe("Kopfzeilen und Received", () => {
  it("liest gefaltete Kopfzeilen, mehrfache Felder und hört am Ende des Kopfbereichs auf", () => {
    const raw = "Received: from a\r\n by s1.cyon.net with LMTP\r\nX-Spam-Status: No,\r\n\tscore=0 tests=DMARC_POLICY_ALLOW\r\nReceived: from b by c with esmtps\r\nList-Unsubscribe: <x>\r\n\r\nX-Spam-Status: gefälscht im Text\r\n";
    const f = headerFields(raw);
    expect(f.get("received")).toEqual(["from a by s1.cyon.net with LMTP", "from b by c with esmtps"]);
    expect(f.get("x-spam-status")).toEqual(["No, score=0 tests=DMARC_POLICY_ALLOW"]);
    expect(authHeaders(f)).toMatchObject({ received: [expect.any(String), expect.any(String)], xHamReport: [], xAuthenticatedSender: [] });
  });

  it("zerlegt Received-Zeilen von Postfix, Exim und Dovecot; Kommentare zählen nie als Schlüsselwort", () => {
    expect(parseReceived(INBOUND())).toEqual({ from: "mail-out.calendly.com", fromComments: ["mail-out.calendly.com [198.51.100.7]"], by: "mx01.cyon.net", protocol: "esmtps" });
    expect(parseReceived(SUBMISSION)).toMatchObject({ from: "[203.0.113.45]", by: "sample.cyon.net", protocol: "esmtpsa" });
    expect(parseReceived(LMTP)).toMatchObject({ by: "sample.cyon.net", protocol: "lmtp" });
    expect(parseReceived("from x (by evil.cyon.net with esmtpsa) by mx.example.org with esmtp; date")).toMatchObject({ by: "mx.example.org", protocol: "esmtp" });
    expect(parseReceived("")).toEqual({ from: null, fromComments: [], by: null, protocol: null });
  });

  it("findet den untersten cyon-Schritt und hört beim Empfang von aussen auf", () => {
    expect(lowestCyonHop([LMTP, INBOUND(), EXTERNAL])?.protocol).toBe("esmtps");
    expect(lowestCyonHop([LMTP, SUBMISSION])?.protocol).toBe("esmtpsa");
    // Weiterleitung zwischen cyon-Rechnern zählt zur Kette
    const relay = "from relay.cyon.net (relay.cyon.net [192.0.2.41]) by sample.cyon.net with ESMTPS id 1; date";
    expect(lowestCyonHop([LMTP, relay, SUBMISSION])?.protocol).toBe("esmtpsa");
    // Gefälschter cyon-Schritt unter dem echten Empfang von aussen: die Kette endet beim echten Empfang
    const forged = "from [198.51.100.66] by fake.cyon.net with esmtpsa id 1; date";
    expect(lowestCyonHop([LMTP, INBOUND("evil.example (evil.example [198.51.100.66])"), forged])?.protocol).toBe("esmtps");
    // Postfix: HELO vorgetäuscht als cyon-Rechner, Name in der Klammer verrät den fremden Rechner
    expect(lowestCyonHop([LMTP, INBOUND("relay.cyon.net (unknown [198.51.100.66])"), forged])?.protocol).toBe("esmtps");
    expect(lowestCyonHop([EXTERNAL, LMTP])).toBeNull();
    expect(lowestCyonHop([])).toBeNull();
    expect(lowestCyonHop(["from x by s1.evilcyon.net with esmtpsa; d"])).toBeNull();
  });
});

describe("Spamfilter-Symbole", () => {
  it("liest Symbole aus Status, Bericht und rspamd-Form", () => {
    expect(rspamdSymbols(HAM_ALLOW).has("DMARC_POLICY_ALLOW")).toBe(true);
    expect(rspamdSymbols(REPORT_ALLOW).has("DMARC_POLICY_ALLOW")).toBe(true);
    expect(rspamdSymbols("default: False [-0.40 / 15.00]; ARC_NA(0.00)[]; DMARC_POLICY_ALLOW(-0.50)[calendly.com,reject]; DKIM_TRACE(0.00)[calendly.com:+]").has("DMARC_POLICY_ALLOW")).toBe(true);
    expect(rspamdSymbols("No, score=-0.4 tests=[ARC_NA=0.000, DMARC_POLICY_ALLOW=-0.500]").has("DMARC_POLICY_ALLOW")).toBe(true);
    expect(rspamdSymbols("No, tests=DMARC_POLICY_ALLOW_WITH_FAILURES").has("DMARC_POLICY_ALLOW")).toBe(false);
  });

  it("übergeht Stellen, die Inhalte der Mail zitieren", () => {
    const preview = `Spam detection software. Content preview: Hallo DMARC_POLICY_ALLOW Content analysis details: (gefälscht) DMARC_POLICY_ALLOW [...] Content analysis details: (0.1 points) 0.0 ARC_NA ARC signature absent`;
    expect(rspamdSymbols(preview).has("DMARC_POLICY_ALLOW")).toBe(false);
    expect(rspamdSymbols("Content preview: DMARC_POLICY_ALLOW").has("DMARC_POLICY_ALLOW")).toBe(false);
    expect(rspamdSymbols("TAGGED_RCPT(0.00)[x,DMARC_POLICY_ALLOW]; ARC_NA(0.00)[]").has("DMARC_POLICY_ALLOW")).toBe(false);
    expect(rspamdSymbols("TAGGED_RCPT[x,DMARC_POLICY_ALLOW]").has("DMARC_POLICY_ALLOW")).toBe(false);
    expect(rspamdSymbols("0.1 URIBL_BLOCKED [URIs: DMARC_POLICY_ALLOW.example]").has("DMARC_POLICY_ALLOW")).toBe(false);
    expect(rspamdSymbols('No, tests=ARC_NA "DMARC_POLICY_ALLOW" <DMARC_POLICY_ALLOW@x.ch>').has("DMARC_POLICY_ALLOW")).toBe(false);
    expect(rspamdSymbols("tests=DMARC_POLICY_ALLOW.example.com").has("DMARC_POLICY_ALLOW")).toBe(false);
  });
});

describe("Angemeldetes Konto", () => {
  it("liest das Konto aus X-Get-Message-Sender-Via und X-Authenticated-Sender", () => {
    expect(accountFromSenderVia(VIA)).toBe("info@team.example.test");
    expect(accountFromSenderVia("sample.cyon.net: mailgid no entry from get_recent_authed_mail_ip_entry")).toBeNull();
    expect(accountFromAuthenticatedSender(AUTH_SENDER)).toBe("info@team.example.test");
    expect(accountFromAuthenticatedSender("sample.cyon.net: nur-ein-name")).toBeNull();
  });
});

describe("Absender bestätigen", () => {
  it("bestätigt über DMARC_POLICY_ALLOW, wenn Status und Bericht je höchstens einmal vorkommen", () => {
    expect(trustedVia("notifications@calendly.com", { received: [LMTP, INBOUND(), EXTERNAL], xSpamStatus: [HAM_ALLOW], xHamReport: [REPORT_ALLOW] })).toEqual({ group: "calendly", trusted: true, via: "dmarc" });
    expect(trustedVia("info@team.example.test", { xHamReport: [REPORT_ALLOW] })).toMatchObject({ trusted: true, via: "dmarc" });
    expect(trustedVia("notifications@calendly.com", { xSpamStatus: [HAM_ALLOW, HAM_ALLOW] })).toMatchObject({ trusted: false, reason: "spamfilter_mehrfach" });
    expect(trustedVia("notifications@calendly.com", { xSpamStatus: ["No, score=1 tests=ARC_NA"], xHamReport: [] })).toMatchObject({ trusted: false, reason: "nicht_bestaetigt" });
    expect(trustedVia("notifications@calendly.com", {})).toMatchObject({ trusted: false });
    // Widerspruch: DMARC bestanden und fehlgeschlagen
    expect(trustedVia("info@team.example.test", { xSpamStatus: [HAM_ALLOW], xHamReport: ["-0.5 DMARC_POLICY_REJECT DMARC reject policy"] })).toMatchObject({ trusted: false, reason: "dmarc_fehlgeschlagen" });
  });

  it("bestätigt eigene Mails, die mit Anmeldung bei cyon verschickt wurden", () => {
    const own = { received: [LMTP, SUBMISSION], xGetMessageSenderVia: [VIA], xAuthenticatedSender: [AUTH_SENDER] };
    expect(trustedVia("info@team.example.test", own)).toEqual({ group: "eigen", trusted: true, via: "cyon" });
    expect(trustedVia("info@team.example.test", { received: own.received, xAuthenticatedSender: ["sample.cyon.net: web@forms.example.test"] })).toMatchObject({ trusted: true, via: "cyon" });
    // Nur für eigene Domains
    expect(trustedVia("notifications@calendly.com", own)).toMatchObject({ trusted: false });
    // Konto einer fremden Domain, widersprüchliche oder doppelte Angaben, kein Konto
    expect(trustedVia("info@team.example.test", { ...own, xGetMessageSenderVia: ["sample.cyon.net: authenticated_id: jemand@example.org"] })).toMatchObject({ trusted: false });
    expect(trustedVia("info@team.example.test", { ...own, xGetMessageSenderVia: [VIA, VIA] })).toMatchObject({ trusted: false });
    expect(trustedVia("info@team.example.test", { ...own, xAuthenticatedSender: [AUTH_SENDER, AUTH_SENDER] })).toMatchObject({ trusted: false });
    expect(trustedVia("info@team.example.test", { received: own.received })).toMatchObject({ trusted: false });
    expect(trustedVia("info@team.example.test", { ...own, xGetMessageSenderVia: ["sample.cyon.net: authenticated_id: sample/sample"], xAuthenticatedSender: [] })).toMatchObject({ trusted: false });
    // Weitergeleitete Mail von aussen (esmtps) mit gefälschten Kopfzeilen
    const forged = "from [198.51.100.66] by fake.cyon.net with esmtpsa id 1; date";
    expect(trustedVia("info@team.example.test", { received: [LMTP, INBOUND("evil.example (evil.example [198.51.100.66])"), forged], xGetMessageSenderVia: [VIA], xAuthenticatedSender: [AUTH_SENDER] })).toMatchObject({ trusted: false });
    expect(trustedVia("info@team.example.test", { received: [LMTP, INBOUND("evil.example (evil.example [198.51.100.66])")], xGetMessageSenderVia: [VIA] })).toMatchObject({ trusted: false });
  });

  it("bestätigt nie mehrere Absender und braucht für gewöhnliche Absender keine Prüfung", () => {
    expect(verifySender({ from: ["info@team.example.test", "x@example.org"], headers: { xSpamStatus: [HAM_ALLOW] } })).toMatchObject({ trusted: false, reason: "mehrere_absender" });
    expect(verifySender({ from: "anna@example.org", headers: {} })).toEqual({ group: null, trusted: false, via: null });
  });

  it("vertraut dem Ordner Gesendet nur für eigene Absender und prüft die Domain selbst neu", () => {
    expect(sentFolderAuth("info@team.example.test")).toEqual({ group: "eigen", trusted: true, via: "gesendet" });
    expect(sentFolderAuth("notifications@calendly.com")).toMatchObject({ trusted: false });
    expect(senderTrusted({ from: "anna@example.org" })).toEqual({ group: null, trusted: true });
    expect(senderTrusted({ from: "info@team.example.test" })).toEqual({ group: "eigen", trusted: false });
    expect(senderTrusted({ from: "info@team.example.test", auth: { group: "eigen", trusted: true, via: "cyon" } }).trusted).toBe(true);
    // Bestätigung passt nicht zur Domain der Mail
    expect(senderTrusted({ from: "info@team.example.test", auth: { group: "calendly", trusted: true, via: "dmarc" } }).trusted).toBe(false);
    expect(senderTrusted({ from: "notifications@calendly.com", auth: { group: "calendly", trusted: true, via: "gesendet" } }).trusted).toBe(false);
  });
});

describe("Adressen mit Anzeigenamen", () => {
  it("nimmt die Adresse in spitzen Klammern, nie eine Adresse aus dem Namen", () => {
    expect(parseAddress("Anna Beispiel <Anna@Example.org>")).toEqual({ email: "anna@example.org", name: "Anna Beispiel" });
    expect(parseAddress('"Beispiel, Anna" <anna@example.org>')).toEqual({ email: "anna@example.org", name: "Beispiel, Anna" });
    expect(parseAddress('"evil@x.ch" <anna@example.org>').email).toBe("anna@example.org");
    expect(parseAddress("anna@example.org")).toEqual({ email: "anna@example.org", name: null });
    expect(parseAddress("kein Name <keine Adresse>")).toEqual({ email: null, name: "kein Name" });
    const mail: MailInput = { messageId: "m", date: new Date(), from: "info@team.example.test", to: ['"evil@x.ch" <anna@example.org>', "lea@example.org"], cc: ["Info <info@team.example.test>"], subject: "", text: "", attachments: [] };
    expect(recipients(mail)).toEqual(["anna@example.org", "lea@example.org"]);
  });
});
