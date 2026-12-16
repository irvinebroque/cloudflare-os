import { App } from "@modelcontextprotocol/ext-apps";

const app = new App({ name: "Cloudflare OS", version: "0.1.0" }, {});
function addLink(label, url) {
  if (!app.getHostCapabilities()?.openLinks) {
    const link = document.createElement("a");
    link.textContent = label;
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    document.body.append(link);
    return;
  }
  const button = document.createElement("button");
  button.textContent = label;
  button.addEventListener("click", async () => {
    const result = await app.openLink({ url }).catch(() => ({ isError: true }));
    if (result.isError) button.textContent = "Open this address in your browser: " + url;
  });
  document.body.append(button);
}

app.ontoolresult = ({ structuredContent }) => {
  const id = structuredContent?.runId;
  if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id)) return;
  const url = `${REVIEW_ORIGIN}/r/${id}`;
  const capabilities = app.getHostCapabilities();
  const allowed = capabilities?.sandbox?.csp?.frameDomains;
  document.body.replaceChildren();
  if (structuredContent.reviewUrl === url) addLink("Open report separately ↗", url);
  if (allowed && !allowed.includes(VIEWER_ORIGIN)) {
    document.body.append("This client blocks the private viewer. Refresh the connector and start a new run.");
    return;
  }
  if (REVIEW_ORIGIN !== VIEWER_ORIGIN) {
    const origins = new Set([window.origin, ...Array.from(location.ancestorOrigins ?? [])]);
    const unknown = [...origins].filter(origin => origin !== "null" && !FRAME_ANCESTORS.includes(origin));
    if (unknown.length) {
      document.body.append(`The viewer doesn't allow these frame origins: ${unknown.join(", ")}. Use the separate report or ask the owner to verify this registration.`);
      return;
    }
    addLink("Link with Cloudflare Access ↗", `${REVIEW_ORIGIN}/link/${id}`);
  }
  const frame = document.createElement("iframe");
  frame.title = "Cloudflare OS private report";
  frame.sandbox = "allow-scripts allow-same-origin";
  frame.referrerPolicy = "no-referrer";
  frame.src = `${VIEWER_ORIGIN}/r/${id}`;
  document.body.append(frame);
};
app.connect().catch(() => {
  document.body.textContent = "This client could not open the private viewer. No report data was sent.";
});
