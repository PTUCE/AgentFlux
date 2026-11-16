import { and, asc, eq, gt, gte, isNull, lte } from "drizzle-orm";
import { schema } from "@crm/db";
import { isAutoReply, normEmail, senderTrusted, type MailInput, type Parsed, type SenderGroup } from "@crm/parsers";
import { addContactEmail, contactByEmail, createDeal, customerDeal, enrichDeal, dealsForRecipients, findContact, FLAG_CANCELED, FLAG_FOLLOWED, FLAG_NOSHOW, FLAG_RESCHEDULE, FLAG_STALE, flowStageBefore, FOLLOW_UP_POS, isInternal, latestDeal, logEvent, moveDeal, NO_REPLY_REVIVE_FLAGS, normBudget, openDeal, recentlyActive, SIDE_POS, STAGE, stageFromBookings, toInbox, upgradeName, when, type Actor, type DealRef } from "./rules.ts";
import { isFullName, nameFromAddress, prettyName } from "./names.ts";
import type { Services } from "../ops/types.ts";

/** at: Zeitpunkt des Ereignisses (Datum der Mail, der Buchung …), siehe rules.ts. */
type S = Pick<Services, "db" | "fieldKey" | "broadcaster"> & { at?: Date | undefined };

export interface MailOutcome {
  status: "verarbeitet" | "eingangskorb" | "ignoriert";
  dealId: string | null;
}

/** Häufige private Mailanbieter: unbekannte Absender von dort sind meist Interessentinnen. */
const PRIVATE_DOMAINS = /@(gmail|googlemail|bluewin|gmx|hotmail|outlook|live|icloud|me|yahoo|hispeed|sunrise|swissonline|green|web|t-online|freenet|protonmail|proton)\./i;
const REQUEST_WORDS = /anfrage|coaching|kennenlern|termin|interesse|frage|beratung|gespräch|kurs|angebot|unterstützung|hilfe|kontakt/i;

// ---------------------------------------------------------------- Termine (Calendly-Schnittstelle oder Mail als Rückfall)

export interface BookingSignal {
  event: "kennenlernen" | "coaching" | "andere";
  action: "neu" | "verschoben" | "abgesagt" | "nicht_erschienen" | "vorbei";
  email: string | null;
  name: string | null;
  firstCoaching?: boolean;
  dealId?: string | null;
  /** Wer abgesagt hat (Calendly: canceler_type). */
  canceledBy?: "host" | "invitee" | null;
  /** Kennung des Termins bei Calendly (für „anderer Termin noch gebucht?“). */
  bookingUri?: string | null;
}

/** Ein anderes kommendes Kennenlerngespräch der Karte (nicht `exceptUri`), noch gebucht. */
async function otherUpcomingIntro(s: S, dealId: string, exceptUri: string | null, at: Date): Promise<boolean> {
  const b = schema.bookings;
  const rows = await s.db
    .select({ uri: b.calendlyUri })
    .from(b)
    .where(and(eq(b.dealId, dealId), eq(b.kind, "kennenlernen"), eq(b.status, "gebucht"), gt(b.startAt, at)));
  return rows.some((r) => r.uri !== exceptUri);
}

