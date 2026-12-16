import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";

const element = id => document.getElementById(id);
const clientInfo = { name: "Cloudflare OS preview", version: "0.1.0" };
const client = new Client(clientInfo, {
  capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } },
});
const transport = new StreamableHTTPClientTransport(new URL("/mcp", location.href));
let bridge;
let runId;
let widget;

async function call(name, args) {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError || !result.structuredContent) throw new Error("Tool unavailable");
  const entry = document.createElement("article");
  entry.id = name;
  const title = document.createElement("strong");
  title.textContent = name;
  const data = document.createElement("pre");
  data.textContent = JSON.stringify(result.structuredContent, null, 2);
  entry.append(title, data);
  if (name === "run_gadget" && result.structuredContent.reviewUrl) {
    const link = document.createElement("a");
    link.href = result.structuredContent.reviewUrl;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = "Open this report separately ↗";
    entry.append(link);
  }
  if (element(name)) element(name).replaceWith(entry);
  else element("trace").append(entry);
  return result;
}

async function run() {
  element("run").disabled = element("collect").disabled = true;
  element("status").textContent = "Opening your Gadget…";
  element("notice").textContent = "Review the report first. The chat won’t know when you approve.";
  await bridge?.close();
  element("trace").replaceChildren();
  const config = await call("create_gadget", { breakdown: element("breakdown").value });
  const args = { gadgetId: config.structuredContent.gadgetId };
  const result = await call("run_gadget", args);
  runId = result.structuredContent.runId;
  const frame = document.createElement("iframe");
  frame.title = "MCP App";
  frame.srcdoc = widget;
  element("mount").replaceChildren(frame);
  bridge = new AppBridge(null, clientInfo, {}, { hostContext: { theme: "light", displayMode: "inline" } });
  bridge.oninitialized = async () => {
    await bridge.sendToolInput({ arguments: args });
    await bridge.sendToolResult(result);
    element("status").textContent = "Your report opens privately inside this chat.";
    element("run").disabled = element("collect").disabled = false;
  };
  await bridge.connect(new PostMessageTransport(frame.contentWindow, frame.contentWindow));
}

function failed() {
  element("status").textContent = "The session is unavailable. Refresh this page to start again.";
}

async function start() {
  await client.connect(transport);
  const { tools } = await client.listTools();
  const uri = tools.find(tool => tool.name === "run_gadget")._meta.ui.resourceUri;
  const resource = await client.readResource({ uri });
  widget = resource.contents[0].text;
  await run();
}

element("run").addEventListener("click", () => run().catch(failed));
element("collect").addEventListener("click", async () => {
  element("collect").disabled = element("run").disabled = true;
  try {
    const result = await call("get_release", { runId });
    const pending = result.structuredContent.status === "not_released";
    element("notice").textContent = pending ? "No approved output available. Your report stays private."
      : "The agent received the two overall figures. The breakdown stays private.";
    element("collect").disabled = !pending;
    element("run").disabled = false;
  } catch {
    failed();
  }
});
window.addEventListener("pagehide", () => { void transport.terminateSession(); });
start().catch(failed);
