import { readFileSync } from "node:fs";
import { join } from "node:path";
import { diffFiles } from "@gadgets/workshop-shared/code-change";
import type { RpcStub } from "capnweb";
import { z } from "zod";
import { FakeGoogle, googleGatekeeper } from "../__tests__/google-fake.js";
import { startHarness } from "../src/harness.js";
import { NetworkInterceptor, type Handler } from "../src/network-interceptor.js";
import { connect, signUp, stubFor, WorkpieceRecorder } from "../src/rpc-client.js";

import { breakdown, cohorts, report, table, type Report } from "./fixture.js";
export { breakdown, type Report } from "./fixture.js";

export function bigQueryFixture(referencedTable = table): Handler {
  return async (url, method, headers, request) => {
    if (url.origin !== "https://bigquery.googleapis.com" || method !== "POST" ||
        headers.get("authorization") !== "Bearer token-analyst") return null;
    const base = "/bigquery/v2/projects/studio-demo/";
    if (url.pathname === base + "jobs") {
      return Response.json({ statistics: { query: {
        statementType: "SELECT", totalBytesProcessed: "8192", referencedTables: [referencedTable],
      } } });
    }
    if (url.pathname !== base + "queries") return null;
    const { query } = z.object({ query: z.string() }).parse(await request.json());
    const dimension = breakdown.parse(/SELECT (region|platform) AS segment/.exec(query)?.[1]);
    const names = ["segment", "oct_players", "oct_returned", "nov_players", "nov_returned"];
    return Response.json({
      jobReference: { projectId: table.projectId, jobId: "retention" }, jobComplete: true,
      schema: { fields: names.map(name => ({ name, type: name === "segment" ? "STRING" : "INTEGER" })) },
      rows: cohorts[dimension].map(row => ({ f: row.map(value => ({ v: String(value) })) })),
    });
  };
}

export async function startWorkshop(bigQuery = bigQueryFixture()) {
  await using stack = new AsyncDisposableStack();
  const google = new FakeGoogle();
  const network = new NetworkInterceptor({ handlers: [google.handler, bigQuery] });
  network.install();
  stack.defer(() => network.uninstall());
  const harness = await startHarness({
    gatekeepers: [googleGatekeeper()], enableGadgetExecution: true,
    patchWorkshop: config => { delete config.build; },
  });
  stack.defer(() => harness.server.close());
  const api = stack.use(await signUp(stack.use(connect(harness.url)), "analyst"));
  const account = await google.connect(harness, api, "analyst");
  await google.grant(harness, api, account, "analyst", ["https://bigquery.googleapis.com/:projectId/*"]);
  const workspace = stack.use(await api.newWorkspace());
  using connection = await workspace.newGatekeeper(account.id,
    `https://bigquery.googleapis.com/${table.projectId}/${table.datasetId}/${table.tableId}`);
  if (!connection) throw new Error("Could not connect the demo BigQuery table");
  const gadget = stack.use(await workspace.createGadget("Day 7 retention", undefined, "RETENTION"));
  await gadget.bind("BIGQUERY", await connection.getId());
  const gadgetId = await gadget.getId();
  const recorder = new WorkpieceRecorder();
  using subscriber = stubFor(recorder);
  using _subscription = await workspace.subscribeToWorkpieces(subscriber);
  await recorder.loaded;
  const head = recorder.summaries.get(gadgetId);
  if (head?.type !== "gadget" || !head.commitId) throw new Error("Missing Gadget revision");
  const source = readFileSync(join(import.meta.dirname, "retention.js"), "utf8");
  const chat = await workspace.newChat("Install the retention report", null, "auto");
  await workspace.submitCodeChange(chat, {
    generation: 0, revision: 0, clientId: "retention", seq: 1,
    pins: [{ gadgetId, baseCommit: head.commitId }],
    change: diffFiles(new Map(), new Map([[gadgetId, new Map([["server.js", source]])]])),
  });
  if ((await workspace.mergeChanges(chat)).outcome !== "merged") throw new Error("Gadget install failed");

  const lifetime = stack.move();
  return {
    async read(dimension: Report["breakdown"]) {
      using facet = await gadget.connectToGadget() as RpcStub<{ report(dimension: string): Report }>;
      using result = await facet.report(dimension);
      return report.parse(result);
    },
    unmocked: () => network.getUnmockedCalls(),
    [Symbol.asyncDispose]: () => lifetime.disposeAsync(),
  };
}