export async function applyBooking(s: S, b: BookingSignal, actor: Actor): Promise<DealRef | null> {
  if (b.event === "andere") return null;
  // Termine des Teams (Tests, interne Besprechungen) sind keine Kundinnen
  if (await isInternal(s, b.email)) return null;
  let deal: DealRef | null = null;
  let contactId: string | null = null;
  if (b.dealId) {
    const [d] = await s.db.select({ id: schema.deals.id }).from(schema.deals).where(eq(schema.deals.id, b.dealId));
    if (d) {
      const { dealById } = await import("./rules.ts");
      deal = await dealById(s, d.id);
    }
  }
  if (!deal && (b.email || b.name)) {
    contactId = await findContact(s, b.email, b.name);
    deal = contactId ? await openDeal(s, contactId) : null;
  }
  // Calendly kennt meist den vollen Namen: ersetzt „Celia“ oder „Info“ auf einer bestehenden Karte
  if (b.name && (deal || contactId)) {
    contactId = await upgradeName(s, deal?.contactId ?? contactId!, b.name);
    // Zusammengeführt mit einer Person, die schon eine offene Karte hat: diese gilt
    if (!deal) deal = await openDeal(s, contactId);
  }

  if (b.event === "kennenlernen") {
    if (b.action === "neu" || b.action === "verschoben") {
      if (!deal) return createDeal(s, { name: b.name ?? "", email: b.email, stagePos: STAGE.gebucht, source: "calendly", contactId }, actor, { signal: "termin_gebucht" });
      // Auch aus „Nicht erschienen“: neuer Termin, die alte Markierung ist überholt
      await moveDeal(s, deal, STAGE.gebucht, actor, { removeFlags: [FLAG_CANCELED, FLAG_RESCHEDULE, FLAG_NOSHOW], signal: b.action === "neu" ? "termin_gebucht" : "termin_verschoben" });
      return deal;
    }
    if (!deal) return null;
    if (b.action === "abgesagt" && deal.actualPos === STAGE.gebucht && (await otherUpcomingIntro(s, deal.id, b.bookingUri ?? null, when(s)))) {
      await logEvent(s, deal.id, "termin_abgesagt", actor, { weiterer_termin: true });
    } else if (b.action === "abgesagt" && deal.actualPos === STAGE.gebucht) {
      // Von uns abgesagt: neuer Termin nötig („Nachfassen“). Von ihr abgesagt: „Verloren“, bis sie wieder bucht.
      if (b.canceledBy === "host") await moveDeal(s, deal, STAGE.nachfassen, actor, { addFlags: [FLAG_RESCHEDULE], signal: "termin_abgesagt_von_uns" });
      else await moveDeal(s, deal, STAGE.verloren, actor, { addFlags: [FLAG_CANCELED], signal: "termin_abgesagt" });
    } else if (b.action === "nicht_erschienen") {
      // Nicht erschienen: Spalte „Nicht erschienen“ (neuen Termin anbieten); in späteren Spalten nur die Markierung
      const back = deal.actualPos === STAGE.gebucht || deal.actualPos === STAGE.gefuehrt || deal.actualPos === STAGE.nachfassen || deal.actualPos === STAGE.nachgefasst;
      await moveDeal(s, deal, back ? STAGE.nicht_erschienen : null, actor, { allowBack: back, addFlags: [FLAG_NOSHOW], signal: "nicht_erschienen" });
    } else if (b.action === "vorbei" && deal.actualPos === STAGE.gebucht) {
      await moveDeal(s, deal, STAGE.gefuehrt, actor, { signal: "gespraech_vorbei" });
    }
    return deal;
  }

  // Coaching 1:1
  if (b.action !== "neu") return deal;
  if (!deal && contactId) {
    // Weitere Sitzungen einer Person, die schon gewonnen oder bezahlt ist: keine neue Karte, nur im Verlauf
    const latest = await latestDeal(s, contactId);
    if (latest && (latest.stagePos === STAGE.gewonnen || latest.stagePos === STAGE.bezahlt)) {
      await logEvent(s, latest.id, "coaching_termin", actor);
      return latest;
    }
  }
  if (!deal) return createDeal(s, { name: b.name ?? "", email: b.email, stagePos: STAGE.gewonnen, source: "calendly", contactId }, actor, { signal: "coaching_gebucht" });
  if (deal.stagePos < STAGE.gewonnen) await moveDeal(s, deal, STAGE.gewonnen, actor, { signal: "coaching_gebucht" });
  else await logEvent(s, deal.id, "coaching_termin", actor);
  return deal;
}

