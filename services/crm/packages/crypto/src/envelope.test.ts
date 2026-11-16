import { describe, expect, it } from "vitest";
import {
  deviceFingerprint,
  exportDevicePublicKey,
  generateDeviceKeyPair,
  generateServerKeyMaterial,
  importDevicePublicKey,
  importServerPrivateKey,
  importServerPublicKey,
} from "./keys.ts";
import {
  EnvelopeError,
  importSessionKey,
  isFresh,
  openEvent,
  openRequest,
  sealEvent,
  sealRequest,
  type RequestEnvelope,
} from "./envelope.ts";
import { fromBase64Url, toBase64Url } from "./encoding.ts";

async function setup() {
  const material = await generateServerKeyMaterial();
  const serverPublicKey = await importServerPublicKey(material.publicKey);
  const serverPrivateKeys = new Map([[material.kid, await importServerPrivateKey(material.privateKey)]]);
  const device = await generateDeviceKeyPair();
  const deviceJwk = await exportDevicePublicKey(device.publicKey);
  return { material, serverPublicKey, serverPrivateKeys, device, deviceJwk };
}

function flipLastChar(b64: string): string {
  const bytes = fromBase64Url(b64);
  bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 0x01;
  return toBase64Url(bytes);
}

describe("Anfrage und Antwort", () => {
  it("lässt sich verschlüsseln, öffnen, verifizieren und beantworten", async () => {
    const s = await setup();
    const sealed = await sealRequest({
      serverPublicKey: s.serverPublicKey,
      kid: s.material.kid,
      devicePrivateKey: s.device.privateKey,
      payload: { deviceId: "dev-1", op: "board.list", body: { spalte: "Neue Anfrage" } },
    });

    // Der Umschlag enthält keinen Klartext.
    expect(JSON.stringify(sealed.envelope)).not.toContain("board.list");
    expect(JSON.stringify(sealed.envelope)).not.toContain("Neue Anfrage");

    const opened = await openRequest({ envelope: sealed.envelope, serverPrivateKeys: s.serverPrivateKeys });
    expect(opened.payload.op).toBe("board.list");
    expect(opened.payload.body).toEqual({ spalte: "Neue Anfrage" });
    expect(isFresh(opened.payload.ts)).toBe(true);
    expect(await opened.verifySignature(await importDevicePublicKey(s.deviceJwk))).toBe(true);

    const response = await opened.sealResponse({ karten: [{ name: "Test" }] });
    expect(JSON.stringify(response)).not.toContain("Test");
    expect(await sealed.openResponse(response)).toEqual({ karten: [{ name: "Test" }] });
  });

  it("lehnt eine fremde Signatur ab", async () => {
    const s = await setup();
    const other = await generateDeviceKeyPair();
    const sealed = await sealRequest({
      serverPublicKey: s.serverPublicKey,
      kid: s.material.kid,
      devicePrivateKey: other.privateKey,
      payload: { deviceId: "dev-1", op: "board.list" },
    });
    const opened = await openRequest({ envelope: sealed.envelope, serverPrivateKeys: s.serverPrivateKeys });
    expect(await opened.verifySignature(await importDevicePublicKey(s.deviceJwk))).toBe(false);
  });

  it("lehnt einen veränderten Umschlag ab", async () => {
    const s = await setup();
    const sealed = await sealRequest({
      serverPublicKey: s.serverPublicKey,
      kid: s.material.kid,
      devicePrivateKey: s.device.privateKey,
      payload: { deviceId: "dev-1", op: "board.list" },
    });
    const tampered: RequestEnvelope = { ...sealed.envelope, ct: flipLastChar(sealed.envelope.ct) };
    await expect(openRequest({ envelope: tampered, serverPrivateKeys: s.serverPrivateKeys })).rejects.toThrow(EnvelopeError);
  });

  it("erkennt einen ausgetauschten Schlüsselteil über die Signatur", async () => {
    const s = await setup();
    const a = await sealRequest({
      serverPublicKey: s.serverPublicKey,
      kid: s.material.kid,
      devicePrivateKey: s.device.privateKey,
      payload: { deviceId: "dev-1", op: "a" },
    });
    const b = await sealRequest({
      serverPublicKey: s.serverPublicKey,
      kid: s.material.kid,
      devicePrivateKey: s.device.privateKey,
      payload: { deviceId: "dev-1", op: "b" },
    });
    // Signatur von a an den Inhalt von b geheftet
    const mixed: RequestEnvelope = { ...b.envelope, sig: a.envelope.sig };
    const opened = await openRequest({ envelope: mixed, serverPrivateKeys: s.serverPrivateKeys });
    expect(await opened.verifySignature(await importDevicePublicKey(s.deviceJwk))).toBe(false);
  });

  it("lehnt unbekannte Serverschlüssel und kaputte Umschläge ab", async () => {
    const s = await setup();
    const sealed = await sealRequest({
      serverPublicKey: s.serverPublicKey,
      kid: s.material.kid,
      devicePrivateKey: s.device.privateKey,
      payload: { deviceId: "dev-1", op: "x" },
    });
    await expect(
      openRequest({ envelope: { ...sealed.envelope, kid: "0000000000000000" }, serverPrivateKeys: s.serverPrivateKeys }),
    ).rejects.toThrow(EnvelopeError);
    for (const bad of [null, "text", {}, { ...sealed.envelope, v: 2 }, { ...sealed.envelope, ct: "<>" }]) {
      await expect(openRequest({ envelope: bad, serverPrivateKeys: s.serverPrivateKeys })).rejects.toThrow();
    }
  });

  it("lässt die Antwort einer Anfrage nicht mit dem Schlüssel einer anderen öffnen", async () => {
    const s = await setup();
    const first = await sealRequest({
      serverPublicKey: s.serverPublicKey,
      kid: s.material.kid,
      devicePrivateKey: s.device.privateKey,
      payload: { deviceId: "dev-1", op: "a" },
    });
    const second = await sealRequest({
      serverPublicKey: s.serverPublicKey,
      kid: s.material.kid,
      devicePrivateKey: s.device.privateKey,
      payload: { deviceId: "dev-1", op: "b" },
    });
    const opened = await openRequest({ envelope: first.envelope, serverPrivateKeys: s.serverPrivateKeys });
    const response = await opened.sealResponse({ geheim: true });
    await expect(second.openResponse(response)).rejects.toThrow(EnvelopeError);
  });
});

