const runId = location.pathname.split("/").at(-1);
const form = document.getElementById("link");
const code = document.getElementById("code");
const error = document.getElementById("error");
const button = form.querySelector("button");
document.getElementById("separate").href = `/r/${runId}`;
form.addEventListener("submit", async event => {
  event.preventDefault();
  button.disabled = true;
  error.textContent = "";
  try {
    const response = await fetch("/link", {
      method: "POST", credentials: "same-origin", redirect: "error", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId, code: code.value.replace("-", "").toLowerCase() }),
    });
    if (response.status !== 204) throw new Error("Link unavailable");
    form.remove();
    document.querySelector("h1").textContent = "Viewer linked";
    document.querySelector("p").textContent = "Return to your chat to review the report. You haven’t shared any figures with the agent.";
  } catch {
    error.textContent = "Couldn’t link this viewer. Check the code for this run. Codes expire after three minutes; try again in the viewer.";
    button.disabled = false;
  } finally {
    code.value = "";
  }
});