// ---------------------------------------------------------------- Absage per Mail

/**
 * Kennenlerngespräch per Mail abgesagt oder verschoben (nicht in Calendly storniert): wirkt wie eine Absage in
 * Calendly, damit es nie als „nicht erschienen“ zählt. Absage → „Verloren“ mit „Termin abgesagt“ (kommt zurück,
 * sobald sie neu bucht oder schreibt); Wunsch zu verschieben → „Nachfassen“ mit „Termin neu ansetzen“.
 * Der Termin wird als „abgesagt“ vermerkt (bookings.attendance; Zoom prüft ihn dann nicht mehr).
 */
export async function cancelIntroByMail(s: S, deal: DealRef, bookingId: string, note: "absage" | "verschieben", actor: Actor): Promise<void> {
  await s.db.update(schema.bookings).set({ attendance: "abgesagt", attendanceCheckedAt: new Date(), seenPast: true }).where(eq(schema.bookings.id, bookingId));
  if (deal.actualPos !== STAGE.gebucht && deal.actualPos !== STAGE.gefuehrt) return;
  if (note === "verschieben") await moveDeal(s, deal, STAGE.nachfassen, actor, { addFlags: [FLAG_RESCHEDULE], signal: "termin_verschieben", details: { per: "mail" } });
  else await moveDeal(s, deal, STAGE.verloren, actor, { addFlags: [FLAG_CANCELED], signal: "termin_abgesagt", details: { per: "mail" } });
}

async function sentMailToDeal(s: S, d: DealRef, invite: boolean, actor: Actor): Promise<void> {
  await logEvent(s, d.id, "mail_gesendet", actor, { signal: invite ? "einladung" : "gesendet", ...(FOLLOW_UP_POS.has(d.actualPos) ? { nachfassen: true } : {}) });
  if (invite && d.actualPos === STAGE.anfrage) await moveDeal(s, d, null, actor, { addFlags: [FLAG_FOLLOWED], signal: "einladung" });
  else if (d.actualPos === STAGE.nachfassen) await moveDeal(s, d, STAGE.nachgefasst, actor, { signal: invite ? "einladung" : "nachgefasst" });
}

/**
 * „Nicht erschienen“ laut Zoom zurücknehmen, wenn sie bis 24 Stunden nach dem Termin ein Zoom-Problem meldet:
 * Termin „unbekannt“, Markierung weg, Karte aus „Nicht erschienen“ (früher „Nachfassen“) zurück nach „geführt“.
 */
async function revertNoShow(s: S, deal: DealRef, at: Date, actor: Actor): Promise<void> {
  const b = schema.bookings;
  const [row] = await s.db
    .select({ id: b.id })
    .from(b)
    .where(and(eq(b.dealId, deal.id), eq(b.kind, "kennenlernen"), eq(b.attendance, "nicht_erschienen"), lte(b.startAt, new Date(at.getTime() + 2 * 3600_000)), gte(b.endAt, new Date(at.getTime() - 24 * 3600_000))))
    .orderBy(asc(b.startAt))
    .limit(1);
  if (!row) return;
  await s.db.update(b).set({ attendance: "unbekannt", attendanceCheckedAt: new Date() }).where(eq(b.id, row.id));
  const back = deal.actualPos === STAGE.nicht_erschienen || deal.actualPos === STAGE.nachfassen ? STAGE.gefuehrt : null;
  await moveDeal({ ...s, at }, deal, back, actor, { allowBack: back !== null, removeFlags: [FLAG_NOSHOW], signal: "zoom_problem" });
}

/** Das anstehende (oder gerade laufende) Kennenlerngespräch einer Karte, auf das sich eine Mail beziehen kann. */
async function upcomingIntro(s: S, dealId: string, at: Date) {
  const b = schema.bookings;
  const [row] = await s.db
    .select({ id: b.id, createdAt: b.createdAt })
    .from(b)
    .where(and(eq(b.dealId, dealId), eq(b.kind, "kennenlernen"), eq(b.status, "gebucht"), isNull(b.attendance), gt(b.startAt, at), lte(b.startAt, new Date(at.getTime() + 14 * 86_400_000))))
    .orderBy(asc(b.startAt))
    .limit(1);
  return row ?? null;
}

