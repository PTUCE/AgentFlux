import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { schema } from "@crm/db";
import { bootstrapSuperadmin, setup, type Env, type TestDevice } from "../testing/harness.ts";
import { setTransportFactoryForTests } from "../mail/invitation.ts";
import { updateSection } from "../settings/store.ts";

// Kein DNS und kein Mailserver: Adresse auflösen und Versand sind Attrappen.
vi.mock("../settings/connections.ts", async (original) => ({ ...(await original<object>()), resolvePublic: async () => "203.0.113.25" }));

let env: Env;
let admin: TestDevice;
let sent: Record<string, unknown>[];
let options: Record<string, unknown>[];

beforeEach(async () => {
  env = await setup();
  admin = await bootstrapSuperadmin(env);
  sent = [];
  options = [];
  setTransportFactoryForTests(async (o) => {
    options.push(o);
    return { sendMail: async (m) => void sent.push(m), close: () => {} };
  });
  const [alex] = await env.db.select().from(schema.users).where(eq(schema.users.email, "alex@example.org"));
  await updateSection(env.db, env.services.fieldKey, alex!.id, "smtp", { enabled: true, host: "smtp.beispiel.test", port: 465, user: "crm@beispiel.test", from: "crm@beispiel.test", recipients: "" }, { password: "smtp-geheim" });
});

async function invite(email = "lea@example.org") {
  const r = await admin.call("admin.users.invite", { name: "Lea Muster", email, role: "mitarbeit" });
  expect(r.ok).toBe(true);
  return { link: r.data.link as string, token: (r.data.link as string).split("/crm/#/einladung/")[1]! };
}

describe("Einladung per Mail", () => {
  it("schickt den Link mit festem Text an die Adresse der Einladung", async () => {
    const { link, token } = await invite();
    const r = await admin.call("admin.invitations.sendEmail", { token });
    expect(r).toMatchObject({ ok: true, data: { to: "lea@example.org" } });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: "lea@example.org", subject: "Einladung zum AgentFlux CRM", from: { address: "crm@beispiel.test" } });
    expect(String(sent[0]!.text)).toContain(link);
    expect(String(sent[0]!.text)).toContain("Hallo Lea Muster");
    // verschlüsselt, Zertifikat geprüft, mit dem echten Rechnernamen
    expect(options[0]).toMatchObject({ host: "203.0.113.25", secure: true, tls: { servername: "smtp.beispiel.test", rejectUnauthorized: true } });
    const events = await env.db.select().from(schema.securityEvents).where(eq(schema.securityEvents.kind, "invite.emailed"));
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events[0]!.details)).not.toContain(token);
  });

  it("lehnt unbekannte, widerrufene und zu oft verschickte Einladungen ab", async () => {
    expect(await admin.call("admin.invitations.sendEmail", { token: "A".repeat(43) })).toMatchObject({ ok: false, code: "not_found" });
    const { token } = await invite();
    for (let i = 0; i < 3; i++) expect((await admin.call("admin.invitations.sendEmail", { token })).ok).toBe(true);
    expect(await admin.call("admin.invitations.sendEmail", { token })).toMatchObject({ ok: false, code: "rate_limited" });
    const list = await admin.call("admin.users.list");
    const id = list.data.openInvitations[0].id;
    expect((await admin.call("admin.invitations.revoke", { id })).ok).toBe(true);
    const second = await invite("zora@example.org");
    await admin.call("admin.invitations.revoke", { id: (await admin.call("admin.users.list")).data.openInvitations.find((i: { email: string }) => i.email === "zora@example.org").id });
    expect(await admin.call("admin.invitations.sendEmail", { token: second.token })).toMatchObject({ ok: false, code: "not_found" });
  });

  it("meldet einen ausgeschalteten Mailversand verständlich", async () => {
    const [alex] = await env.db.select().from(schema.users).where(eq(schema.users.email, "alex@example.org"));
    await updateSection(env.db, env.services.fieldKey, alex!.id, "smtp", { enabled: false, host: "smtp.beispiel.test", port: 465, user: "crm@beispiel.test", from: "crm@beispiel.test", recipients: "" }, {});
    const { token } = await invite();
    const r = await admin.call("admin.invitations.sendEmail", { token });
    expect(r).toMatchObject({ ok: false, code: "mail_failed" });
    expect(sent).toHaveLength(0);
  });
});
