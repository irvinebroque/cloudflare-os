import { randomInt } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { embedding } from "./origins.js";
import { startApp } from "./server.js";
import { startWorkshop } from "./workshop.js";

await using stack = new AsyncDisposableStack();
const profile = embedding({
  target: process.env.MCP_TARGET, mcpOrigin: process.env.MCP_ORIGIN,
  viewerOrigin: process.env.MCP_VIEWER_ORIGIN, ancestors: process.env.MCP_FRAME_ANCESTORS?.split(","),
});
let code = process.env.MCP_VIEWER_CODE;
if (!code) {
  code = String(randomInt(10_000_000, 100_000_000));
  const directory = mkdtempSync(join(tmpdir(), "cfos-viewer-"));
  const file = join(directory, "code");
  writeFileSync(file, code + "\n", { mode: 0o600 });
  stack.defer(() => rmSync(directory, { recursive: true, force: true }));
  process.stdout.write(`Read your local viewer code in a separate terminal: cat '${file}'\n`);
}
const workshop = stack.use(await startWorkshop());
const app = stack.use(await startApp({
  read: workshop.read, code, port: 4310, viewerPort: 4311, profile,
}));
process.stdout.write(profile.mcpOrigin
  ? `Synthetic data only. Local listeners ready for your private HTTPS proxies. MCP: ${profile.mcpOrigin}/mcp\n`
  : `Synthetic data only. Open ${app.host} or connect an MCP client to ${app.host}/mcp\n`);
await new Promise<void>(resolve => {
  process.once("SIGINT", () => resolve());
  process.once("SIGTERM", () => resolve());
});
