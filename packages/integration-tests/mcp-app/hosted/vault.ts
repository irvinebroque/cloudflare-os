import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { createHash, randomBytes } from "node:crypto";
import { report, type Report } from "../fixture.js";
import assets from "./.wrangler/assets.json";

type Dimension = Report["breakdown"];
type Config = { session: string; expires: number; dimension: Dimension };
type Pairing = { digest: string; code: string; expires: number; linked: boolean };
type Run = Config & {
  snapshot?: Report; confirmation?: string; frameConfirmation?: string; approved?: Report["overall"]; pairings?: Pairing[];
};
type Session = { expires: number; claude: boolean };
type Entry = Config | Run | Session;
declare abstract class Gadget extends DurableObject {
  abstract report(dimension: Dimension): Promise<Report>;
}

const base = { compatibilityDate: "2026-09-04", mainModule: "server.js", globalOutbound: null };

export class QueryBinding extends WorkerEntrypoint<{ LOADER: WorkerLoader }> {
  async query(sql: string, options: { maxResults: number; maximumBytesBilled: number }): Promise<unknown> {
    const gatekeeper = this.env.LOADER.get("demo-google", () => ({
      ...base, compatibilityFlags: ["nodejs_compat"], modules: { "server.js": assets.gatekeeper },
    }));
    return gatekeeper.getEntrypoint<QueryBinding>().query(sql, options);
  }
}

function destination(session: string) {
  return `MCP session ${session.slice(0, 12)}`;
}

function digest(proof: string) {
  return createHash("sha256").update(proof).digest("hex");
}

export class Vault extends DurableObject<{ LOADER: WorkerLoader }> {
  private get store() { return this.ctx.storage.kv; }

  private read<Type extends Entry>(key: string) {
    const value = this.store.get<Type>(key);
    if (value && value.expires > Date.now()) return value;
  }

  private prune(session?: string) {
    let next = Infinity;
    let count = 0;
    for (const [key, entry] of this.store.list<Entry>()) {
      if (entry.expires <= Date.now() || (session && "session" in entry && entry.session === session)) {
        this.store.delete(key);
      } else {
        next = Math.min(next, entry.expires);
        count++;
      }
    }
    if (Number.isFinite(next)) this.ctx.waitUntil(this.ctx.storage.setAlarm(next));
    return count;
  }

  alarm() { this.prune(); }

  start(session: string, claude: boolean) {
    if (this.prune() >= 128) return false;
    this.store.put(`session:${session}`, { expires: Date.now() + 30 * 60_000, claude });
    this.prune();
    return true;
  }

  session(session: string) {
    return this.read<Session>(`session:${session}`);
  }

  close(session: string) {
    this.store.delete(`session:${session}`);
    this.prune(session);
  }

  create(session: string, dimension: Dimension) {
    const active = this.session(session);
    if (!active || this.prune() >= 128) return;
    const gadgetId = crypto.randomUUID();
    this.store.put(`config:${gadgetId}`, { dimension, session, expires: active.expires });
    return { gadgetId, breakdown: dimension, destination: destination(session) };
  }

  run(session: string, gadgetId: string) {
    const config = this.read<Config>(`config:${gadgetId}`);
    if (!config || config.session !== session || !this.session(session)) return;
    const runId = crypto.randomUUID();
    this.store.delete(`config:${gadgetId}`);
    this.store.put(`run:${runId}`, { ...config, expires: Math.min(config.expires, Date.now() + 600_000) });
    this.prune();
    return { runId, status: "private" };
  }

  private async compute(dimension: Dimension) {
    const gadget = this.ctx.facets.get<Gadget>("retention", () => {
      const sandbox = this.env.LOADER.get("retention", () => ({
        ...base, modules: { "server.js": assets.gadget }, env: { BIGQUERY: this.ctx.exports.QueryBinding({}) },
      }));
      return { class: sandbox.getDurableObjectClass<Gadget>("Gadget"), id: "retention" };
    });
    return report.parse(await gadget.report(dimension));
  }

  begin(runId: string) {
    const key = `run:${runId}`;
    const run = this.read<Run>(key);
    if (!run || run.approved) return;
    const pairings = (run.pairings ?? []).filter(pair => pair.expires > Date.now());
    if (pairings.length >= 4) return;
    const proof = randomBytes(32).toString("hex");
    const code = randomBytes(5).toString("hex");
    const expires = Math.min(run.expires, Date.now() + 180_000);
    pairings.push({ digest: digest(proof), code, expires, linked: false });
    this.store.put(key, { ...run, pairings });
    return { code, proof, expires };
  }

  link(runId: string, code: string) {
    const key = `run:${runId}`;
    const run = this.read<Run>(key);
    const pairing = run?.pairings?.find(pair => pair.code === code && pair.expires > Date.now());
    if (!run || !pairing || pairing.linked || run.approved) return false;
    pairing.linked = true;
    this.store.put(key, run);
    return true;
  }

  async redeem(runId: string, proof: string) {
    const key = `run:${runId}`;
    const run = this.read<Run>(key);
    const hash = digest(proof);
    const pairing = run?.pairings?.find(pair => pair.digest === hash && pair.expires > Date.now());
    if (!run || !pairing || run.approved) return;
    if (!pairing.linked) return { pending: true };
    this.store.put(key, { ...run, pairings: run.pairings?.filter(pair => pair.digest !== hash) });
    return this.open(runId, true);
  }

  async open(runId: string, frame = false) {
    const key = `run:${runId}`;
    let run = this.read<Run>(key);
    if (!run || run.approved) return;
    if (!run.snapshot) {
      const snapshot = await this.compute(run.dimension);
      run = this.read<Run>(key);
      if (!run || run.approved || snapshot.breakdown !== run.dimension) return;
      if (!run.snapshot) {
        run.snapshot = snapshot;
        run.confirmation = crypto.randomUUID();
        this.store.put(key, run);
      }
    }
    if (frame && !run.frameConfirmation) {
      run.frameConfirmation = crypto.randomUUID();
      this.store.put(key, run);
    }
    return {
      segments: run.snapshot.segments, breakdown: run.dimension, preview: JSON.stringify(run.snapshot.overall),
      destination: destination(run.session), confirmation: frame ? run.frameConfirmation : run.confirmation, expires: run.expires,
    };
  }

  decide(runId: string, confirmation: string, decision: "approve" | "discard", frame = false) {
    const key = `run:${runId}`;
    const run = this.read<Run>(key);
    if (!run?.snapshot || (frame ? run.frameConfirmation : run.confirmation) !== confirmation) return false;
    if (decision === "discard") this.store.delete(key);
    else {
      const { session, dimension, expires } = run;
      this.store.put(key, { session, dimension, expires, approved: run.snapshot.overall });
    }
    return true;
  }

  take(session: string, runId: string) {
    const key = `run:${runId}`;
    const run = this.read<Run>(key);
    if (!run?.approved || run.session !== session || !this.session(session)) return { status: "not_released" };
    this.store.delete(key);
    return run.approved;
  }
}
