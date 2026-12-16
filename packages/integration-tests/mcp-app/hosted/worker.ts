import { createHash } from "node:crypto";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { z } from "zod";
import { createServer } from "../tools.js";
import assets from "./.wrangler/assets.json";
import type site from "./.wrangler/site.json";
import type { Vault } from "./vault.js";
export { QueryBinding, Vault } from "./vault.js";

declare global {
  namespace Cloudflare {
    interface GlobalProps {
      mainModule: typeof import("./worker.js");
      durableNamespaces: "Vault";
    }
  }
}

type Site = typeof site;
type Store = DurableObjectStub<Vault>;
const keys = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
const open = z.strictObject({ runId: z.uuid() });
const link = open.extend({ code: z.string().regex(/^[0-9a-f]{10}$/) });
const redeem = open.extend({ proof: z.string().regex(/^[0-9a-f]{64}$/) });
const decision = open.extend({ confirmation: z.uuid(), decision: z.enum(["approve", "discard"]) });
const empty = (status: number) => new Response(null, { status });
const text = (body: string, type: string) => new Response(body, { headers: { "Content-Type": `${type}; charset=utf-8` } });

async function authenticate(request: Request, env: Site, audience: string) {
  const assertion = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!assertion || !audience || env.MCP_AUD === env.REVIEW_AUD) return;
  const issuer = env.ACCESS_ISSUER;
  let jwks = keys.get(issuer);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer));
    keys.set(issuer, jwks);
  }
  const { payload } = await jwtVerify(assertion, jwks, {
    issuer, audience, algorithms: ["RS256"], requiredClaims: ["exp", "sub", "email"],
  });
  if (typeof payload.email !== "string" || payload.email.toLowerCase() !== env.OWNER_EMAIL.toLowerCase()) return;
  return payload.email.toLowerCase();
}

async function json(request: Request, type = "application/json") {
  if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== type) return;
  const reader = request.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  let body = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return JSON.parse(body + decoder.decode());
    size += value.length;
    if (size > 65_536) {
      await reader.cancel();
      return;
    }
    body += decoder.decode(value, { stream: true });
  }
}

async function mcp(request: Request, env: Site, store: Store) {
  const origin = request.headers.get("Origin");
  if (origin && origin !== env.MCP_ORIGIN) return empty(403);
  if (request.method !== "POST" && request.method !== "DELETE") return empty(405);
  const input = request.method === "POST" ? await json(request) : undefined;
  if (request.method === "POST" && (!input || typeof input.method !== "string")) return empty(400);
  const initializing = input?.method === "initialize";
  const header = request.headers.get("Mcp-Session-Id");
  if (initializing && header !== null) return empty(400);
  const id = initializing ? crypto.randomUUID() : header;
  if (!id || !z.uuid().safeParse(id).success) return empty(404);
  const session = createHash("sha256").update(id).digest("hex");
  const active = initializing ? { claude: /claude/i.test(String(input.params?.clientInfo?.name)) } : await store.session(session);
  if (!active) return empty(404);
  if (request.method === "DELETE") {
    await store.close(session);
    return empty(204);
  }
  const server = createServer({
    async create(dimension) {
      const result = await store.create(session, dimension);
      if (!result) throw new Error("Start a new MCP session or retry after existing runs expire.");
      return { ...result };
    },
    async run(gadgetId) {
      const receipt = await store.run(session, gadgetId);
      if (!receipt) throw new Error("Call create_gadget in this session first.");
      return { ...receipt, reviewUrl: `${env.REVIEW_ORIGIN}/r/${receipt.runId}` };
    },
    async take(runId) { return { ...await store.take(session, runId) }; },
  }, assets.widget, env.FRAME_ORIGIN, active.claude ? assets.claudeDomain : env.MCP_ORIGIN, {
    review: env.REVIEW_ORIGIN, widgetUri: assets.widgetUri,
  });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try {
    const response = await transport.handleRequest(request, { parsedBody: input });
    if (initializing && response.ok) {
      if (!await store.start(session, active.claude)) return empty(429);
      response.headers.set("Mcp-Session-Id", id);
    }
    return response;
  } finally {
    await server.close();
  }
}

