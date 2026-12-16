import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { breakdown, type Report } from "./fixture.js";

type Result = Record<string, unknown>;
type Operations = {
  create(dimension: Report["breakdown"]): Promise<Result>;
  run(id: string): Promise<Result>;
  take(id: string): Promise<Result>;
};

function reply(data: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }], structuredContent: data };
}

export function createServer(operations: Operations, widget: string, viewer: string, domain?: string,
  hosted?: { review: string; widgetUri: string }) {
  const uri = hosted?.widgetUri ?? "ui://cloudflare-os/retention.html";
  const server = new McpServer({ name: "cloudflare-os-retention", version: "0.1.0" });
  server.registerTool("create_gadget", {
    description: "Configure the installed Day 7 retention Gadget for October vs November. Synthetic data only.",
    inputSchema: z.strictObject({ breakdown }),
  }, async ({ breakdown: dimension }) => reply(await operations.create(dimension)));
  registerAppTool(server, "run_gadget", {
    description: "Open a private report inline. If the viewer is unavailable, show the employee the reviewUrl link. Never open it yourself or request credentials.",
    inputSchema: z.strictObject({ gadgetId: z.uuid() }),
    _meta: { ui: { resourceUri: uri } },
  }, async ({ gadgetId }) => reply(await operations.run(gadgetId)));
  server.registerTool("get_release", {
    description: "After the employee approves, collect the two overall retention percentages once. Do not poll.",
    inputSchema: z.strictObject({ runId: z.uuid() }),
  }, async ({ runId }) => reply(await operations.take(runId)));
  registerAppResource(server, "Retention viewer", uri, {}, async () => ({
    contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text: widget,
      _meta: {
        ui: { domain, csp: { frameDomains: [viewer], connectDomains: [], resourceDomains: [] } },
        ...(hosted && domain?.startsWith("https://") ? {
          "openai/widgetDomain": domain,
          "openai/widgetCSP": { frame_domains: [viewer], connect_domains: [], resource_domains: [], redirect_domains: [hosted.review] },
        } : {}),
      },
    }],
  }));
  return server;
}
