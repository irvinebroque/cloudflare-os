import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { chromium } from "playwright";
import { z } from "zod";
import { embedding } from "./origins.js";
import { Reports } from "./reports.js";
import { startApp } from "./server.js";
import { bigQueryFixture, startWorkshop, type Report } from "./workshop.js";

const code = randomUUID();
const example: Report = {
  breakdown: "region", overall: { october_pct: 25, november_pct: 27 },
  segments: [{ label: "Private label", october_pct: 22, november_pct: 29 }],
};

async function connect(origin: string) {
  const client = new Client({ name: "local-test", version: "1.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${origin}/mcp`));
  await client.connect(transport);
  return {
    client,
    async [Symbol.asyncDispose]() {
      await transport.terminateSession();
      await client.close();
    },
  };
}

test("client profiles constrain both the widget's child and the viewer's ancestors", async () => {
  const settings = { mcpOrigin: "https://example.com", viewerOrigin: "https://reports.example.com" };
  const hash = "c3d80a4ed901ee05b21755a88273b4a4";
  const profile = embedding({ ...settings, target: "claude" });
  assert.equal(profile.domain, `${hash}.claudemcpcontent.com`);
  assert.deepEqual(profile.ancestors, ["https://claude.ai", `https://${profile.domain}`]);
  const chat = embedding({ ...settings, target: "chatgpt" });
  assert.equal(chat.domain, settings.mcpOrigin);
  assert.deepEqual(chat.ancestors, ["https://chatgpt.com", `https://mcp-endpoint-${hash}.web-sandbox.oaiusercontent.com`]);
  assert.throws(() => embedding({ ...settings, target: "codex" }), /MCP_FRAME_ANCESTORS/);
  assert.throws(() => embedding({ ...settings, target: "codex", ancestors: ["https://*.example.com"] }), /exact HTTPS/);
  assert.throws(() => embedding({ ...settings, target: "claude", viewerOrigin: settings.mcpOrigin }), /separate/);
  assert.throws(() => embedding({ ...settings, target: "codex", ancestors: [settings.viewerOrigin] }), /separate/);
  await using app = await startApp({ code, read: async () => example, profile });
  await using session = await connect(app.host);
  const widget = await session.client.readResource({ uri: "ui://cloudflare-os/retention.html" });
  assert.deepEqual(widget.contents[0]._meta?.ui, {
    domain: profile.domain, csp: { frameDomains: [settings.viewerOrigin], connectDomains: [], resourceDomains: [] },
  });
  assert.equal((await fetch(app.host)).status, 404);
  const viewer = await fetch(`${app.viewer}/r/${randomUUID()}`);
  assert.equal(viewer.status, 200);
  assert.equal(viewer.headers.get("content-security-policy")?.split("; ")[1], `frame-ancestors ${profile.ancestors.join(" ")}`);
});

test("receipt and MCP App contain no private results; only the originating session can collect once", async () => {
  let reads = 0;
  await using app = await startApp({ code, read: async () => { reads++; return example; } });
  await using first = await connect(app.host);
  await using other = await connect(app.host);
  const { tools } = await first.client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).toSorted(), ["create_gadget", "get_release", "run_gadget"]);
  const { resourceUri } = z.object({ resourceUri: z.string() }).parse(tools.find(tool => tool.name === "run_gadget")?._meta?.ui);
  const widget = await first.client.readResource({ uri: resourceUri });
  assert.equal(widget.contents[0].mimeType, "text/html;profile=mcp-app");
  assert.deepEqual(widget.contents[0]._meta?.ui, { csp: {
    frameDomains: [app.viewer], connectDomains: [], resourceDomains: [],
  } });
  const invalid = await first.client.callTool({ name: "create_gadget", arguments: { breakdown: "region", sql: "custom" } });
  assert.equal(invalid.isError, true);
  const config = await first.client.callTool({ name: "create_gadget", arguments: { breakdown: "region" } });
  const parsed = z.object({ gadgetId: z.uuid(), destination: z.string() }).parse(config.structuredContent);
  const args = { gadgetId: parsed.gadgetId };
  assert.equal((await other.client.callTool({ name: "run_gadget", arguments: args })).isError, true);
  const receipt = await first.client.callTool({ name: "run_gadget", arguments: args });
  const { runId } = z.strictObject({ runId: z.uuid(), status: z.literal("private") }).parse(receipt.structuredContent);
  const take = (client: Client) => client.callTool({ name: "get_release", arguments: { runId } });
  const pending = await take(first.client);
  assert.deepEqual(pending.structuredContent, { status: "not_released" });
  const publicData = JSON.stringify([widget, config, receipt, pending]);
  assert.doesNotMatch(publicData, /Private label|october_pct|november_pct|confirmation/);
  assert.ok(!publicData.includes(code));
  const post = (path: string, body: object, origin = app.viewer) => fetch(app.viewer + path, {
    method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ runId, ...body }),
  });
  const crossOrigin = await post("/open", { code }, app.host);
  assert.equal(crossOrigin.status, 403);
  assert.equal(crossOrigin.headers.get("access-control-allow-origin"), null);
  assert.equal((await post("/open", { code: "wrong" })).status, 403);
  assert.equal(reads, 0);
  const screen = await post("/open", { code });
  assert.equal(screen.headers.get("cache-control"), "no-store");
  const { confirmation, preview, destination } = z.object({
    confirmation: z.uuid(), preview: z.string(), destination: z.string(),
  }).parse(await screen.json());
  assert.equal(destination, parsed.destination);
  assert.equal(preview, JSON.stringify(example.overall));
  assert.equal((await post("/open", { code })).status, 200);
  assert.equal(reads, 1);
  const approval = { confirmation, decision: "approve" };
  assert.equal((await post("/decide", { ...approval, destination: "another client" })).status, 400);
  assert.equal((await post("/decide", { ...approval, confirmation: randomUUID() })).status, 403);
  assert.equal((await post("/decide", approval, app.host)).status, 403);
  assert.deepEqual(await take(first.client), pending);
  assert.equal((await post("/decide", approval)).status, 204);
  assert.equal((await post("/decide", approval)).status, 403);
  assert.deepEqual(await take(other.client), pending);
  const released = await take(first.client);
  assert.deepEqual(released.content, [{ type: "text", text: preview }]);
  assert.deepEqual(released.structuredContent, example.overall);
  assert.deepEqual(await take(first.client), pending);
});

