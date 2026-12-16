import { createServer, type IncomingMessage, type RequestListener, type ServerResponse } from "node:http";
import { z } from "zod";
import { asset, assets } from "./assets.js";
import { mcpEndpoint } from "./mcp.js";
import { embedding } from "./origins.js";
import { Reports } from "./reports.js";
import type { Report } from "./workshop.js";

const openRequest = z.strictObject({ runId: z.uuid(), code: z.string().min(1).max(128) });
const decisionRequest = z.strictObject({
  runId: z.uuid(), confirmation: z.uuid(), decision: z.enum(["approve", "discard"]),
});

async function listen(stack: AsyncDisposableStack, port: number) {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  stack.defer(async () => {
    server.closeAllConnections();
    await server[Symbol.asyncDispose]();
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a loopback listener");
  const host = `127.0.0.1:${address.port}`;
  return {
    origin: `http://${host}`,
    route(handler: RequestListener) {
      server.on("request", async (request, response) => {
        response.setHeader("Cache-Control", "no-store");
        response.setHeader("Referrer-Policy", "no-referrer");
        response.setHeader("X-Content-Type-Options", "nosniff");
        if (request.headers.host !== host) return response.writeHead(403).end();
        try {
          await handler(request, response);
        } catch {
          if (!response.headersSent) response.writeHead(400);
          response.end();
        }
      });
    },
  };
}

function send(response: ServerResponse, type: string, body: string) {
  response.writeHead(200, { "Content-Type": `${type}; charset=utf-8` }).end(body);
}

async function parseInput(request: IncomingMessage): Promise<unknown> {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 1024) throw new Error("Viewer request exceeds 1 KiB");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export async function startApp({ read, code, port = 0, viewerPort = 0, profile = embedding({}) }: {
  read: (dimension: Report["breakdown"]) => Promise<Report>;
  code: string; port?: number; viewerPort?: number; profile?: ReturnType<typeof embedding>;
}) {
  await using stack = new AsyncDisposableStack();
  const host = await listen(stack, port);
  const viewer = await listen(stack, viewerPort);
  const viewerOrigin = profile.viewerOrigin ?? viewer.origin;
  const frameParents = profile.mcpOrigin ? profile.ancestors.join(" ") : [host.origin, ...profile.ancestors].join(" ");
  const { logo, hostScript, widget } = await assets(viewerOrigin);
  const reports = new Reports(read, z.string().min(8).max(128).parse(code));
  const endpoint = stack.use(mcpEndpoint(reports, widget, viewerOrigin, profile.domain));
  host.route((request, response) => {
    if (request.headers.origin && request.headers.origin !== (profile.mcpOrigin ?? host.origin)) {
      return response.writeHead(403).end();
    }
    if (request.url === "/mcp") return endpoint.handle(request, response);
    if (profile.mcpOrigin) return response.writeHead(404).end();
    response.setHeader("Content-Security-Policy", `default-src 'self'; frame-ancestors 'none'; frame-src 'self' ${viewer.origin}; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'none'`);
    if (request.url === "/") return send(response, "text/html", asset("host.html"));
    if (request.url === "/host.js") return send(response, "text/javascript", hostScript);
    if (request.url === "/host.css") return send(response, "text/css", asset("host.css"));
    if (request.url === "/logo.svg") return send(response, "image/svg+xml", logo);
    response.writeHead(404).end();
  });
  viewer.route(async (request, response) => {
    response.setHeader("Content-Security-Policy", `default-src 'none'; frame-ancestors ${frameParents}; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'`);
    if (request.method === "GET") {
      if (/^\/r\/[a-f0-9-]{36}$/.test(request.url ?? "")) return send(response, "text/html", asset("viewer.html"));
      if (request.url === "/viewer.js") return send(response, "text/javascript", asset("viewer.js"));
      if (request.url === "/viewer.css") return send(response, "text/css", asset("viewer.css"));
      if (request.url === "/logo.svg") return send(response, "image/svg+xml", logo);
      return response.writeHead(404).end();
    }
    if (request.method !== "POST" || request.headers.origin !== viewerOrigin ||
        request.headers["content-type"] !== "application/json") return response.writeHead(403).end();
    const input = await parseInput(request);
    if (request.url === "/open") {
      const { runId, code: submitted } = openRequest.parse(input);
      const snapshot = await reports.open(runId, submitted);
      if (snapshot) return send(response, "application/json", JSON.stringify(snapshot));
    } else if (request.url === "/decide") {
      const { runId, confirmation, decision } = decisionRequest.parse(input);
      if (await reports.decide(runId, confirmation, decision)) return response.writeHead(204).end();
    }
    response.writeHead(403).end();
  });
  const lifetime = stack.move();
  return { host: host.origin, viewer: viewer.origin, [Symbol.asyncDispose]: () => lifetime.disposeAsync() };
}