describe("Sitzung und Live-Updates", () => {
  it("leitet auf beiden Seiten denselben Sitzungsschlüssel ab", async () => {
    const s = await setup();
    const sealed = await sealRequest({
      serverPublicKey: s.serverPublicKey,
      kid: s.material.kid,
      devicePrivateKey: s.device.privateKey,
      payload: { deviceId: "dev-1", op: "auth.login" },
    });
    const opened = await openRequest({ envelope: sealed.envelope, serverPrivateKeys: s.serverPrivateKeys });
    const serverKey = await importSessionKey(await opened.sessionKeyBytes(), "encrypt");
    const clientKey = await sealed.sessionKey();

    const event = await sealEvent(serverKey, "sess-1", { typ: "karte.verschoben", id: 7 });
    expect(JSON.stringify(event)).not.toContain("verschoben");
    expect(await openEvent(clientKey, "sess-1", event)).toEqual({ typ: "karte.verschoben", id: 7 });
    // Ein Ereignis für eine andere Sitzung lässt sich nicht öffnen.
    await expect(openEvent(clientKey, "sess-2", event)).rejects.toThrow(EnvelopeError);
  });
});

describe("Schutz gegen Wiederholung", () => {
  it("akzeptiert nur Zeitstempel innerhalb von zwei Minuten", () => {
    const now = 1_800_000_000_000;
    expect(isFresh(now - 60_000, now)).toBe(true);
    expect(isFresh(now + 60_000, now)).toBe(true);
    expect(isFresh(now - 3 * 60_000, now)).toBe(false);
  });
});

describe("Gerätschlüssel", () => {
  it("ist nicht exportierbar und hat einen stabilen Fingerabdruck", async () => {
    const pair = await generateDeviceKeyPair();
    await expect(crypto.subtle.exportKey("jwk", pair.privateKey)).rejects.toThrow();
    const jwk = await exportDevicePublicKey(pair.publicKey);
    const fp = await deviceFingerprint(jwk);
    expect(fp).toMatch(/^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/);
    expect(await deviceFingerprint({ ...jwk })).toBe(fp);
  });

  it("weist ungültige öffentliche Schlüssel zurück", async () => {
    await expect(importDevicePublicKey({ kty: "EC", crv: "P-256", x: "kurz", y: "kurz" })).rejects.toThrow();
  });
});