test("discard, timeouts and session teardown invalidate viewer decisions and uncollected releases", async () => {
  let now = 0;
  const reports = new Reports(async () => example, code, () => now);
  const start = async () => {
    const { runId } = reports.create("owner", "region");
    const screen = await reports.open(runId, code);
    assert.ok(screen);
    return { runId, confirmation: screen.confirmation };
  };
  const first = await start();
  const second = await start();
  assert.equal(await reports.decide(first.runId, second.confirmation, "approve"), false);
  assert.equal(await reports.decide(first.runId, first.confirmation, "discard"), true);
  assert.equal(await reports.open(first.runId, code), undefined);
  const third = await start();
  assert.equal(await reports.decide(third.runId, third.confirmation, "approve"), true);
  now += 600_000;
  assert.deepEqual(reports.take("owner", third.runId), { status: "not_released" });
  assert.equal(await reports.decide(second.runId, second.confirmation, "approve"), false);
  const last = await start();
  reports.prune("owner");
  assert.equal(await reports.decide(last.runId, last.confirmation, "approve"), false);
});

test("Google Gatekeeper stops the real Gadget before a query against an ungranted table", async () => {
  const google = bigQueryFixture({ projectId: "studio-demo", datasetId: "analytics", tableId: "ungranted" });
  const calls: string[] = [];
  await using workshop = await startWorkshop((url, method, headers, request) => {
    if (url.hostname === "bigquery.googleapis.com") calls.push(url.pathname);
    return google(url, method, headers, request);
  });
  await assert.rejects(workshop.read("region"));
  assert.deepEqual(calls, ["/bigquery/v2/projects/studio-demo/jobs"]);
  assert.deepEqual(workshop.unmocked(), []);
});

test("browser isolates the report from the chat and widget, including during chart interactions", async () => {
  await using stack = new AsyncDisposableStack();
  const workshop = stack.use(await startWorkshop());
  const app = stack.use(await startApp({ read: workshop.read, code }));
  const browser = await chromium.launch();
  stack.defer(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(8_000);
  const messages: string[] = [];
  await page.exposeFunction("recordMessage", (message: string) => messages.push(message));
  await page.addInitScript(`window.addEventListener('message', event => window.recordMessage(JSON.stringify(event.data)))`);
  await page.goto(app.host);
  const view = page.frameLocator("iframe").frameLocator("iframe");
  await view.locator("#code").fill(code);
  await view.locator("#code").press("Enter");
  await view.getByText("North America").waitFor();
  const widget = page.frames().find(frame => frame.url() === "about:srcdoc");
  assert.ok(widget);
  assert.equal(await widget.evaluate("document.querySelector('iframe').contentDocument === null"), true);
  assert.equal(await page.evaluate("document.querySelector('iframe').contentDocument.querySelector('iframe').contentDocument === null"), true);
  await view.locator("#table").click();
  assert.equal(await view.locator(".table").count(), 4);
  await view.locator("#review").click();
  assert.equal(await view.locator("#preview").textContent(), '{"october_pct":31,"november_pct":34}');
  await page.locator("#collect").click();
  await page.getByText(/not_released/).waitFor();
  assert.ok(messages.some(message => message.includes("ui/notifications/tool-result")));
  assert.doesNotMatch(messages.join(""), /North America|october_pct|november_pct|confirmation/);
  assert.ok(!messages.join("").includes(code));
  await view.locator("#approve").click();
  await view.getByText("Overall figures approved").waitFor();
  await page.locator("#collect").click();
  await page.getByText(/november_pct/).waitFor();
  assert.doesNotMatch(await page.locator("#trace").innerText(), /North America|segments/);
  await page.selectOption("#breakdown", "platform");
  await page.locator("#run").click();
  await view.locator("#code").fill(code);
  await view.locator("#open").click();
  await view.getByText("Android").waitFor();
  await view.locator("#discard").click();
  await view.getByText("Report discarded").waitFor();
  await page.locator("#collect").click();
  await page.getByText(/not_released/).waitFor();
  assert.deepEqual(workshop.unmocked(), []);
});
