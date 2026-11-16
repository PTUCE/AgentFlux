import { useQuery } from "@tanstack/react-query";
import { call, errorText, withReauth } from "../lib/api";
import { Icon, type IconName } from "../components/Icon";

type Values = Record<string, string | number | boolean>;
interface SettingsView {
  sections: Record<"general" | "erinnerung", { values: Values }>;
}

/** Eine Regel: Wenn (Auslöser), dann (was das CRM tut). */
type Rule = [wenn: string, dann: string];

const num = (v: unknown, fallback: number) => (typeof v === "number" ? v : Number(v) || fallback);

function Box({ icon, title, rules, note }: { icon: IconName; title: string; rules: Rule[]; note?: string }) {
  return (
    <section className="section rules-box">
      <div className="section-head">
        <Icon name={icon} size={16} />
        <h3>{title}</h3>
      </div>
      <ul className="rules-ifthen">
        {rules.map(([wenn, dann]) => (
          <li key={wenn}>
            <span className="rule-if">
              <span className="rule-word">Wenn</span> {wenn},
            </span>
            <span className="rule-then">
              <span className="rule-word">dann</span> {dann}
            </span>
          </li>
        ))}
      </ul>
      {note && <p className="rules-note">{note}</p>}
    </section>
  );
}

export function Rules() {
  const { data, error, isLoading } = useQuery({
    queryKey: ["admin", "settings"],
    queryFn: () => withReauth(() => call<SettingsView>("admin.settings.get")),
    retry: false,
  });
  const g = data?.sections.general.values ?? {};
  const e = data?.sections.erinnerung.values ?? {};
  const followUp = num(g.followUpDays, 14);
  const rounds = num(g.maxFollowUps, 3);
  const close = num(g.autoCloseDays, 60);
  const reminders = e.enabled === true ? "eingeschaltet" : "ausgeschaltet";
  const noShowDays = e.noShowEnabled === true ? `nach ${String(e.noShowDays)} Tagen` : "(diese Art ist aus)";
  const noBookingDays = e.noBookingEnabled === true ? `nach ${String(e.noBookingDays)} Tagen` : "(diese Art ist aus)";

  const requests: Rule[] = [
    ["jemand das Kontaktformular abschickt", "entsteht eine Karte in «Neue Anfrage»."],
    ["die Person schon eine offene Karte hat", "entsteht keine zweite Karte. Fehlende Angaben (Anliegen, Budget, Telefon) werden auf der Karte ergänzt."],
    ["ihre Karte von selbst nach «Verloren» ging (ohne Rückmeldung, Termin abgesagt, Rechnung storniert)", "holt die neue Anfrage genau diese Karte zurück nach «Neue Anfrage»."],
    ["eine Person mit laufendem Auftrag das Formular schickt (Karte «Bezahlt» mit Aktivität in den letzten 90 Tagen)", "entsteht keine neue Karte. Die Anfrage steht im Verlauf ihrer Karte."],
    ["ihre letzte Karte in «Gewonnen» oder «Bezahlt» seit 90 Tagen ohne Aktivität ist und sie das Formular schickt", "entsteht eine neue Karte: Das ist ein neuer Vorgang."],
    ["wir ein Angebot oder eine Zusage an eine Adresse schicken, die das CRM nicht kennt", "entsteht gleich eine Karte, markiert «Aus Mail» (z. B. kam sie per Telefon oder Instagram)."],
  ];

  const bookings: Rule[] = [
    ["sie in Calendly ein Kennenlerngespräch bucht", "geht die Karte nach «Gespräch gebucht», auch aus «Nicht erschienen», «Nachfassen» oder «Verloren»."],
    ["das Gespräch vorbei ist", "geht die Karte nach «Gespräch geführt». Mit Zoom wartet das CRM bis zu 3 Stunden auf das Ergebnis, ob sie da war."],
    ["sie vor uns im Zoom-Meeting ist (Beitrittsmail von Zoom)", "gilt sie sofort als erschienen."],
    ["sie laut Zoom oder Calendly nicht erschienen ist oder jemand in der Karte «Nicht erschienen» drückt", "geht die Karte nach «Nicht erschienen». Bucht sie neu, geht sie zurück nach «Gespräch gebucht»."],
    ["sie das Gespräch in Calendly selbst absagt", "geht die Karte nach «Verloren» mit dem Hinweis «Termin abgesagt»."],
    ["wir das Gespräch in Calendly absagen", "geht die Karte nach «Nachfassen» mit dem Hinweis «Termin neu ansetzen»."],
    ["sie einen von zwei gebuchten Terminen absagt", "bleibt die Karte bei «Gespräch gebucht»: Der andere Termin gilt."],
    ["sie per Mail vor dem Termin absagt", "zählt das wie eine Absage in Calendly. Will sie verschieben, geht die Karte nach «Nachfassen» mit «Termin neu ansetzen»."],
    ["sie bis 24 Stunden nach dem Termin ein Problem mit Zoom meldet", "zählt das nicht als «nicht erschienen» (wird auch nachträglich zurückgenommen)."],
    ["sie ein Coaching bucht", "geht die Karte nach «Gewonnen». Hat sie schon bezahlt, steht der Termin nur im Verlauf ihrer Karte."],
  ];

  const ourMails: Rule[] = [
    ["wir ein Angebot schicken (Angebots-PDF im Anhang oder Betreff wie «Coaching-Programme»)", "geht die Karte nach «Angebot verschickt»."],
    ["wir die Zusage schicken (Einzahlungsschein, Fragebogen, Rechnung, Vertrag, Buchungslink oder Terminvorschläge fürs Coaching)", "geht die Karte nach «Gewonnen»."],
    ["wir zum Kennenlerngespräch einladen («Ihre Anfrage», «Einladung zum Kennenlerngespräch»)", "bekommt eine neue Anfrage den Hinweis «Eingeladen»."],
    ["wir jemandem in «Nachfassen» schreiben oder eine Erinnerung hinausgeht", "geht die Karte nach «Nachgefasst», und die Runde zählt."],
    ["wir einer Person schreiben, deren neueste Karte in «Bezahlt» steht (Termine, Einladung, gewöhnliche Mail)", "entsteht keine zweite Karte. Die Mail steht im Verlauf ihrer Karte."],
    ["wir ihr den Einzahlungsschein für eine weitere Rate schicken («zweite Rate», «nächste Teilzahlung», «Restbetrag»)", "steht die Mail im Verlauf ihrer Karte, und Bexio ordnet die Rechnung dieser Karte zu."],
    [
      "wir einer Person mit laufendem Auftrag (Aktivität in den letzten 90 Tagen) eine Zusage ohne Einzahlungsschein (Buchungslink, Terminvorschläge) oder ein Angebot nur im Betreff schicken",
      "entsteht keine zweite Karte, die Mail steht im Verlauf. Ist sie seit 90 Tagen ohne Aktivität, ist es ein neuer Vorgang mit neuer Karte.",
    ],
    ["wir einer Person ein Angebots-PDF oder einen neuen Einzahlungsschein ohne Hinweis auf eine Rate schicken", "entsteht eine neue Karte («Angebot verschickt» bzw. «Gewonnen»): Das ist ein neuer Kauf (Verlängerung, zweites Programm)."],
  ];

  const herMails: Rule[] = [
    ["sie antwortet, während ihre Karte in «Nachfassen», «Nachgefasst» oder von selbst in «Verloren» liegt", "kommt die Karte zurück dorthin, wo sie stehen geblieben war. «Gespräch gebucht» nur, wenn noch ein Termin kommt."],
    ["ihre Karte nach einer stornierten Rechnung in «Verloren» liegt", "holt eine Antwort («Danke, alles Gute») sie nicht zurück. Nur eine neue Anfrage, Buchung, ein Angebot, eine Zusage oder eine Zahlung."],
    ["sie unterschriebene Unterlagen (Vertrag, Anmeldung) als Anhang schickt", "geht die Karte nach «Gewonnen». Andere Anhänge nach einem Angebot: nur der Hinweis «Unterlagen da»."],
    ["die Mail eine Abwesenheitsnotiz ist (an den Kopfzeilen der Mail oder am Betreff erkannt)", "zählt sie nicht als Antwort, bewegt nichts und hält die Karte nicht offen."],
    ["eine Person ohne offene Karte schreibt", "steht die Mail im Verlauf ihrer Karte in «Bezahlt»."],
  ];

  const invoices: Rule[] = [
    ["Bexio eine Zahlung zu ihrer Rechnung meldet", "geht die Karte nach «Bezahlt»."],
    ["eine offene Rechnung zu ihrer Karte gehört (ausgestellt frühestens 14 Tage vor der Karte)", "geht die Karte nach «Gewonnen»."],
    [
      "die einzige Rechnung einer Karte in «Gewonnen» storniert wird (keine andere Rechnung, kein Coaching-Termin)",
      "geht die Karte nach «Verloren» mit dem Hinweis «Rechnung storniert». Kommt eine neue Rechnung oder eine Zahlung, kehrt sie von selbst zurück.",
    ],
    ["die Person schon früher gekauft hat (Rechnung auch vor 2026)", "wird ihr die alte Rechnung zugeordnet, sobald sie im CRM auftaucht: Die Karte zählt als bestehender Auftrag."],
    ["sich eine Rechnung keiner Karte sicher zuordnen lässt", "kommt sie in den Eingangskorb. Wird sie später zugeordnet, ist der Eintrag von selbst erledigt."],
  ];

  const deadlines: Rule[] = [
    [`${followUp} Tage lang nichts passiert (keine Mail, kein Termin) bei einer Karte in «Neue Anfrage» bis «Angebot verschickt»`, "geht sie nach «Nachfassen». Dort steht, nach welchem Schritt es stockt."],
    [`nach dem Nachfassen wieder ${followUp} Tage nichts kommt`, `geht sie zurück nach «Nachfassen» für die nächste Runde, höchstens ${rounds}-mal. Danach geht sie nach «Verloren» («Ohne Rückmeldung»).`],
    [`${close} Tage lang gar nichts passiert`, "geht eine offene Karte nach «Verloren» («Ohne Rückmeldung»)."],
    ["ein Termin gebucht ist", "läuft keine Frist ab."],
    ["das Gespräch verpasst ist, kein neuer Termin gebucht ist und die Karte noch in «Gespräch gebucht» steht", "geht sie nach «Nicht erschienen»."],
    ["eine Mail oder Buchung kurz nach Ablauf einer Frist kommt", "holt das CRM die Frist zuerst nach. Die Mail wirkt also immer auf die Karte, wie sie nach der Frist steht."],
    ["das Postfach oder Calendly hinterherhängt (z. B. kurz nicht erreichbar)", "wartet das Aufräumen, bis alles gelesen ist. Sonst ginge eine Karte nach «Nachfassen», obwohl ihre Antwort schon da ist."],
  ];

  const people: Rule[] = [
    ["die E-Mail-Adresse bekannt ist", "gehört alles zu dieser Person, auch über mehrere Adressen."],
    ["die Adresse neu ist", "zählt der volle Name, aber nur, wenn genau eine Person im CRM so heisst. Die neue Adresse wird ihr zugeordnet."],
    ["eine Rechnung aus Bexio kommt", "wird sie über Rechnungsnummer, Bexio-Kontakt, Adresse oder Namen zugeordnet."],
    ["eine Adresse von uns selbst ist", "gehört sie nie zu einer Person und bewegt keine Karte."],
  ];

  const mailbox: Rule[] = [
    ["eine Mail im verbundenen Postfach ankommt oder verschickt wird", "liest das CRM sie innerhalb einer Minute: Posteingang, Gesendet und alle Unterordner, ausser Entwürfen, Spam und Papierkorb. Es ändert dort nichts, auch nicht «gelesen», und verschiebt nichts."],
    ["eine Mail angeblich von uns, von Calendly oder von Zoom kommt", "zählt sie nur, wenn sie nachweislich echt ist."],
    ["eine Mail Werbung ist oder von Plattformen wie Facebook, Instagram oder automatischen Absendern kommt", "wird sie übergangen."],
    ["das CRM etwas nicht sicher zuordnen kann (Mail von Unbekannten, Rechnung ohne passende Karte)", "legt es das im Eingangskorb ab, statt zu raten."],
    ["eine Karte laut Daten schon einen Auftrag hat, aber noch vor «Gewonnen» steht", "meldet die Selbstkontrolle sie jeden Morgen um 6 Uhr im Eingangskorb. Selbst verschiebt sie nichts."],
    ["in 7 Tagen 10 oder mehr Karten von Hand in eine andere Spalte verschoben werden", "kommt eine Warnmail an die Warnungsadresse (Einstellungen → Mailversand), höchstens einmal in 7 Tagen. Viel Handarbeit heisst meist, dass eine Regel fehlt oder nicht greift. Bewegungen durch den Abgleich zählen nicht."],
  ];

  const reminderRules: Rule[] = [
    ["sie nicht erschienen ist und noch keinen neuen Termin gebucht hat", `bekommt sie ${noShowDays} eine Erinnerung mit dem Buchungslink.`],
    ["nach einer Anfrage noch nie ein Termin gebucht wurde", `bekommt sie ${noBookingDays} eine Erinnerung mit dem Buchungslink.`],
    ["sie inzwischen selbst geschrieben hat", "geht keine Erinnerung hinaus."],
    ["eine Erinnerung fällig ist", "geht sie nur montags bis freitags zwischen 8 und 18 Uhr hinaus, höchstens eine pro Person am Tag, mit dem Text aus den Einstellungen."],
  ];

  return (
    <>
      <header className="page-head">
        <div>
          <div className="eyebrow">Nur für Superadmins</div>
          <h1>Regeln</h1>
          <p>Wann das CRM eine Karte wohin bewegt. Es arbeitet nur mit festen Regeln, ohne KI. Von Hand verschieben geht immer.</p>
        </div>
      </header>
      <div className="page-body rules">
        {isLoading ? (
          <div className="loading"><span className="spinner" />Wird geladen …</div>
        ) : error || !data ? (
          <div className="banner danger"><Icon name="alert" />{errorText(error)}</div>
        ) : (
          <>
            <Box icon="user" title="Anfragen und neue Karten" rules={requests} />
            <Box icon="calendar" title="Termine (Calendly und Zoom)" rules={bookings} />
            <Box icon="send" title="Mails von uns" rules={ourMails} />
            <Box icon="mail" title="Mails von ihr" rules={herMails} />
            <Box icon="check" title="Rechnungen und Zahlungen (Bexio)" rules={invoices} />
            <Box icon="clock" title="Fristen" rules={deadlines} note={`Einstellbar unter Einstellungen → Allgemein: ${followUp} Tage bis «Nachfassen», höchstens ${rounds}-mal nachfassen, ${close} Tage bis «Verloren».`} />
            <Box icon="user" title="Wie das CRM eine Person erkennt" rules={people} />
            <Box icon="inbox" title="Postfach, Eingangskorb, Selbstkontrolle" rules={mailbox} />
            <Box icon="send" title={`Erinnerungen (zurzeit ${reminders})`} rules={reminderRules} note="Ein- und ausschalten, Abstände und Texte unter Einstellungen → Erinnerungen." />
          </>
        )}
      </div>
    </>
  );
}
