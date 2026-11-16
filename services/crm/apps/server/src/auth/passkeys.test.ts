import { describe, expect, it } from "vitest";
import { createPasskeyService } from "./passkeys.ts";

const svc = createPasskeyService({ rpId: "crm.test", rpName: "AgentFlux CRM", origin: "https://crm.test" });

describe("Passkey-Optionen", () => {
  it("bitten bei der Einrichtung um einen Passkey auf diesem Gerät, nicht im Passwortmanager", async () => {
    const { options } = await svc.registrationOptions({ userName: "a@example.org", displayName: "A", excludeCredentialIds: [], preferPlatform: true });
    const o = options as { hints: string[]; authenticatorSelection: Record<string, unknown>; rp: { id: string } };
    expect(o.hints).toEqual(["client-device", "security-key"]);
    expect(o.authenticatorSelection).toMatchObject({ residentKey: "required", userVerification: "required", authenticatorAttachment: "platform" });
    expect(o.rp.id).toBe("crm.test");
  });

  it("geben den Hinweis auch bei der Anmeldung mit", async () => {
    const { options } = await svc.authenticationOptions({});
    const o = options as { hints: string[]; userVerification: string };
    expect(o.hints).toEqual(["client-device", "security-key"]);
    expect(o.userVerification).toBe("required");
  });
});
