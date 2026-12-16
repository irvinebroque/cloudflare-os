import { readFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";

export const asset = (name: string) => readFileSync(join(import.meta.dirname, name), "utf8");

async function bundle(name: string, define?: Record<string, string>) {
  const result = await build({
    entryPoints: [join(import.meta.dirname, name)], bundle: true, write: false, minify: true,
    format: "iife", platform: "browser", define,
  });
  return result.outputFiles[0].text;
}

export async function assets(viewerOrigin: string, reviewOrigin = viewerOrigin, ancestors: string[] = []) {
  const [hostScript, widgetScript] = await Promise.all([
    bundle("host.js"), bundle("widget.js", {
      VIEWER_ORIGIN: JSON.stringify(viewerOrigin), REVIEW_ORIGIN: JSON.stringify(reviewOrigin),
      FRAME_ANCESTORS: JSON.stringify(ancestors),
    }),
  ]);
  const widget = `<!doctype html><html lang="en"><meta charset="utf-8"><style>body{margin:0;font:13px/1.5 system-ui,sans-serif;overflow-wrap:anywhere}iframe{display:block;border:0;width:100%;height:520px}button,a{display:inline-block;font:inherit;color:inherit;border:1px solid #8886;border-radius:8px;padding:6px 10px;background:none;text-decoration:none;cursor:pointer;margin:4px}button:hover,a:hover{background:#8882}</style><body><script>${widgetScript.replaceAll("</script", "<\\/script")}</script></body></html>`;
  return { hostScript, widget, logo: asset("../../../logo.svg") };
}
