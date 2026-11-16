// Disposable local Compose stack only. Creates accounts and exercises device approval.
import { chromium } from "playwright-core";
import { execFileSync } from "node:child_process";

const container = process.argv[2];
if (!/^afcrm-review[a-z0-9-]*-crm-1$/.test(container ?? "")) throw new Error("Use an isolated afcrm-review Compose project");
const cli = (...args) => execFileSync("docker", ["exec", container, "node", "--experimental-transform-types", "src/cli.ts", ...args], { encoding: "utf8" });
const email = "alex@example.org";
const invite = cli("invite:bootstrap", "--name", "Alex Demo", "--email", email).match(/http:\/\/localhost:\d+\/crm\/#\/einladung\/[\w-]+/)?.[0];
if (!invite) throw new Error("No localhost invitation found");
const shots = process.argv[3] ?? ".dev";

const browser = await chromium.launch({ channel: "msedge", headless: true });
const context = await browser.newContext({ viewport: { width: 1400, height: 850 }, locale: "de-CH" });
const shell = await context.newPage();
shell.setDefaultTimeout(12000);
const cdp = await context.newCDPSession(shell);
await cdp.send("WebAuthn.enable");
await cdp.send("WebAuthn.addVirtualAuthenticator", {
  options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
});

const bodies = [];
shell.on("request", (r) => r.url().includes("/api/v1/") && bodies.push(r.postData() ?? ""));
const errors = [];
shell.on("pageerror", (e) => errors.push(e.message));

const step = (t) => console.log(`✓ ${t}`);
const NAME = `Testkundin Geheim ${Math.random().toString(36).slice(2, 7)}`;

shell.on("console", (msg) => { if (msg.type() === "error") console.error(msg.text().slice(0, 200)); });
await shell.goto(invite);
await shell.getByRole("button", { name: "Passkey einrichten" }).waitFor();
await shell.screenshot({ path: `${shots}/e2e-einladung.png` });
await shell.getByRole("button", { name: "Passkey einrichten" }).click();
await shell.getByText("wird auf dem Server freigegeben").waitFor();
cli("device:approve", await shell.locator(".fingerprint").innerText());
step("Einladung angenommen, Passkey eingerichtet, Gerät freigegeben");
await shell.goto(new URL("/", invite).href);
await shell.getByRole("button", { name: "CRM", exact: true }).click();
const page = shell.frameLocator('iframe[title="AgentFlux CRM"]');
await page.getByLabel("E-Mail-Adresse").fill(email);
await shell.screenshot({ path: `${shots}/e2e-anmeldung.png` });
await page.getByRole("button", { name: "Mit Passkey anmelden" }).click();
await page.locator(".column").first().waitFor();
step(`Angemeldet; Board mit ${await page.locator(".column").count()} Spalten`);
await page.locator(".conn.on").waitFor({ timeout: 15000 });
step("Live-Kanal verbunden");
await shell.getByRole("button", { name: "Overview", exact: true }).click();
await shell.getByRole("button", { name: "CRM", exact: true }).click();
await page.locator(".column").first().waitFor();
const header = page.locator(".page-head");
await header.getByText("Abgleich noch nicht freigegeben").waitFor();
const inboxButton = header.getByRole("button", { name: /^Eingangskorb/ });
await inboxButton.waitFor();
step("Kopfzeile zeigt den Abgleich-Status (noch nicht freigegeben) und den Eingangskorb");

await page.getByRole("button", { name: "Neue Anfrage" }).click();
const newDialog = page.getByRole("dialog", { name: "Neue Anfrage" });
await newDialog.getByLabel("Name").fill(NAME);
await newDialog.getByLabel("Anliegen").fill("Vertrauliches Anliegen XYZ");
await shell.screenshot({ path: `${shots}/e2e-neue-anfrage.png` });
await page.getByRole("button", { name: "Anlegen" }).click();
const card = page.locator(".deal-card", { hasText: NAME });
await card.waitFor();
for (const [n, a] of [["Anna Beispiel", "Wünscht ein Angebot für das Team."], ["Lea Muster", "Frage zur nächsten Buchung."]]) {
  await page.getByRole("button", { name: "Neue Anfrage" }).click();
  const d = page.getByRole("dialog", { name: "Neue Anfrage" });
  await d.getByLabel("Name").fill(`${n} ${NAME.slice(-5)}`);
  await d.getByLabel("Anliegen").fill(a);
  await d.getByRole("button", { name: "Anlegen" }).click();
  await page.locator(".deal-card", { hasText: n }).first().waitFor();
}
step("Karte angelegt (dazu zwei weitere)");

const from = await card.boundingBox();
const target = await page.locator(".column").nth(1).locator(".column-body").boundingBox();
await shell.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
await shell.mouse.down();
await shell.mouse.move(from.x + from.width / 2 + 20, from.y + from.height / 2 + 5, { steps: 5 });
await shell.mouse.move(target.x + target.width / 2, target.y + 40, { steps: 20 });
await shell.mouse.up();
await page.locator(".column").nth(1).locator(".deal-card", { hasText: NAME }).waitFor({ timeout: 10000 });
await shell.waitForTimeout(800);
step("Karte per Drag and Drop in „Kennenlerngespräch gebucht“ verschoben");
await shell.screenshot({ path: `${shots}/e2e-board.png` });

await inboxButton.click();
const inboxPanel = page.getByRole("dialog", { name: "Eingangskorb" });
await inboxPanel.getByText("Nichts offen.").waitFor();
await shell.waitForTimeout(400); // Einblend-Animation des Panels abwarten
await shell.screenshot({ path: `${shots}/e2e-eingangskorb.png` });
await shell.keyboard.press("Escape");
await inboxPanel.waitFor({ state: "detached" });
step("Eingangskorb geöffnet (leer: „Nichts offen.“) und mit Escape geschlossen");

await card.click();
await page.getByRole("dialog").getByText("Vertrauliches Anliegen XYZ").waitFor();
await page.getByPlaceholder("Notiz schreiben").fill("Erste Notiz");
await page.getByRole("button", { name: "Notiz hinzufügen" }).click();
await page.locator(".note-body", { hasText: "Erste Notiz" }).waitFor();
await page.getByLabel("Paket").selectOption("mittel");
await page.getByLabel("Programm").fill("Premium Coaching");
await page.getByRole("button", { name: "Speichern" }).click();
await page.getByText("Gespeichert.").waitFor();
await page.getByRole("dialog").getByTitle("Karte verschoben von «Neue Anfrage» nach «Kennenlerngespräch gebucht»").waitFor();
await shell.screenshot({ path: `${shots}/e2e-karte.png` });
step("Karte geöffnet, Notiz gespeichert, Verlauf zeigt die Verschiebung");
await shell.keyboard.press("Escape");
await shell.waitForTimeout(600);
await shell.screenshot({ path: `${shots}/e2e-board-2.png` });

await page.getByRole("link", { name: "Sicherheitszentrale" }).click();
await page.getByText("Offene Warnungen").waitFor({ timeout: 15000 });
step("Sicherheitszentrale geöffnet (erneute Passkey-Bestätigung automatisch)");
if (await page.getByRole("tab", { name: /Einstellungen/ }).count()) throw new Error("Sicherheitszentrale hat noch einen Reiter „Einstellungen“");
await page.getByRole("navigation", { name: "Hauptnavigation" }).getByRole("link", { name: "Einstellungen" }).waitFor();
step("Kein Reiter „Einstellungen“ mehr in der Sicherheitszentrale; Seitenleisten-Link vorhanden");
await page.getByRole("button", { name: "Jetzt prüfen" }).click();
await page.getByText(/Unverändert/).waitFor();
step("Sicherheitsprotokoll geprüft: unverändert");
await shell.screenshot({ path: `${shots}/e2e-sicherheit.png` });
await page.getByRole("tab", { name: /Geräte/ }).click();
await page.locator("td code").first().waitFor();
await page.getByRole("tab", { name: /Zugriffe/ }).click();
await page.getByRole("cell", { name: NAME }).first().waitFor();
step("Geräteliste und Zugriffsprotokoll (Öffnen der Karte ist protokolliert)");

await page.getByRole("link", { name: "Einstellungen" }).click();
const imap = page.locator(".setting-card", { hasText: "Postfach (IMAP)" });
await imap.getByLabel("Server", { exact: true }).fill("imap.example.org");
await imap.getByLabel("Benutzername").fill("lese@example.org");
await imap.locator('input[type="password"]').fill("Test-Passwort-xyz");
await imap.getByRole("button", { name: "Speichern" }).click();
await imap.getByText(/Gespeichert am/).waitFor();
if (await imap.locator('input[type="password"]').count()) throw new Error("Passwortfeld nach dem Speichern noch offen");
step("Einstellungen: Postfach (IMAP) gespeichert, Passwort wird nicht mehr angezeigt");
await shell.screenshot({ path: `${shots}/e2e-einstellungen.png`, fullPage: true });

await page.getByRole("link", { name: "Sicherheitszentrale" }).click();
await page.getByText("Offene Warnungen").waitFor({ timeout: 15000 });
await page.getByRole("tab", { name: /Warnungen/ }).click();
const alertRows = page.locator(".table-wrap tbody tr");
await alertRows.filter({ hasText: "Zugangsdaten in den Einstellungen geändert" }).first().waitFor();
const resolveAll = page.getByRole("button", { name: "Alle erledigen" });
await resolveAll.waitFor();
const openBefore = await page.locator(".sec-bar").getByText(/nicht erledigt/).textContent();
await resolveAll.click();
await resolveAll.waitFor({ state: "detached", timeout: 15000 });
const states = await alertRows.locator("td:nth-child(4) .chip").allTextContents();
if (!states.length || states.some((s) => s.trim() !== "erledigt")) throw new Error(`Nach „Alle erledigen“ nicht alles erledigt: ${states.join(", ")}`);
await shell.screenshot({ path: `${shots}/e2e-warnungen.png` });
step(`Warnungen: „Alle erledigen“ (${openBefore?.trim()}) markiert alle ${states.length} als erledigt, Schaltfläche verschwindet`);

await page.getByRole("tab", { name: /Verbindungen/ }).click();
await page.getByRole("button", { name: /Aktualisieren|Neu laden/ }).first().waitFor();
step("Sicherheitszentrale: Reiter Verbindungen öffnet");

// Konten: neues Konto per Einladung
await page.getByRole("link", { name: "Konten" }).click();
await page.getByRole("heading", { name: "Konten", level: 1 }).waitFor();
await page.getByRole("button", { name: "Neues Konto" }).click();
const acc = page.getByRole("dialog", { name: "Neues Konto" });
await acc.getByLabel("Name").fill("Lea Muster");
await acc.getByLabel("E-Mail").fill("lea.muster@example.org");
await acc.getByRole("button", { name: "Einladung erstellen" }).click();
await acc.getByText(/#\/einladung\//).waitFor();
await acc.getByRole("button", { name: /Per E-Mail an lea\.muster@example\.org senden/ }).click();
await acc.getByText(/Mail nicht verschickt\..*(ausgeschaltet|nicht eingerichtet)/).waitFor();
await shell.screenshot({ path: `${shots}/e2e-konten.png` });
await acc.getByRole("button", { name: "Fertig" }).click();
await page.getByRole("cell", { name: /Lea Muster/ }).first().waitFor();
step("Konten: Konto per Einladung angelegt, Link einmal angezeigt, Mailversand meldet fehlende Einrichtung, offene Einladung gelistet");

// Kunden: Kartei, neue Kundin, Suche
await page.getByRole("link", { name: "Kunden" }).click();
await page.getByRole("heading", { name: "Kunden", level: 1 }).waitFor();
await page.getByText(NAME).first().waitFor();
await page.getByRole("button", { name: "Neuer Kunde" }).click();
const nc = page.getByRole("dialog", { name: "Neuer Kunde" });
await nc.getByLabel("Name").fill("Nora Kartei");
await nc.getByLabel("E-Mail").fill("nora.kartei@example.org");
await nc.getByRole("button", { name: "Anlegen" }).click();
await page.getByRole("dialog", { name: "Nora Kartei" }).waitFor();
await shell.screenshot({ path: `${shots}/e2e-kunden.png` });
await shell.keyboard.press("Escape");
await page.getByLabel("Kunden suchen").fill("kartei");
await page.getByText("Nora Kartei").first().waitFor();
step("Kunden: Kartei zeigt die Person der Karte, neue Kundin angelegt, Suche findet sie");

const leaks = ["Lea Muster", "lea.muster@example.org", "Nora Kartei", "nora.kartei@example.org", "Testkundin", "Vertrauliches", "Anna Beispiel", "Premium Coaching", "board.get", "deal.create", "Erste Notiz", "Test-Passwort-xyz", "imap.example.org"].filter((w) => bodies.some((b) => b.includes(w)));
if (leaks.length) throw new Error(`Klartext im Netzwerkverkehr gefunden: ${leaks.join(", ")}`);
step(`${bodies.length} Anfragen an den Server: kein Klartext im Netzwerkverkehr`);
if (errors.length) throw new Error(`Fehler im Browser: ${errors.join(" | ")}`);
step("keine Fehler im Browser");

await browser.close();
console.log("Gesamttest bestanden.");