// ---------------------------------------------------------------- Mails

/** Anzeigenamen der Empfänger (für Vorschläge im Eingangskorb), höchstens zehn. */
function namesOf(mail: MailInput, to: string[]): string[] {
  const names = to.map((e) => mail.recipientNames?.[e]?.trim()).filter((n): n is string => Boolean(n));
  return [...new Set(names)].slice(0, 10).map((n) => n.slice(0, 200));
}

/**
 * Was mit einer Mail an eine Person ohne offene Karte geschieht (neueste Karte „Bezahlt“): „verlauf“ – nur im Verlauf
 * ihrer Karte (laufendes Coaching, Raten, Termine); „neue_karte“ – wie bei einer unbekannten Adresse (neuer Kauf).
 */
type CustomerChoice = "verlauf" | "neue_karte";

async function forRecipients(
  s: S,
  mail: MailInput,
  to: string[],
  onDeal: (d: DealRef) => Promise<void>,
  inboxReason: string | null,
  // Angebot oder Zusage an genau eine unbekannte Adresse: echte Kundin (z. B. per Telefon oder Instagram gekommen),
  // also gleich eine Karte anlegen statt sie in den Eingangskorb zu legen.
  autoCreate?: { stagePos: number; signal: string },
  onCustomer?: (c: { deal: DealRef; active: boolean }) => Promise<CustomerChoice>,
): Promise<MailOutcome> {
  const names = mail.recipientNames ?? {};
  const found = await dealsForRecipients(s, to, names);
  // Anzeigename mit Vor- und Nachname: ersetzt einen unvollständigen Namen der Person
  for (const f of found) if (f.contactId && isFullName(names[f.email])) f.contactId = await upgradeName(s, f.contactId, names[f.email]);
  const withDeal = found.filter((f) => f.deal);
  for (const f of withDeal) await onDeal(f.deal!);
  let handled = withDeal[0]?.deal?.id ?? null;
  const unknown: typeof found = [];
  for (const f of found) {
    if (f.deal) continue;
    const customer = f.contactId && onCustomer ? await customerDeal(s, f.contactId, mail.date) : null;
    if (customer && (await onCustomer!(customer)) === "verlauf") handled ??= customer.deal.id;
    else unknown.push(f);
  }
  if (handled) return { status: "verarbeitet", dealId: handled };
  if (autoCreate && unknown.length === 1) {
    const email = unknown[0]!.email;
    const name = prettyName(names[email]) || nameFromAddress(email, mail.text);
    // Ohne Anzeigenamen kommt der Name aus der Adresse („alina.beispiel@firma.test“): trägt genau eine Person diesen
    // vollen Namen, ist es ihre zweite Adresse
    let contactId = unknown[0]!.contactId;
    if (!contactId && !names[email]) {
      contactId = await findContact(s, email, name);
      const existing = contactId ? await openDeal(s, contactId) : null;
      if (existing) {
        await onDeal(existing);
        return { status: "verarbeitet", dealId: existing.id };
      }
    }
    const deal = await createDeal(
      s,
      { name: name.slice(0, 120), email, stagePos: autoCreate.stagePos, source: "email", contactId, flags: ["aus Mail erkannt"] },
      "postfach",
      { signal: autoCreate.signal },
    );
    await onDeal(deal);
    return { status: "verarbeitet", dealId: deal.id };
  }
  const external = found.map((f) => f.email);
  if (inboxReason && external.length) {
    await toInbox(s, "email", mail.messageId, inboxReason, { subject: mail.subject, to: external, toNames: namesOf(mail, external), date: mail.date.toISOString() });
    return { status: "eingangskorb", dealId: null };
  }
  return { status: "ignoriert", dealId: null };
}

