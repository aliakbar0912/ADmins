import os from "node:os";
import { execFile } from "node:child_process";
import { Ring, apiRing } from "./log.js";

export interface Sample {
  ts: number;
  cpuPercent: number;
  memUsedMb: number;
  memTotalMb: number;
}

const samples = new Ring<Sample>(720); // 3h at 15s cadence
let lastCpu = os.cpus().map((c) => c.times);

function cpuPercent(): number {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (let i = 0; i < cpus.length; i++) {
    const prev = lastCpu[i]!;
    const cur = cpus[i]!.times;
    const dIdle = cur.idle - prev.idle;
    const dTotal = cur.user - prev.user + (cur.nice - prev.nice) + (cur.sys - prev.sys) + (cur.irq - prev.irq) + dIdle;
    idle += dIdle;
    total += dTotal;
  }
  lastCpu = cpus.map((c) => c.times);
  return total > 0 ? Math.round((1 - idle / total) * 1000) / 10 : 0;
}

function sample() {
  samples.push({
    ts: Date.now(),
    cpuPercent: cpuPercent(),
    memUsedMb: Math.round(os.totalmem() - os.freemem()) / 1024 / 1024,
    memTotalMb: Math.round(os.totalmem() / 1024 / 1024),
  });
}

export function startMetrics(intervalMs = 15_000) {
  sample();
  return setInterval(sample, intervalMs);
}

export function currentStatus() {
  const s = samples.latest(1)[0];
  return {
    cpu: { percent: s?.cpuPercent ?? 0, cores: os.cpus().length },
    memory: {
      usedMb: Math.round(s?.memUsedMb ?? 0),
      totalMb: Math.round(s?.memTotalMb ?? 0),
      percent: s ? Math.round((s.memUsedMb / s.memTotalMb) * 1000) / 10 : 0,
    },
    uptimeSec: Math.round(process.uptime()),
  };
}

export function metricSeries(rangeMs: number) {
  const cutoff = Date.now() - rangeMs;
  return samples.latest(samples.size).filter((s) => s.ts >= cutoff);
}

export function diskUsage(): Promise<{ usedGb: number; totalGb: number; percent: number }> {
  return new Promise((resolve) => {
    execFile("df", ["-PBM", process.cwd()], (err, stdout) => {
      if (err) return resolve({ usedGb: 0, totalGb: 0, percent: 0 });
      const parts = stdout.trim().split("\n")[1]?.split(/\s+/) ?? [];
      const totalMb = Number(parts[1] ?? 0);
      const usedMb = Number(parts[2] ?? 0);
      resolve({
        usedGb: Math.round(usedMb / 1024),
        totalGb: Math.round(totalMb / 1024),
        percent: totalMb ? Math.round((usedMb / totalMb) * 1000) / 10 : 0,
      });
    });
  });
}

/** API latency aggregates over the ring (fed by the fastify onResponse hook). */
export function apiStats() {
  const rows = apiRing.latest(apiRing.size);
  const recent = rows.slice(-1000);
  const durs = recent.map((r) => r.durMs).sort((a, b) => a - b);
  const p = (q: number) => (durs.length ? durs[Math.min(durs.length - 1, Math.floor(q * durs.length))]! : 0);
  const windowMs = 60_000;
  const rps = recent.filter((r) => r.ts > Date.now() - windowMs).length / (windowMs / 1000);
  return {
    p50Ms: p(0.5),
    p95Ms: p(0.95),
    rps: Math.round(rps * 10) / 10,
    errors: recent.filter((r) => r.status >= 500).length,
    samples: recent.length,
  };
}
