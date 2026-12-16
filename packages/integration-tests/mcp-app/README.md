# Review a Cloudflare OS Gadget inside an MCP App

Compare October and November Day 7 retention. You see the breakdown by region or platform.
The agent gets a receipt. You can keep the report private or release the two overall percentages.

**Use synthetic data only.** Both versions run the retention Gadget and simulate BigQuery. The
local harness runs the Workshop and Google Gatekeeper with fake Google OAuth. The hosted Worker
uses Cloudflare Access, a sandboxed Gadget, the Google Gatekeeper's BigQuery session and a
single-user policy instead of the full Workshop. The preview calls the MCP server without a model.

## Try the hosted demo

1. Open `https://<review-host>/start`. Sign in to Access with the email you allowed on both apps.
   The preview opens a separate viewer frame that checks your Access sign-in.
2. Select **Check for approved output**. Expect `not_released`. You should see the regional
   chart, but **What the agent sees** should show only configuration, a receipt and the status.
3. Select **Review what to share**. Match the destination to the `create_gadget` session label.
   Review the JSON, then choose **Approve and release**. Check again within ten minutes.
   Expect `{"october_pct":31,"november_pct":34}` exactly once. Try **Keep private** on a new run.
4. Test OAuth separately with an MCP client. The preview uses browser sign-in, not an OAuth grant.
   For Codex, replace the hostname, run the command and complete the browser prompt. If Codex
   doesn't prompt, run `codex mcp login cloudflare-os-demo --oauth-client-registration dcr`.

```sh
codex mcp add cloudflare-os-demo --url https://mcp.example.com/mcp --oauth-client-registration dcr
```

In a new chat, ask: “Call `create_gadget` for region, then `run_gadget`. Show me the private
viewer or its `reviewUrl`. Don't open the link yourself. Wait for me.” Review the report for
**that run**, then ask for `get_release` with the same run ID. Use the same connection throughout.
The preview cannot approve a different session's run by starting a new one.

If your browser blocks third-party cookies, the private viewer shows a three-minute code.
Select **Link with Cloudflare Access** above the viewer. Verify the review hostname, sign in
and enter only the code from your viewer. Return to chat. The report opens inline automatically.
Never use a code from a message or paste a code, credentials or private results into chat.
If your host blocks nested frames, select **Open report separately**. Both links contain only
the run ID. Access checks your identity outside the iframe.

### Deploy your own copy

Use three unused hostnames on the same site. Protect the entire MCP and review hostnames with
separate self-hosted Access applications **before** deploying. Give both a single Allow policy for the same test email,
enable HttpOnly and use distinct audiences. Do not link the apps or add a bypass policy.

- MCP: enable [Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/)
  and dynamic client registration. Allow localhost and loopback callbacks for Codex and only
  the redirect URLs your other clients need. Use a 15-minute token and an eight-hour grant.
- Review: use browser sign-in only. Set SameSite to None for the inline sign-in check.
- Frame: serve the empty viewer without a sign-in redirect. The frame requests data from the
  Access-protected reviewer or redeems a one-time proof after you link the viewer. The Worker
  checks the Origin on POST and requires a per-snapshot confirmation for decisions.

Create `packages/integration-tests/mcp-app/hosted/.dev.vars.hosted` with these settings. The
build uses them as plain Worker configuration. Do not put secrets here.

```dotenv
MCP_ORIGIN=https://mcp.example.com
REVIEW_ORIGIN=https://review.example.com
FRAME_ORIGIN=https://frame.example.com
ACCESS_ISSUER=https://your-team.cloudflareaccess.com
MCP_AUD=<MCP application AUD tag>
REVIEW_AUD=<review application AUD tag>
OWNER_EMAIL=your-address@example.com
```

The viewer allows the preview origin and the ChatGPT and Claude origins from `origins.ts`.
For a host like Codex Desktop, verify every ancestor of your registration. Add exact HTTPS
origins as `MCP_FRAME_ANCESTORS` (comma-separated, no spaces). A `mcp-registration-…` sandbox
has a different origin from the `mcp-endpoint-…` sandbox. Don't add wildcards. Rebuild and deploy,
then refresh the existing connector and start a new run. The build changes the widget URI when
the widget's allowlist changes. Recreating the connector may give it a new registration origin.

From the repository root, install dependencies and Chromium as in the local instructions.
Confirm the target account in `cf` and check that the Worker name `cfos-mcp-demo` is free or
belongs to this demo. Link the workspace's Wrangler once for the nested CLI project.

```sh
pnpm --filter @gadgets/integration-tests mcp-app:hosted:test
cd packages/integration-tests/mcp-app/hosted
mkdir -p node_modules
test -e node_modules/wrangler || ln -s ../../../node_modules/wrangler node_modules/wrangler
cf deploy --dry-run
cf deploy
```

Check that a browser visiting `/start` must sign in, and that an unauthenticated POST to `/mcp`
returns `401` with `WWW-Authenticate` pointing to OAuth metadata. The hosted suite uses local
workerd, signed test assertions and Chromium. It doesn't complete a live login or test a vendor's UI.

## Try it locally

From the repository root, use the repo's Node and pnpm versions:

```sh
pnpm install --frozen-lockfile
pnpm --filter @gadgets/integration-tests mcp-app
```

1. Open `http://127.0.0.1:4310`. The preview starts a run by region. **What the agent sees** shows
   the actual MCP tool results. Try **Check for approved output** now: you get `not_released`.
2. Run the `cat` command from startup in your own terminal. Enter the code in **Private viewer**,
   never in chat. Select **View report**. Switch between the chart and table.
