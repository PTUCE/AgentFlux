/**
 * Live-Kanal (Server-Sent Events). Ereignisse enthalten nur Art und Kennungen,
 * keine Kundendaten, und werden trotzdem pro Sitzung verschlüsselt.
 * Der Browser holt geänderte Daten danach über eine normale verschlüsselte Anfrage.
 */
import { sealEvent, toBase64Url } from "@crm/crypto";

export interface LiveEvent {
  type: "deal.changed" | "board.changed" | "session.ended" | "device.changed" | "alert.new";
  dealId?: string;
}

interface Connection {
  sessionKeyB64: string;
  sessionId: string;
  userId: string;
  role: string;
  key: CryptoKey;
  send(data: string): void;
  close(): void;
}

export class Broadcaster {
  private readonly connections = new Set<Connection>();

  add(conn: Connection): () => void {
    this.connections.add(conn);
    return () => this.connections.delete(conn);
  }

  /** An alle offenen Verbindungen; mit Filter z. B. nur an Superadmins. */
  async publish(event: LiveEvent, filter?: (c: { userId: string; role: string }) => boolean): Promise<void> {
    for (const conn of this.connections) {
      if (filter && !filter(conn)) continue;
      try {
        const env = await sealEvent(conn.key, conn.sessionId, event);
        conn.send(JSON.stringify(env));
      } catch {
        conn.close();
      }
    }
  }

  /** Beendet die Verbindungen einer Sitzung (z. B. Gerät gesperrt). */
  async endSession(idHash: Uint8Array): Promise<void> {
    const key = toBase64Url(idHash);
    for (const conn of this.connections) {
      if (conn.sessionKeyB64 === key) {
        try {
          conn.send(JSON.stringify(await sealEvent(conn.key, conn.sessionId, { type: "session.ended" })));
        } catch {
          /* egal */
        }
        conn.close();
        this.connections.delete(conn);
      }
    }
  }

  get size(): number {
    return this.connections.size;
  }
}
