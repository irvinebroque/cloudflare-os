const element = id => document.getElementById(id);
const runId = location.pathname.split("/").at(-1);
const hosted = document.body.hasAttribute("data-access");
const reviewOrigin = document.body.dataset.review;
let snapshot;
let expiry;

function show(id) {
  for (const section of document.querySelectorAll("section")) section.hidden = section.id !== id;
}

function finish(title, detail) {
  clearTimeout(expiry);
  snapshot = undefined;
  element("dashboard").remove();
  element("reviewer").remove();
  element("result").textContent = title;
  element("description").textContent = detail;
  show("finished");
}

async function post(path, data) {
  const response = await fetch(path, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ runId, ...data }), credentials: hosted ? "same-origin" : "omit", redirect: "error",
  });
  if (!response.ok) throw new Error("Report unavailable");
  return response;
}

function render(chart) {
  element("chart").setAttribute("aria-pressed", String(chart));
  element("table").setAttribute("aria-pressed", String(!chart));
  const rows = element("rows");
  rows.replaceChildren();
  const maximum = Math.max(1, ...snapshot.segments.flatMap(row => [row.october_pct, row.november_pct]));
  for (const segment of snapshot.segments) {
    const row = document.createElement("div");
    row.className = chart ? "chart" : "table";
    const label = document.createElement("span");
    label.textContent = segment.label;
    row.append(label);
    for (const month of ["october", "november"]) {
      const value = segment[`${month}_pct`];
      const cell = document.createElement("div");
      if (chart) {
        const bar = document.createElement("meter");
        bar.max = maximum;
        bar.value = value;
        bar.setAttribute("aria-label", `${segment.label} ${month}`);
        cell.append(bar);
      }
      cell.append(`${chart ? "" : month === "october" ? "Oct " : "Nov "}${value}%`);
      row.append(cell);
    }
    rows.append(row);
  }
}

async function inlineReport() {
  element("state").textContent = "Checking your Cloudflare Access sign-in…";
  element("retry").hidden = true;
  try {
    const response = await fetch(`${reviewOrigin}/inline`, {
      method: "POST", body: JSON.stringify({ runId }), credentials: "include", redirect: "error", signal: AbortSignal.timeout(5000),
    }).catch(() => null);
    if (response?.ok && response.headers.get("content-type")?.includes("application/json")) return await response.json();
    const { code, proof, expires } = await (await post("/begin", {})).json();
    element("pairCode").textContent = `${code.slice(0, 5)}-${code.slice(5)}`.toUpperCase();
    element("reviewHost").textContent = new URL(reviewOrigin).hostname;
    element("state").textContent = "Select “Link with Cloudflare Access” above and enter this code within three minutes.";
    element("pairing").hidden = false;
    while (Date.now() < expires) {
      await new Promise(resolve => setTimeout(resolve, 2000));
      if (document.hidden) continue;
      const result = await post("/redeem", { proof });
      if (result.status === 200) return await result.json();
    }
  } catch {
    element("state").textContent = "Couldn’t link this viewer. Try again or open the report separately. Runs expire after ten minutes.";
    return;
  } finally {
    element("pairing").hidden = true;
    element("pairCode").textContent = "";
    element("retry").hidden = false;
  }
  element("state").textContent = "The viewer code expired. Try again for a new code.";
}

async function openReport(data) {
  try {
    snapshot = reviewOrigin ? await inlineReport() : await (await post("/open", data)).json();
    if (!snapshot) return;
    const { october_pct, november_pct } = JSON.parse(snapshot.preview);
    const change = Math.round(10 * (november_pct - october_pct)) / 10;
    element("change").textContent = `${change > 0 ? "+" : ""}${change} pp`;
    element("october").textContent = `${october_pct}%`;
    element("november").textContent = `${november_pct}%`;
    element("dimension").textContent = `By ${snapshot.breakdown}`;
    element("destination").textContent = snapshot.destination;
    element("preview").textContent = snapshot.preview;
    render(true);
    show("dashboard");
    expiry = setTimeout(() => finish("Report expired", "Run the Gadget again to review a new report."), snapshot.expires - Date.now());
  } catch {
    if (hosted || reviewOrigin) return finish("Report unavailable", "Sign in to Cloudflare Access or request a new report. Runs expire after ten minutes.");
    element("error").textContent = "Couldn’t open this report. Check your code or start a new run.";
    element("open").disabled = false;
  }
}

if (reviewOrigin) {
  element("retry").addEventListener("click", () => openReport({}));
  void openReport({});
} else if (hosted) {
  element("locked").textContent = "Loading your private report…";
  void openReport({});
} else {
  element("code").addEventListener("keydown", event => {
    if (event.key === "Enter") element("open").click();
  });
  element("open").addEventListener("click", () => {
    if (!element("code").reportValidity()) return;
    element("open").disabled = true;
    element("error").textContent = "";
    const code = element("code").value;
    element("code").value = "";
    void openReport({ code });
  });
}

async function decide(decision) {
  element("approve").disabled = element("back").disabled = element("discard").disabled = element("review").disabled = true;
  try {
    await post("/decide", { confirmation: snapshot.confirmation, decision });
    if (!snapshot) return;
    if (decision === "approve") {
      finish("Overall figures approved", "Ask the agent to call get_release, or check for approved output in the preview. It can collect the figures once.");
    } else {
      finish("Report discarded", "You kept the report private. The agent can’t retrieve its contents.");
    }
  } catch {
    if (snapshot) finish("Couldn’t verify your decision", "Check the result in your chat before running another report.");
  }
}

element("review").addEventListener("click", () => show("reviewer"));
element("back").addEventListener("click", () => show("dashboard"));
element("chart").addEventListener("click", () => render(true));
element("table").addEventListener("click", () => render(false));
element("discard").addEventListener("click", () => decide("discard"));
element("approve").addEventListener("click", () => decide("approve"));
