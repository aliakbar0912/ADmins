import { Ring } from "./log.js";

export type PublishFn = (payload: unknown) => void;

export interface BusClient {
  id: string;
  publish: PublishFn;
  filterBotIds?: Set<string>;
}

/** Fan-out bus for WebSocket clients. Every frame gets a monotonically
 * increasing server-wide seq; each client keeps its own cursor and can replay
 * missed frames from a ring buffer after reconnect. */
class Bus {
  private clients = new Map<string, BusClient>();
  private ring = new Ring<{ seq: number; payload: unknown }>(1024);
  private seq = 0;

  add(client: BusClient) {
    this.clients.set(client.id, client);
  }

  remove(clientId: string) {
    this.clients.delete(clientId);
  }

  cursor(): number {
    return this.seq;
  }

  /** Frames since `lastSeq` (exclusive). */
  replay(lastSeq: number): Array<{ seq: number; payload: unknown }> {
    return this.ring.latest(this.ring.size).filter((f) => f.seq > lastSeq);
  }

  publish(payload: unknown): number {
    this.seq += 1;
    const frame = { seq: this.seq, payload };
    this.ring.push(frame);
    for (const c of this.clients.values()) {
      try {
        c.publish(frame);
      } catch {
        this.remove(c.id);
      }
    }
    return this.seq;
  }
}

export const bus = new Bus();
