import { randomUUID } from "node:crypto";
import type { Report } from "./workshop.js";

const lifetime = 10 * 60 * 1000;
type Dimension = Report["breakdown"];
type Snapshot = { report: Report; confirmation: string };
type Run = {
  owner: string;
  dimension: Dimension;
  expires: number;
  attempts: number;
  snapshot?: Promise<Snapshot>;
  approved?: Report["overall"];
};

export class Reports {
  private readonly runs = new Map<string, Run>();

  constructor(
    private readonly read: (dimension: Dimension) => Promise<Report>,
    private readonly code: string,
    private readonly now = Date.now,
  ) {}

  create(owner: string, dimension: Dimension) {
    this.prune();
    if (this.runs.size >= 128) throw new Error("Too many reports. Try again in ten minutes.");
    const runId = randomUUID();
    this.runs.set(runId, { owner, dimension, expires: this.now() + lifetime, attempts: 0 });
    return { runId, status: "private" };
  }

  prune(owner?: string) {
    for (const [id, run] of this.runs) {
      if (run.expires <= this.now() || run.owner === owner) this.runs.delete(id);
    }
  }

  private current(id: string) {
    const run = this.runs.get(id);
    return run && run.expires > this.now() ? run : undefined;
  }

  async open(id: string, code: string) {
    const run = this.current(id);
    if (!run || run.approved || run.attempts >= 5) return;
    if (code !== this.code) {
      run.attempts++;
      return;
    }
    run.snapshot ??= this.read(run.dimension).then(report => ({ report, confirmation: randomUUID() }));
    const { report, confirmation } = await run.snapshot;
    if (!this.current(id) || run.approved) return;
    return {
      segments: report.segments, breakdown: report.breakdown, preview: JSON.stringify(report.overall),
      destination: `Local MCP session ${run.owner.slice(0, 8)}`, confirmation, expires: run.expires,
    };
  }

  async decide(id: string, confirmation: string, decision: "approve" | "discard") {
    const run = this.current(id);
    if (!run?.snapshot) return false;
    const snapshot = await run.snapshot;
    if (snapshot.confirmation !== confirmation || !this.current(id) || run.approved) return false;
    if (decision === "discard") this.runs.delete(id);
    else {
      run.approved = snapshot.report.overall;
      delete run.snapshot;
    }
    return true;
  }

  take(owner: string, id: string) {
    const run = this.current(id);
    if (run?.owner !== owner || !run.approved) return { status: "not_released" };
    this.runs.delete(id);
    return run.approved;
  }
}
