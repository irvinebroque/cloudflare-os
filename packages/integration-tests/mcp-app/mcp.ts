import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import type { McpServer } from "@modelcontextprotocol/server";
import type { Report } from "./fixture.js";
import type { Reports } from "./reports.js";
import { createServer } from "./tools.js";

const ageLimit = 30 * 60 * 1000;

export function mcpEndpoint(reports: Reports, widget: string, viewer: string, domain?: string) {
  type Session = { server: McpServer; transport: NodeStreamableHTTPServerTransport; expires: number; owner: string };
  const sessions = new Map<string, Session>();

  function forget(id: string) {
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    reports.prune(session.owner);
  }

  const cleanup = setInterval(() => {
    reports.prune();
    for (const [id, session] of sessions) {
      if (session.expires <= Date.now()) {
        forget(id);
        void session.server.close();
      }
    }
  }, 30_000).unref();

  return {
    async handle(request: IncomingMessage, response: ServerResponse) {
      const id = request.headers["mcp-session-id"];
      if (id !== undefined) {
        const session = typeof id === "string" && sessions.get(id);
        if (!session || session.expires <= Date.now()) return response.writeHead(404).end();
        return session.transport.handleRequest(request, response);
      }
      if (request.method !== "POST") return response.writeHead(405).end();
      if (sessions.size >= 32) return response.writeHead(429).end();
      const owner = randomUUID();
      const gadgets = new Map<string, Report["breakdown"]>();
      const server = createServer({
        async create(dimension) {
          if (gadgets.size >= 32) throw new Error("Run an existing Gadget before creating another.");
          const gadgetId = randomUUID();
          gadgets.set(gadgetId, dimension);
          return { gadgetId, breakdown: dimension, destination: `Local MCP session ${owner.slice(0, 8)}` };
        },
        async run(gadgetId) {
          const dimension = gadgets.get(gadgetId);
          if (!dimension) throw new Error("Unknown configuration. Call create_gadget first.");
          gadgets.delete(gadgetId);
          return reports.create(owner, dimension);
        },
        async take(runId) { return reports.take(owner, runId); },
      }, widget, viewer, domain);
      const transport = new NodeStreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(), enableJsonResponse: true,
        onsessioninitialized(sessionId) {
          sessions.set(sessionId, { server, transport, owner, expires: Date.now() + ageLimit });
        },
        onsessionclosed: forget,
      });
      await server.connect(transport);
      try {
        await transport.handleRequest(request, response);
      } finally {
        if (!transport.sessionId) await server.close();
      }
    },
    async [Symbol.asyncDispose]() {
      clearInterval(cleanup);
      await Promise.all([...sessions.values()].map(session => session.server.close()));
      sessions.clear();
    },
  };
}