/** Erkannte Typen, die eine Wirkung auf das Board hätten. */
const EFFECT_KINDS = new Set<Parsed["kind"]>(["anfrage", "calendly", "zoom_beitritt", "angebot", "zusage", "einladung", "gesendet", "eingang"]);

/**
 * Absender aus einer geschützten Domain, aber nicht bestätigt: bewegt nichts und hinterlegt
 * keine Rechnungshinweise. Eigene Domains mit möglicher Wirkung kommen in den Eingangskorb, Calendly und Zoom
 * werden übergangen.
 */
async function untrustedSender(s: S, mail: MailInput, p: Parsed, group: SenderGroup): Promise<MailOutcome> {
  if (group !== "eigen" || !EFFECT_KINDS.has(p.kind)) return { status: "ignoriert", dealId: null };
  const data: Record<string, unknown> = { subject: mail.subject, from: normEmail(mail.from) ?? mail.from, fromName: mail.fromName ?? null, date: mail.date.toISOString(), kind: p.kind };
  if ("to" in p) data.to = p.to.slice(0, 20);
  if (p.kind === "anfrage") Object.assign(data, { name: p.name, email: p.email || null, phone: p.phone, concern: p.concern, budgetRaw: p.budgetRaw });
  await toInbox(s, "email", mail.messageId, "absender_ungeprueft", data);
  return { status: "eingangskorb", dealId: null };
}

