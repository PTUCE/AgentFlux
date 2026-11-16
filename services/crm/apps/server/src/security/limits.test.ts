import { describe, expect, it } from "vitest";
import { FailureLimiter, limitKey } from "./limits.ts";

describe("Bremsen", () => {
  it("fasst IPv6-Adressen je /64-Netz zusammen, IPv4 einzeln", () => {
    expect(limitKey("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2::/64");
    expect(limitKey("2001:db8:1:2:bbbb:cccc:dddd:eeee")).toBe("2001:db8:1:2::/64");
    expect(limitKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(limitKey("::ffff:203.0.113.5")).toBe("203.0.113.5");
    expect(limitKey("203.0.113.5")).toBe("203.0.113.5");
    expect(limitKey(null)).toBe("unbekannt");
  });

  it("setzt nach einer Anmeldung auch die Verschärfung zurück und lässt sie sonst verfallen", () => {
    const l = new FailureLimiter(2, 60_000, 1000, 10_000);
    l.fail("k", 0);
    expect(l.fail("k", 1)).toBe(1000);
    l.fail("k", 2000);
    expect(l.fail("k", 2001)).toBe(2000);
    l.success("k");
    l.fail("k", 5000);
    expect(l.fail("k", 5001)).toBe(1000);
    // Lange nach der letzten Sperre verfällt die Verschärfung
    l.sweep(77_000);
    l.fail("k", 80_000);
    expect(l.fail("k", 80_001)).toBe(1000);
  });
});
