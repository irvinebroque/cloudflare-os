import { exports as workerExports } from "@cloudflare/config";
import { bindings, defineGadgetsWorker, OBSERVABILITY } from "@gadgets/scripts/worker-config";
import site from "./.wrangler/site.json" with { type: "json" };

export default defineGadgetsWorker({
  name: "cfos-mcp-demo",
  entrypoint: ".wrangler/worker.mjs",
  compatibilityFlags: ["nodejs_compat"],
  workersDev: false,
  previewUrls: false,
  domains: [site.MCP_ORIGIN, site.REVIEW_ORIGIN, site.FRAME_ORIGIN].map(origin => new URL(origin).hostname),
  env: {
    ...Object.fromEntries(Object.entries(site).map(([key, value]) => [key, bindings.text(value)])),
    LOADER: bindings.workerLoader(),
  },
  exports: { Vault: workerExports.durableObject({ storage: "sqlite" }) },
  observability: OBSERVABILITY,
});

export const migrations = [{ tag: "v1", new_sqlite_classes: ["Vault"] }];