3. Select **Review what to share**. Compare the destination with the session label in `create_gadget`.
   Check the exact JSON. Choose **Approve and release**, then **Check for approved output**.
   The client receives `{"october_pct":31,"november_pct":34}` once, without the segments.
4. Choose **platform**, press the arrow to run again, then try **Keep private**. The client sees
   `not_released` whether you discarded the report, never opened it, or let it expire.

Stop the process with Ctrl+C. The demo keeps reports in memory and removes the temporary code file
on graceful exit. You can supply your own local test code via `MCP_VIEWER_CODE` (8–128 characters).

## Local data flow

```text
MCP client → create_gadget({breakdown}) → one-use configuration + destination label
           → run_gadget({gadgetId})     → {runId, status: "private"} + MCP App resource link
               MCP App widget → separate-origin iframe /r/{runId}
                                 viewer → /open → Workshop → Gadget → Gatekeeper → fake BigQuery
                                 viewer ← chart data + exact preview + confirmation
                                 viewer → /decide → approve this snapshot or discard it
MCP client → get_release({runId})       → approved totals once, otherwise not_released
```

- The Workshop installs `retention.js` once. It binds the Google Gatekeeper to one table. The
  client can choose `region` or `platform`, not arbitrary code, SQL, table names or destinations.
  The Gadget rejects incomplete results and groups with fewer than 100 players in either month.
- The trusted preview loads the MCP App resource through the SDK and sends the receipt over
  `AppBridge`. The widget embeds the report from `http://127.0.0.1:4311`. The browser's same-origin
  policy blocks normal parent scripts from reading the viewer DOM. The viewer calls its own origin
  directly. It sends no data through the widget, `postMessage`, tool metadata or model context.
- The run ID alone grants no read access. After a valid viewer code, the server calls the Gadget
  over RPC and stores one snapshot. A per-run confirmation binds the decision to that snapshot.
  Only the original MCP session can collect it. Runs expire after 10 minutes or when the session
  ends, whichever comes first. Sessions last at most 30 minutes. Five wrong codes lock that run.

## Try another local client

The local Streamable HTTP endpoint is `http://127.0.0.1:4310/mcp`. Connect a client that keeps
the same MCP session across calls. For example, to add the tools to Codex yourself:

```sh
codex mcp add cloudflare-os-demo --url http://127.0.0.1:4310/mcp
```

Ask: “Use `create_gadget` with breakdown `region`, then `run_gadget`. Wait for me to ask for
`get_release`.” A tools-only client gets the receipt, not the private view. The local preview
cannot approve a different client's run. For inline review the host must support MCP Apps, permit
the nested iframe, and match the viewer's `frame-ancestors` policy. The default permits only the
local preview. Do not paste the code into an agent or send the report through MCP as a fallback.

### Client profiles for controlled testing

These settings generate resource metadata and response headers. They don't set up a proxy, install
a connector, or prove a particular account supports the UI. Keep both services access-controlled.
Use one profile at a time, with two distinct HTTPS origins, no paths or trailing slashes:

```sh
MCP_TARGET=chatgpt \
MCP_ORIGIN=https://mcp.example.com \
MCP_VIEWER_ORIGIN=https://reports.example.com \
pnpm --filter @gadgets/integration-tests mcp-app
```

Route only `/mcp` on the first origin to `127.0.0.1:4310` and the viewer on the second to
`127.0.0.1:4311`. Set upstream `Host` to the exact loopback address and port. Preserve browser
`Origin`, MCP session headers and CSP. Keep both routes on the same process. The HTTPS profile
disables the preview. Never expose the integration harness or an unauthenticated proxy publicly.

- `chatgpt` computes the [generated widget origin](https://developers.openai.com/plugins/build/chatgpt-ui)
  from the exact endpoint `${MCP_ORIGIN}/mcp`. Check the active widget origin for your registration.
- `claude` sets a stable `ui.domain` and allows that origin and `https://claude.ai`. Check
  [embedded site availability and connector restrictions](https://claude.com/docs/connectors/building/mcp-apps/embedded-sites)
  for your organization.
- `codex` requires `MCP_FRAME_ANCESTORS` with every exact HTTPS ancestor for your registration.
  Separate origins with commas, without spaces. This setting also adds exact origins to other
  profiles. Do not use wildcards or allow the viewer itself as an ancestor.

## Limits

The local adapter and viewer share a trusted Node process. One local demo identity and one code
stand in for employee sign-in. The hosted version trusts one Worker on three origins. It verifies
the Access signature, issuer, expiry, audience and owner email. A SQLite Durable Object keeps
each snapshot for up to ten minutes and binds it to the requesting session. The Gadget and
fixture Gatekeeper have no direct outbound network access. Only the fixture serves query results.
An MCP session label does not identify an employee or a chat conversation.
The private view uses a fixed renderer, not arbitrary Gadget HTML. A host with screen capture,
browser automation, or local file access may still see the report or read the code. A deceptive
parent can also imitate the viewer and ask you to link its own code. An iframe alone cannot
guarantee trusted approval.

Before using real data, integrate the full Workshop's resource and observer checks, bind each
run to the same tenant and employee and a verified destination, and enforce release policy outside the MCP adapter.
Add revocation, auditing and identity-level throttling. Require a trusted review surface if the
host can observe or manipulate the screen. Do not point this test harness at real accounts.

## Verify

```sh
pnpm --filter @gadgets/integration-tests exec playwright install chromium --only-shell
pnpm --filter @gadgets/integration-tests mcp-app:test
```

The dedicated suite checks the client profiles, MCP results, approval and expiry, a Gatekeeper
denial and a full Chromium run. It does not contact ChatGPT, Codex, Claude or Google.
