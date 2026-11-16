/**
 * Einladungslink per Mail. Empfänger ist immer die Adresse der Einladung, der Text ist fest: Über diese Funktion
 * lässt sich keine beliebige Mail an beliebige Adressen schicken. Der Versand selbst steht in mail/smtp.ts
 * (im Code abgesichert durch integrations/readonly.test.ts).
 */
import type { Db } from "../db.ts";
import { readSmtpAccount, sendTextMail } from "./smtp.ts";

export { MailError, setTransportFactoryForTests } from "./smtp.ts";

export function invitationMailText(input: { name: string; invitedBy: string; link: string; expiresAt: Date }) {
  const until = input.expiresAt.toLocaleString("de-CH", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Zurich" });
  return [
    `Hallo ${input.name}`,
    "",
    `${input.invitedBy} hat dich zum AgentFlux CRM eingeladen.`,
    "",
    "Öffne diesen Link auf dem Gerät, mit dem du arbeiten wirst, und richte dort deinen Passkey ein:",
    input.link,
    "",
    `Der Link gilt bis ${until} und nur einmal. Danach wird dein Gerät in der Sicherheitszentrale freigegeben.`,
    "",
    "AgentFlux",
  ].join("\n");
}

export async function sendInvitationMail(
  db: Db,
  fieldKey: CryptoKey,
  input: { to: string; name: string; invitedBy: string; link: string; expiresAt: Date },
): Promise<void> {
  const account = await readSmtpAccount(db, fieldKey);
  await sendTextMail(account, { to: input.to, subject: "Einladung zum AgentFlux CRM", text: invitationMailText(input) });
}
