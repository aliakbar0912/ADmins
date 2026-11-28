import pino from "pino";
import { config } from "./config.js";

/** Ring buffer of recent log lines, surfaced by GET /api/server/logs. */
export class Ring<T> {
  private buf: T[] = [];
  constructor(private readonly cap: number) {}
  push(item: T): void {
    this.buf.push(item);
    if (this.buf.length > this.cap) this.buf.splice(0, this.buf.length - this.cap);
  }
  latest(n: number): T[] {
    return this.buf.slice(Math.max(0, this.buf.length - n));
  }
  get size(): number {
    return this.buf.length;
  }
}

export interface LogLine {
  ts: number;
  level: string;
  msg: string;
}

export const logRing = new Ring<LogLine>(2000);

const levelNames: Record<number, string> = { 10: "trace", 20: "debug", 30: "info", 40: "warn", 50: "error", 60: "fatal" };

export const log = pino(
  {
    level: config.LOG_LEVEL,
    base: { app: "maus-server" },
    timestamp: () => `,"ts":${Date.now()}`,
  },
  {
    write(chunk: string) {
      try {
        const obj = JSON.parse(chunk) as { level: number; msg?: string; ts?: number };
        logRing.push({
          ts: obj.ts ?? Date.now(),
          level: levelNames[obj.level] ?? "info",
          msg: obj.msg ?? "",
        });
      } catch {
        /* non-JSON line */
      }
      process.stdout.write(chunk);
    },
  } as unknown as pino.DestinationStream
);

/** db latency / api latency samples */
export const apiRing = new Ring<{ ts: number; route: string; status: number; durMs: number }>(5000);