export async function applyMail(s: S, mail: MailInput, p: Parsed, opts: { calendlyApiActive: boolean }): Promise<MailOutcome> {
  const actor: Actor = "postfach";
  const sender = senderTrusted(mail);
  // Website-Anfrage mit nicht bestätigtem Absender: kann höchstens eine neue Karte anlegen, nie eine bestehende verschieben. Darum trotzdem als Karte,
  // markiert. Alles andere aus eigenen Domains bleibt streng.
  const unverifiedInquiry = !sender.trusted && sender.group === "eigen" && p.kind === "anfrage";
  if (!sender.trusted && !unverifiedInquiry) return untrustedSender(s, mail, p, sender.group!);
  switch (p.kind) {
    case "anfrage": {
      // Formular vom Team (Test): keine Karte
      if (await isInternal(s, p.email || null)) return { status: "ignoriert", dealId: null };
      let contactId = await findContact(s, p.email || null, p.name);
      if (contactId) contactId = await upgradeName(s, contactId, p.name);
      let existing = contactId ? await openDeal(s, contactId) : null;
      // „Gewonnen“ ohne Aktivität seit 90 Tagen: Die neue Anfrage ist ein neuer Vorgang (neue Karte)
      if (existing?.actualPos === STAGE.gewonnen && !(await recentlyActive(s, existing.id, mail.date))) existing = null;
      if (!existing && contactId) {
        const customer = await customerDeal(s, contactId, mail.date);
        if (customer?.active) {
          await logEvent(s, customer.deal.id, "anfrage_erneut", actor);
          return { status: "verarbeitet", dealId: customer.deal.id };
        }
      }
      const budgetNorm = normBudget(p.budgetRaw);
      if (existing) {
        // Automatisch abgeschlossene Karte („ohne Rückmeldung“): die neue Anfrage holt sie zurück
        if (existing.stagePos === 0) await moveDeal(s, existing, STAGE.anfrage, actor, { signal: "anfrage" });
        else await logEvent(s, existing.id, "anfrage_erneut", actor);
        // z. B. erst Termin gebucht, dann das Formular: fehlende Angaben auf der Karte ergänzen
        await enrichDeal(s, existing.id, { concern: p.concern, budgetRaw: p.budgetRaw, budgetNorm, phone: p.phone }, actor);
        return { status: "verarbeitet", dealId: existing.id };
      }
      const deal = await createDeal(
        s,
        {
          name: p.name,
          email: p.email || null,
          phone: p.phone,
          concern: p.concern,
          budgetRaw: p.budgetRaw,
          budgetNorm,
          stagePos: STAGE.anfrage,
          source: "formular",
          contactId,
          // Markierung nur bei neuen Mails: bei alten (Übernahme) ist die Ursache bekannt und sie würde nur stören
          flags: [...(p.budgetRaw && !budgetNorm ? ["Budget prüfen"] : []), ...(unverifiedInquiry && Date.now() - mail.date.getTime() < 14 * 86_400_000 ? ["Absender nicht bestätigt"] : [])],
        },
        actor,
        { signal: "anfrage", kanal: p.origin.channel },
      );
      return { status: "verarbeitet", dealId: deal.id };
    }
    case "calendly": {
      if (opts.calendlyApiActive) return { status: "ignoriert", dealId: null };
      const deal = await applyBooking(s, { event: p.event, action: p.action, email: p.email, name: p.name }, actor);
      return { status: deal ? "verarbeitet" : "ignoriert", dealId: deal?.id ?? null };
    }
    case "zoom_beitritt": {
      if (!p.meetingId) return { status: "ignoriert", dealId: null };
      const bk = schema.bookings;
      const [b] = await s.db.select({ id: bk.id, dealId: bk.dealId, kind: bk.kind, attendance: bk.attendance }).from(bk).where(eq(bk.meetingId, p.meetingId)).limit(1);
      if (!b?.dealId) return { status: "ignoriert", dealId: null };
      const { dealById } = await import("./rules.ts");
      const deal = await dealById(s, b.dealId);
      // Zoom schickt diese Mail nur, wenn eine Teilnehmerin vor uns im Meeting ist. Beim Kennenlerngespräch heisst
      // das sofort „erschienen“, auch wenn Zoom das Meeting danach nicht kennt (sie wartete, Gespräch z. B. per
      // Telefon). Eine frühere Markierung „nicht erschienen“ oder „per Mail abgesagt“ ist damit überholt.
      const intro = b.kind === "kennenlernen";
      if (intro && b.attendance !== "erschienen") await s.db.update(bk).set({ attendance: "erschienen", attendanceCheckedAt: new Date() }).where(eq(bk.id, b.id));
      if (!deal) return { status: "verarbeitet", dealId: b.dealId };
      const staleFlags = !intro ? [] : b.attendance === "nicht_erschienen" ? [FLAG_NOSHOW] : b.attendance === "abgesagt" ? [FLAG_CANCELED, FLAG_RESCHEDULE] : [];
      const stale = staleFlags.filter((f) => deal.flags.includes(f));
      // Das Kennenlerngespräch findet statt („geführt“); eine überholte Markierung holt die Karte aus einer
      // Nebenspalte bzw. „Verloren“ zurück. Sonst nur im Verlauf.
      const reopen = stale.length > 0 && (SIDE_POS.has(deal.actualPos) || deal.actualPos === STAGE.verloren);
      const target = deal.actualPos === STAGE.gebucht || reopen ? STAGE.gefuehrt : null;
      if (target !== null || stale.length) await moveDeal(s, deal, target, actor, { allowBack: reopen, removeFlags: stale, signal: "zoom_beitritt" });
      else await logEvent(s, deal.id, "zoom_beitritt", actor);
      return { status: "verarbeitet", dealId: b.dealId };
    }
    case "angebot":
      return forRecipients(
        s,
        mail,
        p.to,
        (d) => moveDeal(s, d, STAGE.angebot, actor, { removeFlags: ["nachgefasst"], signal: "angebot" }).then(() => undefined),
        "angebot_unbekannte_adresse",
        { stagePos: STAGE.angebot, signal: "angebot" },
        // Laufende Kundin: ein Angebot nur über den Betreff („Ihr Coaching-Programm …“) ist Teil des Coachings; mit
        // Angebots-PDF ist es ein neues Angebot (neue Karte)
        async (c) => {
          if (!c.active || p.via !== "betreff") return "neue_karte";
          await logEvent(s, c.deal.id, "mail_gesendet", actor, { signal: "angebot_kundin" });
          return "verlauf";
        },
      );
    case "zusage": {
      const refs = async (dealId: string) => {
        const mailDate = mail.date.toISOString().slice(0, 10);
        for (const n of p.invoiceNumbers) await s.db.insert(schema.dealInvoiceRefs).values({ dealId, refKey: `nr:${n}`, mailDate }).onConflictDoNothing();
        for (const k of p.slipNames) await s.db.insert(schema.dealInvoiceRefs).values({ dealId, refKey: `name:${k}`, mailDate }).onConflictDoNothing();
      };
      return forRecipients(
        s,
        mail,
        p.to,
        async (d) => {
          await moveDeal(s, d, STAGE.gewonnen, actor, { removeFlags: ["Unterlagen eingegangen"], signal: "zusage" });
          await refs(d.id);
          if (p.program) {
            const [row] = await s.db.select({ program: schema.deals.program }).from(schema.deals).where(eq(schema.deals.id, d.id));
            if (!row?.program) await s.db.update(schema.deals).set({ program: p.program }).where(eq(schema.deals.id, d.id));
          }
        },
        "zusage_unbekannte_adresse",
        { stagePos: STAGE.gewonnen, signal: "zusage" },
        // Kundin: Einzahlungsschein für eine weitere Rate → zu ihrer Karte (Bexio ordnet die Rechnung dort zu); Mail ohne
        // Einzahlungsschein an eine Person mit laufendem Auftrag (Termine, Buchungslink) → nur im Verlauf. Ein neuer Einzahlungsschein
        // ohne Raten-Hinweis ist ein neuer Kauf (Verlängerung, zweites Programm) → neue Karte.
        async (c) => {
          const slip = p.invoiceNumbers.length > 0 || p.slipNames.length > 0;
          if (!p.installment && (slip || !c.active)) return "neue_karte";
          await refs(c.deal.id);
          await logEvent(s, c.deal.id, "mail_gesendet", actor, { signal: p.installment ? "zusage_rate" : "zusage_kundin" });
          return "verlauf";
        },
      );
    }
    case "einladung":
    case "gesendet":
      return forRecipients(s, mail, p.to, (d) => sentMailToDeal(s, d, p.kind === "einladung", actor), null, undefined, async (c) => {
        await logEvent(s, c.deal.id, "mail_gesendet", actor, { signal: p.kind });
        return "verlauf";
      });
    case "eingang": {
      if (await isInternal(s, p.from)) return { status: "ignoriert", dealId: null };
      const contactId = await contactByEmail(s, p.from);
      const deal = contactId ? await openDeal(s, contactId) : null;
      if (deal && isAutoReply(mail)) {
        await logEvent(s, deal.id, "mail_eingegangen", actor, { automatisch: true }, undefined, undefined, false);
        return { status: "verarbeitet", dealId: deal.id };
      }
      if (deal) {
        // termin: was sie über einen Termin schreibt (Absage, Verschieben, Zoom-Problem) – für die Prüfung „erschienen?“
        await logEvent(s, deal.id, "mail_eingegangen", actor, { anhang: p.hasAttachment, ...(p.meeting ? { termin: p.meeting } : {}) });
        // Zoom-Problem gemeldet, nachdem Zoom schon „nicht erschienen“ entschieden hat (bis 24 Stunden nach dem Termin):
        // zurücknehmen – sie wollte teilnehmen (vielleicht fand das Gespräch telefonisch statt)
        if (p.meeting === "technik") await revertNoShow({ ...s, at: mail.date }, deal, mail.date, actor);
        // Absage oder Verschieben eines anstehenden Kennenlerngesprächs per Mail (ausser sie hat gerade selbst neu gebucht)
        if ((p.meeting === "absage" || p.meeting === "verschieben") && deal.actualPos === STAGE.gebucht) {
          const intro = await upcomingIntro(s, deal.id, mail.date);
          if (intro && Math.abs(intro.createdAt.getTime() - mail.date.getTime()) > 86_400_000) {
            await cancelIntroByMail({ ...s, at: mail.date }, deal, intro.id, p.meeting, actor);
            return { status: "verarbeitet", dealId: deal.id };
          }
        }
        // Unterschriebener Vertrag / Anmeldung / Bestätigung als Anhang: Zusage von ihr → „Gewonnen“ (auch aus
        // „Nachfassen“ oder automatisch „Verloren“); sonst bei einem Angebot nur „Unterlagen eingegangen“
        if (p.signed && (deal.stagePos < STAGE.gewonnen)) await moveDeal(s, deal, STAGE.gewonnen, actor, { removeFlags: ["Unterlagen eingegangen"], signal: "zusage_kundin" });
        else if (deal.actualPos === STAGE.angebot && p.hasAttachment) await moveDeal(s, deal, null, actor, { addFlags: ["Unterlagen eingegangen"], signal: "unterlagen" });
        // Antwort aus „Nachfassen“, „Nachgefasst“ oder „Verloren“ (ohne Rückmeldung, selbst abgesagt): zurück in den
        // Ablauf, dorthin, wo die Karte stehen blieb. Automatische Antworten (Abwesenheit) zählen nicht. In „Nicht
        // erschienen“ bleibt die Karte, bis sie neu bucht (sonst landete sie ohne Termin in „gebucht“).
        // Nach einer bestätigten Absage oder stornierten Rechnung holt eine Antwort („Danke, alles Gute“) die Karte nicht zurück.
        if (deal.stagePos === 0 && deal.actualPos !== STAGE.nicht_erschienen && !p.signed && !deal.flags.some((f) => NO_REPLY_REVIVE_FLAGS.includes(f))) {
          let back = await flowStageBefore(s, deal);
          if (back === STAGE.gebucht) back = await stageFromBookings(s, deal.id, mail.date);
          await moveDeal(s, deal, back, actor, { allowBack: true, signal: "antwort" });
        }
        return { status: "verarbeitet", dealId: deal.id };
      }
      if (contactId) {
        // Kundin ohne offene Karte (neueste Karte „Bezahlt“): im Verlauf ihrer Karte (laufendes Coaching, Raten)
        const customer = await customerDeal(s, contactId, mail.date);
        if (customer) await logEvent(s, customer.deal.id, "mail_eingegangen", actor, { anhang: p.hasAttachment, ...(isAutoReply(mail) ? { automatisch: true } : {}) }, undefined, undefined, !isAutoReply(mail));
        return { status: "verarbeitet", dealId: customer?.deal.id ?? null };
      }
      // Nur neuere Mails in den Eingangskorb: bei der Übernahme alter Mails (Thunderbird, erster Abgleich) wäre er
      // sonst mit hunderten erledigten Mails voll.
      const recent = Date.now() - mail.date.getTime() < 14 * 86_400_000;
      if (recent && (PRIVATE_DOMAINS.test(p.from) || REQUEST_WORDS.test(mail.subject))) {
        await toInbox(s, "email", mail.messageId, "unbekannter_absender", { subject: mail.subject, from: p.from, fromName: mail.fromName ?? null, date: mail.date.toISOString(), snippet: mail.text.slice(0, 400) });
        return { status: "eingangskorb", dealId: null };
      }
      return { status: "ignoriert", dealId: null };
    }
    case "anmeldung":
    case "ignoriert":
      return { status: "ignoriert", dealId: null };
  }
}

export { addContactEmail };
