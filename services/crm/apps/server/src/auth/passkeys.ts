/**
 * Passkey-Anmeldung (WebAuthn) über SimpleWebAuthn. Als Schnittstelle gekapselt,
 * damit die Server-Tests ohne echten Authenticator laufen können.
 */
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { randomBytes } from "@crm/crypto";

export interface RegisteredPasskey {
  credentialId: string;
  publicKey: Uint8Array;
  counter: number;
  transports: string[];
  deviceType: "singleDevice" | "multiDevice";
  backedUp: boolean;
}

export interface StoredPasskey {
  credentialId: string;
  publicKey: Uint8Array;
  counter: number;
  transports: string[];
}

export interface PasskeyService {
  registrationOptions(input: {
    userName: string;
    displayName: string;
    excludeCredentialIds: string[];
    preferPlatform: boolean;
  }): Promise<{ options: unknown; challenge: string }>;
  verifyRegistration(input: { response: unknown; challenge: string }): Promise<RegisteredPasskey | null>;
  authenticationOptions(input: { allowCredentialIds?: string[] }): Promise<{ options: unknown; challenge: string }>;
  /** Liest die Kennung des Passkeys aus der Antwort des Browsers, ohne sie zu prüfen. */
  credentialIdOf(response: unknown): string | null;
  verifyAuthentication(input: {
    response: unknown;
    challenge: string;
    passkey: StoredPasskey;
  }): Promise<{ newCounter: number } | null>;
}

export const PASSKEY_HINTS = ["client-device", "security-key"] as const;

export function createPasskeyService(cfg: { rpId: string; rpName: string; origin: string }): PasskeyService {
  return {
    async registrationOptions({ userName, displayName, excludeCredentialIds, preferPlatform }) {
      const options = await generateRegistrationOptions({
        rpName: cfg.rpName,
        rpID: cfg.rpId,
        userName,
        userDisplayName: displayName,
        userID: randomBytes(16),
        attestationType: "none",
        excludeCredentials: excludeCredentialIds.map((id) => ({ id })),
        authenticatorSelection: {
          residentKey: "required",
          userVerification: "required",
          ...(preferPlatform ? { authenticatorAttachment: "platform" as const } : {}),
        },
        supportedAlgorithmIDs: [-7, -257],
      });
      return { options: { ...options, hints: [...PASSKEY_HINTS] }, challenge: options.challenge };
    },

    async verifyRegistration({ response, challenge }) {
      try {
        const result = await verifyRegistrationResponse({
          response: response as Parameters<typeof verifyRegistrationResponse>[0]["response"],
          expectedChallenge: challenge,
          expectedOrigin: cfg.origin,
          expectedRPID: cfg.rpId,
          requireUserVerification: true,
        });
        if (!result.verified) return null;
        const info = result.registrationInfo;
        return {
          credentialId: info.credential.id,
          publicKey: new Uint8Array(info.credential.publicKey),
          counter: info.credential.counter,
          transports: info.credential.transports ?? [],
          deviceType: info.credentialDeviceType,
          backedUp: info.credentialBackedUp,
        };
      } catch {
        return null;
      }
    },

    async authenticationOptions({ allowCredentialIds }) {
      const options = await generateAuthenticationOptions({
        rpID: cfg.rpId,
        userVerification: "required",
        ...(allowCredentialIds ? { allowCredentials: allowCredentialIds.map((id) => ({ id })) } : {}),
      });
      return { options: { ...options, hints: [...PASSKEY_HINTS] }, challenge: options.challenge };
    },

    credentialIdOf(response) {
      if (typeof response !== "object" || response === null) return null;
      const id = (response as { id?: unknown }).id;
      return typeof id === "string" && /^[A-Za-z0-9_-]{16,1024}$/.test(id) ? id : null;
    },

    async verifyAuthentication({ response, challenge, passkey }) {
      try {
        const result = await verifyAuthenticationResponse({
          response: response as Parameters<typeof verifyAuthenticationResponse>[0]["response"],
          expectedChallenge: challenge,
          expectedOrigin: cfg.origin,
          expectedRPID: cfg.rpId,
          requireUserVerification: true,
          credential: {
            id: passkey.credentialId,
            publicKey: new Uint8Array(passkey.publicKey),
            counter: passkey.counter,
            transports: passkey.transports as never,
          },
        });
        if (!result.verified || !result.authenticationInfo.userVerified) return null;
        return { newCounter: result.authenticationInfo.newCounter };
      } catch {
        return null;
      }
    },
  };
}

/** Kurzlebiger Speicher für WebAuthn-Herausforderungen, pro Gerät und Zweck, einmal verwendbar. */
export class ChallengeStore {
  private readonly items = new Map<string, { challenge: string; data: unknown; expires: number }>();

  constructor(private readonly ttlMs = 5 * 60 * 1000) {}

  put(deviceId: string, purpose: string, challenge: string, data: unknown = null): void {
    this.items.set(`${purpose}:${deviceId}`, { challenge, data, expires: Date.now() + this.ttlMs });
  }

  take(deviceId: string, purpose: string): { challenge: string; data: unknown } | null {
    const key = `${purpose}:${deviceId}`;
    const item = this.items.get(key);
    this.items.delete(key);
    if (!item || item.expires < Date.now()) return null;
    return { challenge: item.challenge, data: item.data };
  }

  sweep(): void {
    const now = Date.now();
    for (const [k, v] of this.items) if (v.expires < now) this.items.delete(k);
  }
}
