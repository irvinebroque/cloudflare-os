import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { test } from "node:test";
import { parseEnv } from "node:util";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { convertV4MiniflareOptions, Miniflare, Response as LocalResponse } from "miniflare";
import { chromium } from "playwright";
import { z } from "zod";
import { asset } from "../assets.js";
import site from "./.wrangler/site.json" with { type: "json" };

async function fixture(stack: AsyncDisposableStack) {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = await exportJWK(publicKey);
  const email = "tester@example.org";
  const issue = (audience: string, identity = email) => new SignJWT({ email: identity })
    .setProtectedHeader({ alg: "RS256", kid: "test" }).setIssuer(site.ACCESS_ISSUER)
    .setAudience(audience).setSubject("tester").setExpirationTime("5m").sign(privateKey);
  const mcp = await issue(site.MCP_AUD);
  const viewer = await issue(site.REVIEW_AUD);
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, scriptPath: join(import.meta.dirname, ".wrangler/worker.mjs"),
    compatibilityDate: "2026-09-04", compatibilityFlags: ["nodejs_compat"],
    bindings: { ...site, OWNER_EMAIL: email }, workerLoaders: { LOADER: {} },
    durableObjects: { VAULT: { className: "Vault", useSQLite: true } },
    outboundService(request) {
      assert.equal(request.url, `${site.ACCESS_ISSUER}/cdn-cgi/access/certs`);
      return LocalResponse.json({ keys: [{ ...jwk, kid: "test" }] });
    },
  }));
  stack.defer(() => mf.dispose());
  const header = "Cf-Access-Jwt-Assertion";
  return { mf, header, issue, mcp, viewer };
}

