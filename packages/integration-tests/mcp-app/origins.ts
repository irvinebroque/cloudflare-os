import { createHash } from "node:crypto";

function httpsOrigin(value: string) {
  if (!/^https:\/\/[a-z0-9.-]+(:\d+)?$/.test(value) || new URL(value).origin !== value) {
    throw new Error("Use an exact HTTPS origin without a path or trailing slash.");
  }
  return value;
}

export function embedding(options: {
  target?: string; mcpOrigin?: string; viewerOrigin?: string; ancestors?: string[];
}) {
  const { target, mcpOrigin, viewerOrigin } = options;
  const ancestors = (options.ancestors ?? []).map(httpsOrigin);
  if (!target && !mcpOrigin && !viewerOrigin) return { ancestors };
  if (!mcpOrigin || !viewerOrigin || !target || !["chatgpt", "claude", "codex"].includes(target)) {
    throw new Error("Set MCP_TARGET (chatgpt, claude or codex), MCP_ORIGIN and MCP_VIEWER_ORIGIN together.");
  }
  if (httpsOrigin(mcpOrigin) === httpsOrigin(viewerOrigin)) throw new Error("Use separate MCP and viewer origins.");
  const hash = createHash("sha256").update(`${mcpOrigin}/mcp`).digest("hex").slice(0, 32);
  let domain = mcpOrigin;
  if (target === "claude") {
    domain = `${hash}.claudemcpcontent.com`;
    ancestors.push("https://claude.ai", `https://${domain}`);
  } else if (target === "chatgpt") {
    ancestors.push("https://chatgpt.com", `https://mcp-endpoint-${hash}.web-sandbox.oaiusercontent.com`);
  } else if (!ancestors.length) {
    throw new Error("Set MCP_FRAME_ANCESTORS to the exact origins for your Codex registration.");
  }
  if (ancestors.includes(viewerOrigin)) throw new Error("Keep the viewer separate from every frame ancestor.");
  return { mcpOrigin, viewerOrigin, domain, ancestors };
}