async function frameRoute(request: Request, env: Site, ctx: ExecutionContext, path: string) {
  if (request.method === "GET") {
    if (/^\/r\/[0-9a-f-]{36}$/.test(path)) return text(assets.frame, "text/html");
    if (path === "/viewer.css") return text(assets.viewerCss, "text/css");
    if (path === "/viewer.js") return text(assets.viewerScript, "text/javascript");
    if (path === "/logo.svg") return text(assets.logo, "image/svg+xml");
    return empty(404);
  }
  if (request.method !== "POST" || request.headers.get("Origin") !== env.FRAME_ORIGIN) return empty(403);
  const store = ctx.exports.Vault.getByName(env.OWNER_EMAIL.toLowerCase());
  if (path === "/begin") {
    const { runId } = open.parse(await json(request));
    const pairing = await store.begin(runId);
    return pairing ? Response.json(pairing) : empty(403);
  }
  if (path === "/redeem") {
    const { runId, proof } = redeem.parse(await json(request));
    const result = await store.redeem(runId, proof);
    if (!result) return empty(403);
    return "pending" in result ? empty(202) : Response.json(result);
  }
  if (path === "/decide") {
    const { runId, confirmation, decision: choice } = decision.parse(await json(request));
    return empty(await store.decide(runId, confirmation, choice, true) ? 204 : 403);
  }
  return empty(404);
}

async function route(request: Request, env: Site, ctx: ExecutionContext, url: URL, review: boolean) {
  if (url.origin === env.FRAME_ORIGIN) return frameRoute(request, env, ctx, url.pathname);
  const user = await authenticate(request, env, review ? env.REVIEW_AUD : env.MCP_AUD).catch(() => undefined);
  if (!user) return empty(403);
  const store = ctx.exports.Vault.getByName(user);
  const path = url.pathname;
  if (request.method === "GET" && path === "/logo.svg") return text(assets.logo, "image/svg+xml");
  if (!review) {
    if (path === "/mcp") return mcp(request, env, store);
    if (request.method !== "GET") return empty(405);
    if (path === "/") return text(assets.host, "text/html");
    if (path === "/host.css") return text(assets.hostCss, "text/css");
    if (path === "/host.js") return text(assets.hostScript, "text/javascript");
    return empty(404);
  }
  if (request.method === "GET") {
    if (path === "/start") return Response.redirect(`${env.MCP_ORIGIN}/`, 302);
    if (/^\/link\/[0-9a-f-]{36}$/.test(path)) return text(assets.link, "text/html");
    if (path === "/link.js") return text(assets.linkScript, "text/javascript");
    if (/^\/r\/[0-9a-f-]{36}$/.test(path)) return text(assets.viewer, "text/html");
    if (path === "/viewer.css") return text(assets.viewerCss, "text/css");
    if (path === "/viewer.js") return text(assets.viewerScript, "text/javascript");
    return empty(404);
  }
  if (request.method !== "POST") return empty(403);
  const origin = request.headers.get("Origin");
  if (path === "/inline" && origin === env.FRAME_ORIGIN) {
    const { runId } = open.parse(await json(request, "text/plain"));
    const result = await store.open(runId, true);
    return result ? Response.json(result, { headers: {
      "Access-Control-Allow-Origin": env.FRAME_ORIGIN, "Access-Control-Allow-Credentials": "true", "Vary": "Origin",
    } }) : empty(403);
  }
  if (origin !== env.REVIEW_ORIGIN) return empty(403);
  if (path === "/link") {
    const { runId, code } = link.parse(await json(request));
    return empty(await store.link(runId, code) ? 204 : 403);
  }
  if (path === "/open") {
    const { runId } = open.parse(await json(request));
    const result = await store.open(runId);
    return result ? Response.json(result) : empty(403);
  }
  if (path === "/decide") {
    const { runId, confirmation, decision: choice } = decision.parse(await json(request));
    return empty(await store.decide(runId, confirmation, choice) ? 204 : 403);
  }
  return empty(404);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const review = url.origin === env.REVIEW_ORIGIN;
    const frame = url.origin === env.FRAME_ORIGIN;
    if (!review && !frame && url.origin !== env.MCP_ORIGIN) return empty(404);
    const result = await route(request, env, ctx, url, review).catch(error =>
      empty(error instanceof z.ZodError || error instanceof SyntaxError ? 400 : 500));
    const response = new Response(result.body, result);
    response.headers.set("Cache-Control", "private, no-store");
    response.headers.set("Referrer-Policy", "no-referrer");
    response.headers.set("X-Content-Type-Options", "nosniff");
    response.headers.set("Content-Security-Policy", review || frame
      ? `default-src 'none'; frame-ancestors ${frame ? assets.ancestors : "'none'"}; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self' ${frame ? env.REVIEW_ORIGIN : ""}; base-uri 'none'; form-action 'none'`
      : `default-src 'self'; frame-ancestors 'none'; frame-src 'self' ${env.FRAME_ORIGIN}; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'none'`);
    return response;
  },
} satisfies ExportedHandler<Site>;
