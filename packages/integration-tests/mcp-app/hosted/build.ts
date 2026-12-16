import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { build, type BuildOptions } from "esbuild";
import { z } from "zod";
import { asset, assets } from "../assets.js";
import { embedding } from "../origins.js";

const directory = import.meta.dirname;
const output = join(directory, ".wrangler");
const audience = z.string().regex(/^[0-9a-f]{64}$/);
const { MCP_FRAME_ANCESTORS, ...site } = z.strictObject({
  ACCESS_ISSUER: z.string().regex(/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/),
  MCP_AUD: audience, REVIEW_AUD: audience, OWNER_EMAIL: z.email(),
  MCP_ORIGIN: z.string(), REVIEW_ORIGIN: z.string(), FRAME_ORIGIN: z.string(),
  MCP_FRAME_ANCESTORS: z.string().optional(),
}).parse(parseEnv(asset("hosted/.dev.vars.hosted")));
if (site.MCP_AUD === site.REVIEW_AUD) throw new Error("Use two separate Access applications.");
const origins = { mcpOrigin: site.MCP_ORIGIN, viewerOrigin: site.REVIEW_ORIGIN };
const chatgpt = embedding({ target: "chatgpt", ...origins, ancestors: MCP_FRAME_ANCESTORS?.split(",") });
const claude = embedding({ target: "claude", ...origins });
const legacy = new URL(site.MCP_ORIGIN).hostname.replaceAll(".", "-");
const ancestors = embedding({ ancestors: [site.MCP_ORIGIN, ...chatgpt.ancestors, ...claude.ancestors,
  `https://${legacy}.web-sandbox.oaiusercontent.com`] }).ancestors;
embedding({ target: "codex", mcpOrigin: site.MCP_ORIGIN, viewerOrigin: site.FRAME_ORIGIN,
  ancestors: [...ancestors, site.REVIEW_ORIGIN] });
const bundle: BuildOptions = {
  absWorkingDir: directory, platform: "neutral", mainFields: ["module", "main"],
  conditions: ["workerd", "worker", "browser"], external: ["cloudflare:*", "node:*"],
  target: "es2022", bundle: true, format: "esm", minify: true, charset: "ascii",
};
const google = join(directory, "../../../gatekeeper-google/.wrangler/validate/src/google.ts");
const gatekeeper = await build({
  ...bundle, entryPoints: ["gatekeeper.js"], write: false, loader: { ".svg": "empty", ".txt": "empty" },
  plugins: [{ name: "fixture-session", setup(builder) {
    builder.onResolve({ filter: /^demo:google$/ }, () => ({ path: google }));
    builder.onLoad({ filter: /\/google\.ts$/ }, ({ path }) => path !== google ? undefined : {
      contents: `${readFileSync(google, "utf8")}\nexport { BigQuerySessionImpl };`, loader: "ts",
    });
  } }],
});
mkdirSync(output, { recursive: true });
const ui = await assets(site.FRAME_ORIGIN, site.REVIEW_ORIGIN, ancestors);
writeFileSync(join(output, "site.json"), JSON.stringify(site));
writeFileSync(join(output, "assets.json"), JSON.stringify({
  ...ui, widgetUri: `ui://cloudflare-os/retention-${createHash("sha256").update(ui.widget).digest("hex").slice(0, 16)}.html`,
  host: asset("host.html").replace("Local ·", "Cloudflare Access ·").replace("Connecting to Workshop", "Connecting to MCP"),
  hostCss: asset("host.css") + "\niframe { height: 570px; }", viewer: asset("viewer.html").replace("<body>", "<body data-access>")
    .replace(/<section id="locked">[\s\S]*?<\/section>/, '<section id="locked">Loading your private report…</section>'),
  frame: asset("viewer.html").replace("<body>", `<body data-review="${site.REVIEW_ORIGIN}">`)
    .replace(/<section id="locked">[\s\S]*?<\/section>/, asset("hosted/frame.html")),
  link: asset("hosted/link.html"), linkScript: asset("hosted/link.js"),
  viewerCss: asset("viewer.css"), viewerScript: asset("viewer.js"), gadget: asset("retention.js"),
  gatekeeper: gatekeeper.outputFiles[0].text, claudeDomain: claude.domain,
  ancestors: ancestors.join(" "),
}));
await build({ ...bundle, entryPoints: ["worker.ts"], outfile: join(output, "worker.mjs") });
