/**
 * Gemeinsame Testhilfe für Server-Tests: Datenbank im Speicher (PGlite), App mit Testschlüsseln,
 * Testgerät, das verschlüsselte Anfragen wie der Browser schickt. Wird nur von Tests geladen.
 */
import { expect } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { runMigrations, schema } from "@crm/db";
import {
  exportDevicePublicKey,
  generateDeviceKeyPair,
  generateServerKeyMaterial,
  importServerPrivateKey,
  importServerPublicKey,
  randomBytes,
  sealRequest,
  type RequestEnvelope,
} from "@crm/crypto";
import { buildApp } from "../app.ts";
import { loadConfig } from "../config.ts";
import { approveDeviceOnServer, createInvitation } from "../ops/auth.ts";
import type { PasskeyService } from "../auth/passkeys.ts";
import type { Db } from "../db.ts";

// Passkeys ohne echten Authenticator: Die Antwort sagt selbst, ob sie gültig ist.
// Die echte Prüfung (SimpleWebAuthn) wird im Browser-Test mit virtuellem Authenticator geprüft.
export const fakePasskeys: PasskeyService = {
  async registrationOptions() {
    const challenge = `reg-${crypto.randomUUID()}`;
    return { options: { challenge }, challenge };
  },
  async verifyRegistration({ response }) {
    const r = response as { ok?: boolean; id?: string; deviceType?: "singleDevice" | "multiDevice" };
    if (!r?.ok || !r.id) return null;
    return { credentialId: r.id, publicKey: new Uint8Array([1, 2, 3]), counter: 0, transports: [], deviceType: r.deviceType ?? "singleDevice", backedUp: false };
  },
  async authenticationOptions({ allowCredentialIds }) {
    const challenge = `auth-${crypto.randomUUID()}`;
    return { options: { challenge, allowCredentials: (allowCredentialIds ?? []).map((id) => ({ id })) }, challenge };
  },
  credentialIdOf(response) {
    const id = (response as { id?: unknown })?.id;
    return typeof id === "string" ? id : null;
  },
  async verifyAuthentication({ response, passkey }) {
    return (response as { ok?: boolean })?.ok ? { newCounter: passkey.counter + 1 } : null;
  },
};

export async function setup() {
  const pg = new PGlite();
  await runMigrations({
    exec: (sql) => pg.exec(sql),
    appliedVersions: async () => (await pg.query<{ version: string }>("SELECT version FROM schema_migrations")).rows.map((r) => r.version),
  });
  const db = drizzle(pg, { schema }) as unknown as Db;
  const material = await generateServerKeyMaterial();
  const serverPublicKey = await importServerPublicKey(material.publicKey);
  const fieldKey = await crypto.subtle.importKey("raw", randomBytes(32), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  const config = loadConfig({
    NODE_ENV: "test",
    DATABASE_URL: "pglite",
    SERVER_KEYS_FILE: "x",
    FIELD_KEY_FILE: "x",
    ORIGIN: "https://crm.test",
    RP_ID: "crm.test",
  });
  const { app, services } = buildApp({
    db,
    config,
    serverPrivateKeys: new Map([[material.kid, await importServerPrivateKey(material.privateKey)]]),
    fieldKey,
    passkeys: fakePasskeys,
    notifier: { notify: async () => {} },
  });
  return { pg, db, app, services, kid: material.kid, serverPublicKey };
}

export type Env = Awaited<ReturnType<typeof setup>>;

export class TestDevice {
  readonly id = crypto.randomUUID();
  sessionId: string | undefined;
  private keys!: CryptoKeyPair;

  constructor(
    private readonly env: Env,
    private readonly ip = "203.0.113.10",
  ) {}

  async init() {
    this.keys = await generateDeviceKeyPair();
    return this;
  }

  async seal(op: string, body: unknown = {}, signWith?: CryptoKey) {
    return sealRequest({
      serverPublicKey: this.env.serverPublicKey,
      kid: this.env.kid,
      devicePrivateKey: signWith ?? this.keys.privateKey,
      payload: {
        deviceId: this.id,
        op,
        body,
        devicePublicKey: await exportDevicePublicKey(this.keys.publicKey),
        ...(this.sessionId ? { sessionId: this.sessionId } : {}),
      },
    });
  }

  async post(envelope: RequestEnvelope) {
    return this.env.app.inject({ method: "POST", url: "/api/v1/e", payload: envelope, headers: { "cf-connecting-ip": this.ip, "cf-ipcountry": "CH" } });
  }

  lastSetCookie: string | undefined;

  async call(op: string, body: unknown = {}): Promise<{ ok: boolean; code?: string; data?: any }> {
    const sealed = await this.seal(op, body);
    const res = await this.post(sealed.envelope);
    const sc = res.headers["set-cookie"];
    this.lastSetCookie = Array.isArray(sc) ? sc[0] : sc;
    if (res.statusCode !== 200) return { ok: false, code: `http_${res.statusCode}` };
    return (await sealed.openResponse(res.json())) as { ok: boolean; code?: string; data?: any };
  }

  async register(token: string, credentialId: string, deviceType: "singleDevice" | "multiDevice" = "singleDevice") {
    expect((await this.call("invite.check", { token })).ok).toBe(true);
    expect((await this.call("invite.registerOptions", { token })).ok).toBe(true);
    return this.call("invite.complete", { token, response: { ok: true, id: credentialId, deviceType }, deviceName: "Test-PC" });
  }

  async login(credentialId: string, valid = true, email = emailFor(credentialId)) {
    await this.call("auth.loginOptions", { email });
    const res = await this.call("auth.login", { response: { ok: valid, id: credentialId }, deviceName: "Test-PC" });
    if (res.ok && res.data?.status === "ok") this.sessionId = res.data.sessionId;
    return res;
  }

  async reauth(credentialId: string) {
    await this.call("auth.reauthOptions");
    return this.call("auth.reauth", { response: { ok: true, id: credentialId } });
  }
}

/** E-Mail-Adresse zur Test-Passkey-Kennung (Anmeldung: erst Adresse, dann Passkey). */
export function emailFor(credentialId: string) {
  if (credentialId.startsWith("cred-eva")) return "eva@example.org";
  if (credentialId.startsWith("cred-zwei")) return "zwei@example.org";
  return "alex@example.org";
}


/** Erster Superadmin über die Einrichtungs-Einladung, Gerät auf dem Server freigegeben, angemeldet. */
export async function bootstrapSuperadmin(env: Env, credentialId = "cred-admin-0000000001", ip = "198.51.100.1") {
  const token = await createInvitation(env.db, { name: "Alex", email: "alex@example.org", role: "superadmin", createdBy: null, bootstrap: true });
  const admin = await new TestDevice(env, ip).init();
  const reg = await admin.register(token, credentialId);
  expect(reg).toMatchObject({ ok: true, data: { status: "pending", approval: "server" } });
  await approveDeviceOnServer(env.db, env.services.securityLog, reg.data.fingerprint.toLowerCase());
  const login = await admin.login(credentialId);
  expect(login).toMatchObject({ ok: true, data: { status: "ok", user: { role: "superadmin" } } });
  return admin;
}
