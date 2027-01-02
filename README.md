# mcp-relay-client

[![Fancified](art/fancified.svg)](https://particle.academy)

Connect an agent to a **session-based MCP relay** — the protocol shipped by
[`@particle-academy/agent-integrations`](https://ui.particle.academy). Point it
at a relay session URL (the **Add-to-Claude / share link** from any app that
mounts the relay — the [Fancy Dev Kit Agent
Playground](https://ui.particle.academy/agent-playground) or a site-wide
co-browse session) and it speaks MCP to whatever app is hosting the session:
list tools, call them, stream events, or **bridge a real MCP client into the
live browser surface**.

<!-- fancy-agents-note:start -->
> **For agents.** This package is listed on the Fancy MCP catalog server at
> `https://ui.particle.academy/mcp` (streamable HTTP, no API key; MCP id `fancy-ui`),
> with install commands and docs, alongside the rest of the kit. How an agent
> installs and uses this package is in [AGENTS.md](https://github.com/Particle-Academy/mcp-relay-client/blob/main/AGENTS.md).
<!-- fancy-agents-note:end -->

## Zero-install (npx) — recommended

All five clients read existing fragment
links (preferred) and query links, but send the credential in a Bearer header,
not in the inbox/events/poll addresses. **Update the relay first.** For a legacy
query-only relay, explicitly set `MCP_ALLOW_QUERY_FALLBACK=1`; it defaults off in
all five clients. Only HTTP 401 without a Bearer challenge permits that retry.
A Bearer challenge or a previous header acceptance at the origin prevents
downgrade, including receive reconnects. This memory lasts for the run.

When legacy compatibility is used, one warning says the token is now in request
addresses, where servers and proxies may log it. Header-mode shell requests read
the Bearer field from a private temporary file, keeping it out of curl's process
arguments; the file is removed at exit. Legacy query mode also exposes the token
in curl's address argument, so prefer an updated relay. Diagnostics retain useful
connection causes and HTTP status without printing the token or full address.

The relay must permit Authorization through its CORS policy for browser callers.
An older relay on another origin may fail the preflight, where the browser never
receives the 401; query fallback cannot help there. Network failures and redirects
do not enable legacy compatibility.

The endpoint resolver and `--print-endpoints` include a separate `headers`
object. That explicit conformance/debug output contains the credential: treat
it as secret. Normal network errors and warnings omit the token and full
request address. Do not log endpoint objects.

No download, no install. The package is the bin:

```bash
npx -y mcp-relay-client <url> tools                 # list the host's tools
npx -y mcp-relay-client <url> call <name> '<json>'  # call a tool
npx -y mcp-relay-client <url>                        # stdio MCP bridge (no subcommand)
```

### Mount a live browser session in your MCP client

Run with **no subcommand** and the CLI becomes a **stdio MCP server** that
bridges your client to the relay session. Drop it into any MCP client config —
Claude Code, Claude Desktop, Cursor — and the agent drives the live page
directly (tools, results, and the host's `notifications/agent_activity` reverse
channel all flow through):

```json
{
  "mcpServers": {
    "fancy-session": {
      "command": "npx",
      "args": ["-y", "mcp-relay-client", "https://ui.particle.academy/?session=ABC&token=XYZ"]
    }
  }
}
```

## Single-file clients (curl-and-run)

Prefer no Node? Each of these is **self-contained, zero dependencies**, and
downloadable on its own:

| File | Runtime | Run |
|---|---|---|
| [`connect.sh`](./connect.sh) | bash + curl | `bash connect.sh <url> tools` |
| [`connect.py`](./connect.py) | Python 3.8+ | `python3 connect.py <url> tools` |
| [`connect.ts`](./connect.ts) | Node 22 / Bun / Deno / tsx | `bun connect.ts <url> tools` |
| [`connect.go`](./connect.go) | Go | `go run connect.go <url> tools` |

```bash
# download just the one you want
curl -O https://raw.githubusercontent.com/Particle-Academy/mcp-relay-client/main/connect.sh
```

## The connection URL (and the "inline key")

Pass whatever connection URL you were handed. The **token** (the inline key) may
be embedded in the URL or supplied out-of-band via `MCP_TOKEN`. All of these
work:

```
https://host/your-page#session=ABC&token=XYZ             # ShareControls link
https://host/agent-playground?session=ABC&token=XYZ      # the same in the query
https://host/whiteboard-share/ABC?token=XYZ              # relay session URL
https://host/whiteboard-share/ABC/inbox?token=XYZ        # full inbox endpoint
https://host/whiteboard-share/ABC                        # + MCP_TOKEN=XYZ
```

Quote the URL in a shell: it contains `&`. A value in the fragment wins over the
same value in the query. The fragment is the safer place for the token, because it
is never sent to a server or written to its logs.

The client derives the relay endpoints (`…/<session>/inbox` and
`…/<session>/events`), the session id, and the token from the URL.

## Routing labels

**Update the relay first:** use agent-integrations 0.74.0 or the 0.4 maintenance
release 0.36.2. Leave labels unset for older relays. All five clients remain
unlabelled by default for compatibility. Set `MCP_CLIENT_LABEL=auto` to create
a random routing label for this process, or set a value yourself. The npx CLI
also accepts `--client-label <label|auto>`. Every send and receive uses that
label, including reconnects; nothing is stored and no machine or user name is
used. A new process with `auto` gets a new label. Use a stable manual label to
resume the same channel, and different labels for independent clients.
Labels provide no private-reply protection on 0.36.1 or 0.73.0; leave them
unset on those versions.

To keep replies private, update the relay, then enable its `requireClientLabel`
option. When that relay returns HTTP 400 with the exact top-level code
`client_label_required`, the CLI, Python, TypeScript and Go clients choose one
random label, reconnect and retry once. A refused send was not queued, so that
retry does not execute it twice. Other refusals do not trigger labelling.
**Bash does not negotiate or retry:** it prints the instruction to run again
with `MCP_CLIENT_LABEL=auto`, without requiring jq, Python or Node. Manual and
`auto` labels work in Bash too. A query-only maintenance relay still needs the
existing explicit `MCP_ALLOW_QUERY_FALLBACK=1` option.

A label separates channels; it does not authenticate a person. Anyone with
the session token can choose any label. Share tokens only with trusted clients.

### Receive transport on older relays

The CLI prefers long polling. If its first poll returns HTTP 404 with exactly
`{"error":"not_found"}`, it uses `/events` instead and remembers that choice
for the process, including reconnects. This supports the kit 0.4 relays that
have only SSE. Header or explicit query authentication and the routing label
stay the same. A 404 after any successful poll is an error; other refusals and
network failures never select SSE. A query-only relay still requires
`MCP_ALLOW_QUERY_FALLBACK=1`.

## Commands

With the npx CLI (`npx -y mcp-relay-client <url> …`) or any single-file client
(`bash connect.sh <url> …`):

```bash
<url>                          # (npx only) stdio MCP bridge — mount in an MCP client
<url> tools                    # initialize + list the host's tools
<url> call <name> ['<json>']    # call a tool (arguments default to {})
<url> send '<jsonrpc-frame>'    # send a raw JSON-RPC 2.0 frame
<url> watch                     # stream every frame the host emits
```

### Example — drive the Agent Playground

```bash
URL='https://ui.particle.academy/agent-playground?session=ABC&token=XYZ'

bash connect.sh "$URL" tools
bash connect.sh "$URL" call screens_create '{"id":"board","kind":"whiteboard"}'
bash connect.sh "$URL" call screens_navigate '{"screen":"board"}'
bash connect.sh "$URL" call whiteboard_add_sticky '{"x":300,"y":200,"text":"hello from an agent","color":"#fde68a"}'
```

## Environment

| Var | Flag (npx CLI) | Default | Meaning |
|---|---|---|---|
| `MCP_TOKEN` | `--token <tok>` | — | Token, if not inline in the URL. |
| `MCP_RELAY_PATH` | `--relay <path>` | `agent-relay` | Relay mount path (apps that mount it elsewhere; `whiteboard-share` is a back-compat alias). |
| `MCP_CLIENT_LABEL` | `--client-label <label\|auto>` | unset | Routing label, or a random label for this process. Update the relay before enabling it. |
| `MCP_INSECURE` | `--insecure` | unset | Only `1`, `true`, `yes`, or `on` disable TLS verification (case-insensitive; six ASCII whitespace characters trimmed). Empty, `0`, `false`, `no`, and `off` keep verification on. Other values warn once and keep it on. Self-signed development relays only. |
| `MCP_ALLOW_QUERY_FALLBACK` | env only | `0` | Set exactly `1` for legacy query-only relays. Never overrides a Bearer challenge or prior header acceptance. Warns once before putting the token in request addresses. |

Limits, all whole numbers. The single-file clients read the variables; the npx
CLI takes the flags too.

| Var | Flag (npx CLI) | Default | Meaning |
|---|---|---|---|
| `MCP_SEND_ATTEMPTS` | `--send-attempts <n>` | `5` | Tries per frame when the relay is busy, the first included. |
| `MCP_RETRY_BASE_MS` | `--retry-base-ms <n>` | `500` | First wait between tries; it doubles each time. A longer `Retry-After` wins. |
| `MCP_RETRY_MAX_MS` | `--retry-max-ms <n>` | `10000` | Longest wait. A `Retry-After` above it ends the tries. |
| `MCP_SEND_TIMEOUT_MS` | `--send-timeout-ms <n>` | `30000` | How long one POST may go unanswered. |
| `MCP_OPEN_TIMEOUT_MS` | `--open-timeout-ms <n>` | `10000` | How long to wait for the receive leg to open. After that the single-file clients warn and send anyway; the npx CLI sends nothing and reports it. |
| `MCP_SEND_QUEUE` | `--send-queue <n>` | `1000` | Stdio bridge only: frames that may wait behind the one being sent. |

## When a frame is not accepted

Every client can send a frame again after HTTP 503
with the body `{"error":"relay_busy"}`, which means the relay did not take it.
Frames go out one at a time, so a later frame never overtakes a busy one.

The exact `client_label_required` negotiation above is the other safe retry,
once in a run, in the four clients that support it. Bash prints the instruction
instead. No other refusal enables a new label or a resend.

Other failures are reported and **never resent**, because the frame may have
been delivered and a tool call must not run twice. The reason goes to stderr, and
a request with an id gets a JSON-RPC error on stdout. A command then exits 1; the
stdio bridge carries on with the next frame.

```json
{
  "jsonrpc": "2.0",
  "id": 3,
  "error": {
    "code": -32000,
    "message": "the relay answered tools/call with HTTP 502. Whether it was accepted is unknown, so it was not sent again.",
    "data": { "reason": "rejected", "method": "tools/call", "status": 502, "attempts": 1, "outcome": "unknown" }
  }
}
```

| `reason` | `outcome` | Meaning |
|---|---|---|
| `relay_busy` | `not_accepted` | Still busy after the last try. Safe to send again. |
| `rejected` | `not_accepted` | Another 4xx, such as a bad token (401) or an ended session (404). |
| `rejected` | `unknown` | A redirect, 408 or 5xx. |
| `network` | `unknown` | The connection failed. |
| `timeout` | `unknown` | No answer within `MCP_SEND_TIMEOUT_MS`. |
| `queue_full` | `not_accepted` | Stdio bridge: never sent, `MCP_SEND_QUEUE` frames were already waiting. |
| `not_connected` | `not_accepted` | Stdio bridge: never sent, the receive leg could not be opened. |

When the outcome is `unknown`, look at the page's state before calling again.

## How it works

The relay is two HTTP endpoints, both token-gated:

- **Send:** `POST {base}/{session}/inbox?token=…` — a JSON-RPC frame, fanned out
  to the host's in-page `MicroMcpServer`.
- **Receive:** `GET {base}/{session}/events?token=…&direction=outbound` — an SSE
  stream of the host's response frames.

The client subscribes to the SSE stream, runs the MCP `initialize` handshake,
then sends `tools/list` / `tools/call` and correlates responses by JSON-RPC id.
The host renders; the agent drives — humans and agents share the same surface.

## License

MIT © Particle Academy

---

## ⭐ Star Fancy Dev Kit

If this package is useful to you, a quick ⭐ on the repo really helps us build a better kit. Thank you!