test("hosted MCP: check identity, audience, session, preview, discard and single-use release", async () => {
  await using stack = new AsyncDisposableStack();
  const { mf, header, issue, mcp, viewer } = await fixture(stack);
  const review = (path: string, body: unknown, origin = site.REVIEW_ORIGIN, token = viewer) =>
    mf.dispatchFetch(site.REVIEW_ORIGIN + path, {
      method: "POST", body: JSON.stringify(body), headers: { [header]: token, Origin: origin, "Content-Type": "application/json" },
    });
  const connect = async () => {
    const client = new Client({ name: "Fixture", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL("/mcp", site.MCP_ORIGIN), {
      fetch: async (url, options) => {
        const headers = new Headers(options?.headers);
        headers.set(header, mcp);
        const response = await mf.dispatchFetch(String(url), {
          method: options?.method, headers: Object.fromEntries(headers), body: options?.body as string,
        });
        return new Response(response.body ? await response.text() : null, {
          status: response.status, headers: Object.fromEntries(response.headers),
        });
      },
    });
    await client.connect(transport);
    stack.defer(async () => { await transport.terminateSession(); await client.close(); });
    return client;
  };
  assert.equal((await mf.dispatchFetch(site.MCP_ORIGIN)).status, 403);
  assert.equal((await mf.dispatchFetch(site.MCP_ORIGIN, { headers: { [header]: viewer } })).status, 403);
  assert.equal((await mf.dispatchFetch(site.MCP_ORIGIN, { headers: { [header]: await issue(site.MCP_AUD, "another@example.org") } })).status, 403);
  const first = await connect();
  const other = await connect();
  const tools = await first.listTools();
  assert.deepEqual(tools.tools.map(tool => tool.name).toSorted(), ["create_gadget", "get_release", "run_gadget"]);
  const uri = z.object({ ui: z.object({ resourceUri: z.string() }) }).parse(tools.tools.find(tool => tool.name === "run_gadget")?._meta).ui.resourceUri;
  const widget = await first.readResource({ uri });
  const { text: markup } = z.object({ text: z.string() }).parse(widget.contents[0]);
  assert.equal(uri, `ui://cloudflare-os/retention-${createHash("sha256").update(markup).digest("hex").slice(0, 16)}.html`);
  assert.deepEqual(widget.contents[0]._meta?.ui, {
    domain: site.MCP_ORIGIN, csp: { frameDomains: [site.FRAME_ORIGIN], connectDomains: [], resourceDomains: [] },
  });
  const frame = (path: string, body: unknown, origin = site.FRAME_ORIGIN) => mf.dispatchFetch(site.FRAME_ORIGIN + path, {
    method: "POST", body: JSON.stringify(body), headers: { Origin: origin, "Content-Type": "application/json" },
  });
  const pending = { status: "not_released" };
  for (const choice of ["approve", "discard"]) {
    const config = await first.callTool({ name: "create_gadget", arguments: { breakdown: choice === "approve" ? "region" : "platform" } });
    const { gadgetId, destination } = z.object({ gadgetId: z.uuid(), destination: z.string() }).parse(config.structuredContent);
    const receipt = await first.callTool({ name: "run_gadget", arguments: { gadgetId } });
    const { runId } = z.object({ runId: z.uuid() }).parse(receipt.structuredContent);
    const collect = async (client: Client) => (await client.callTool({ name: "get_release", arguments: { runId } })).structuredContent;
    assert.deepEqual(await collect(first), pending);
    assert.doesNotMatch(JSON.stringify([config, receipt, widget]), /Asia Pacific|october_pct|confirmation|segments/);
    assert.equal((await review("/open", { runId }, site.REVIEW_ORIGIN, mcp)).status, 403);
    assert.equal((await review("/open", { runId }, site.MCP_ORIGIN)).status, 403);
    for (const path of ["/open", "/link", "/mcp", "/inline"]) assert.equal((await frame(path, { runId })).status, 404);
    assert.equal((await frame("/begin", { runId }, site.MCP_ORIGIN)).status, 403);
    const pair = await frame("/begin", { runId });
    assert.equal(pair.headers.get("Access-Control-Allow-Origin"), null);
    const { proof, code, expires } = z.object({ proof: z.string().length(64), code: z.string().length(10), expires: z.number() }).parse(await pair.json());
    assert.ok(expires <= Date.now() + 180_000);
    assert.equal((await review("/link", { runId, code }, site.REVIEW_ORIGIN, mcp)).status, 403);
    assert.equal((await review("/link", { runId, code }, site.FRAME_ORIGIN)).status, 403);
    assert.equal((await review("/link", { runId: crypto.randomUUID(), code })).status, 403);
    assert.equal((await frame("/redeem", { runId, proof })).status, 202);
    assert.equal((await review("/link", { runId, code })).status, 204);
    assert.equal((await review("/link", { runId, code })).status, 403);
    assert.equal((await frame("/redeem", { runId, proof: "0".repeat(64) })).status, 403);
    const unlocked = await frame("/redeem", { runId, proof });
    const privateView = z.object({ confirmation: z.uuid(), segments: z.array(z.unknown()).min(3) }).parse(await unlocked.json());
    assert.equal((await frame("/redeem", { runId, proof })).status, 403);
    assert.deepEqual(await collect(first), pending);
    const response = await review("/open", { runId });
    assert.equal(response.status, 200);
    const screen = z.object({ confirmation: z.uuid(), preview: z.string(), destination: z.string(), segments: z.array(z.unknown()).min(3) }).parse(await response.json());
    assert.equal(screen.destination, destination);
    assert.deepEqual(JSON.parse(screen.preview), { october_pct: 31, november_pct: 34 });
    const body = { runId, decision: choice, confirmation: screen.confirmation };
    assert.equal((await review("/decide", { ...body, destination: "other" })).status, 400);
    assert.equal((await review("/decide", { ...body, confirmation: crypto.randomUUID() })).status, 403);
    assert.equal((await frame("/decide", body)).status, 403);
    const frameBody = { ...body, confirmation: privateView.confirmation };
    assert.equal((await review("/decide", frameBody)).status, 403);
    const decided = choice === "approve" ? await review("/decide", body) : await frame("/decide", frameBody);
    assert.equal(decided.status, 204);
    assert.equal((await frame("/decide", frameBody)).status, 403);
    assert.equal((await frame("/begin", { runId })).status, 403);
    assert.equal((await review("/decide", body)).status, 403);
    assert.deepEqual(await collect(other), pending);
    const results = await Promise.all([collect(first), collect(first)]);
    assert.equal(results.filter(result => JSON.stringify(result) === screen.preview).length, choice === "approve" ? 1 : 0);
    assert.deepEqual(await collect(first), pending);
  }
});

const hash = createHash("sha256").update(`${site.MCP_ORIGIN}/mcp`).digest("hex").slice(0, 32);
const legacy = `https://${new URL(site.MCP_ORIGIN).hostname.replaceAll(".", "-")}.web-sandbox.oaiusercontent.com`;
const registrations = parseEnv(asset("hosted/.dev.vars.hosted")).MCP_FRAME_ANCESTORS?.split(",")
  .filter(origin => /^https:\/\/mcp-registration-[a-f0-9]{32}\.web-sandbox\.oaiusercontent\.com$/.test(origin)) ?? [];
const layouts = [
  { mode: "preview", sandbox: legacy, cookies: true },
  { mode: "legacy sandbox", sandbox: legacy, cookies: true },
  { mode: "endpoint without third-party cookies", sandbox: `https://mcp-endpoint-${hash}.web-sandbox.oaiusercontent.com`, cookies: false },
  ...registrations.map((sandbox, index) => ({ mode: `registration ${index + 1} without third-party cookies`, sandbox, cookies: false })),
];
for (const { mode, sandbox, cookies } of layouts) test(`hosted browser: ${mode}`, async () => {
  await using stack = new AsyncDisposableStack();
  const { mf, header, mcp, viewer } = await fixture(stack);
  const browser = await chromium.launch();
  stack.defer(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: "block" });
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  const chat = "https://chatgpt.com";
  const requests: string[] = [];
  await context.route("**/*", async route => {
    const request = route.request();
    const { origin, pathname } = new URL(request.url());
    if (origin === chat) return route.fulfill({ contentType: "text/html", body: `<iframe src="${sandbox}/"></iframe>` });
    if (![sandbox, site.MCP_ORIGIN, site.REVIEW_ORIGIN, site.FRAME_ORIGIN].includes(origin)) return route.abort();
    requests.push(request.url());
    if (origin === site.REVIEW_ORIGIN && pathname === "/inline" && !cookies) {
      return route.fulfill({ status: 302, headers: { Location: `${site.ACCESS_ISSUER}/login` } });
    }
    const headers = { ...request.headers() };
    if (origin !== site.FRAME_ORIGIN) headers[header] = origin === site.REVIEW_ORIGIN ? viewer : mcp;
    if (origin === sandbox && headers.origin === sandbox) headers.origin = site.MCP_ORIGIN;
    const response = await mf.dispatchFetch(request.url().replace(sandbox, site.MCP_ORIGIN), {
      method: request.method(), body: request.postData(), redirect: "manual",
      headers,
    });
    const outgoing = Object.fromEntries(response.headers);
    if (origin === sandbox && pathname === "/") outgoing["content-security-policy"] = `frame-ancestors ${chat}; frame-src 'self' ${site.FRAME_ORIGIN}`;
    await route.fulfill({ status: response.status, headers: outgoing, body: await response.text() });
  });
  const start = await mf.dispatchFetch(`${site.REVIEW_ORIGIN}/start`, { redirect: "manual", headers: { [header]: viewer } });
  assert.equal(start.status, 302);
  assert.equal(start.headers.get("Location"), `${site.MCP_ORIGIN}/`);
  await page.goto(mode === "preview" ? site.MCP_ORIGIN : chat);
  const host = mode === "preview" ? page : page.frameLocator("iframe");
  const widget = host.frameLocator("iframe");
  const view = widget.frameLocator("iframe");
  const receiptLink = await host.getByRole("link", { name: /Open this report separately/ }).getAttribute("href");
  assert.ok(receiptLink && receiptLink.startsWith(`${site.REVIEW_ORIGIN}/r/`));
  assert.equal(await widget.locator("iframe").getAttribute("src"), receiptLink.replace(site.REVIEW_ORIGIN, site.FRAME_ORIGIN));
  if (!cookies) {
    await view.locator("#pairCode").waitFor();
    const code = await view.locator("#pairCode").innerText();
    assert.match(code, /^[A-F0-9]{5}-[A-F0-9]{5}$/);
    assert.equal(await view.locator("#dashboard").isVisible(), false);
    const link = await widget.getByRole("link", { name: /Link with Cloudflare Access/ }).getAttribute("href");
    assert.equal(link, receiptLink.replace("/r/", "/link/"));
    const access = await context.newPage();
    access.setDefaultTimeout(8000);
    await access.goto(link);
    await access.locator("#code").fill(code);
    await access.getByText("Link viewer", { exact: true }).click();
    await access.getByText("Viewer linked").waitFor();
    await access.close();
    assert.ok(requests.every(url => !url.includes(code) && !url.includes("?")));
  }
  await view.getByText("North America").waitFor();
  assert.equal(requests.includes(`${site.FRAME_ORIGIN}/begin`), !cookies);
  const appFrame = page.frames().find(frame => frame.url() === "about:srcdoc");
  assert.ok(appFrame);
  assert.equal(await appFrame.evaluate("document.querySelector('iframe').contentDocument === null"), true);
  await host.locator("#collect").click();
  await host.getByText(/not_released/).waitFor();
  assert.doesNotMatch(await host.locator("#trace").innerText(), /North America|october_pct|confirmation|proof/);
  await view.locator("#review").click();
  assert.equal(await view.locator("#preview").textContent(), '{"october_pct":31,"november_pct":34}');
  await view.locator("#approve").click();
  await view.getByText("Overall figures approved").waitFor();
  await host.locator("#collect").click();
  await host.getByText(/november_pct/).waitFor();
  assert.doesNotMatch(await host.locator("#trace").innerText(), /North America|segments|confirmation|proof/);
});
