# Changelog

All notable changes to `mcp-relay-client` are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

> **Pre-1.0:** breaking changes land in MINOR releases. Until 1.0 the minor
> number is not a compatibility promise — read the entry, not the version.

> This file starts here. Earlier releases predate it and were never written up;
> `git log` is the record for those.

## [Unreleased]

## [0.7.1] - 2027-01-01

### Fixed

- `MCP_INSECURE=0`, `false`, `no`, and `off` now keep certificate verification
  enabled in all five clients. Only `1`, `true`, `yes`, or `on` disable it,
  ignoring case and surrounding ASCII space, tab, CR, LF, FF and VT. Unknown
  values warn once without disabling verification. `--insecure` is unchanged.
  **Consumer action:** use an explicit yes value only for a self-signed local
  development relay; no action for ordinary verified connections.

## [0.7.0] - 2027-01-01

### Security

- All five clients can use `MCP_CLIENT_LABEL` (a manual value or `auto`) on
  every send and receive, keeping it across reconnects. The CLI also accepts
  `--client-label`. Labels remain off by default for older relays. **Consumer
  action:** update agent-integrations to 0.74.0, or 0.36.2 on its 0.4 line,
  before enabling labels; then enable the relay's `requireClientLabel` option
  for private replies. A label is routing, not proof of identity.
- On the exact `client_label_required` refusal, CLI, Python, TypeScript and Go
  reconnect with a random label and retry the unaccepted operation once.
  Bash instead prints the `MCP_CLIENT_LABEL=auto` instruction without a retry
  or an added parser dependency. Other failures keep their existing behavior.
  Download the standalone `connect.*` file again to receive this change.

### Fixed

- The command-line client also works with relays that have no long-poll address (kit 0.4).
  It selects SSE only after an initial poll returns HTTP 404 with exactly
  `{"error":"not_found"}`, keeps the same authentication and label, and
  remembers the transport across reconnects. A later 404 after a successful
  poll stays an error. Other refusals and network faults never select SSE.
  A 404 diagnostic reports what the relay answered, without assuming the
  session is missing.

## [0.6.0] - 2026-12-26

### Changed

- **BREAKING:** all five clients parse existing fragment and query links but send the credential in `Authorization: Bearer`, separately from request addresses. **Update the relay first**, or explicitly set `MCP_ALLOW_QUERY_FALLBACK=1` for an older query-only relay. Fallback defaults off; only a 401 without a Bearer challenge can trigger it, never a Bearer challenge or prior header acceptance, including reconnects. One warning explains that servers and proxies may log query addresses. An older relay's cross-origin CORS preflight may block the browser, where fallback cannot help. Endpoint resolution returns an additional secret `headers` object. Release remains coordinated with the relay change.
- Network diagnostics retain connection causes and HTTP statuses while omitting credentials and full request addresses; local configuration refusals still name the setting. Header requests do not follow redirects. Shell requests read the Bearer header from a private temporary file instead of curl's process arguments, and remove it on exit. Explicit legacy mode still exposes the query address.

## [0.5.1] - 2026-12-26

The `connect.*` files are downloads, not part of the npm package: to get this
fix there, download the file again.

### Fixed

- **All five clients read the session and token from the link's `#fragment`.**
  `ShareControls` in `@particle-academy/agent-integrations` puts them there,
  because a fragment is never sent to a server, so a copied share link failed
  with "no token in URL". A value in the fragment wins over the same value in the
  query, and `MCP_TOKEN` / `--token` still wins over both. Links with `?session=`
  and `?token=` work as before. Consumers do nothing.
- `connect.go` no longer repeats the whole link, with its token, when the link
  cannot be parsed.

## [0.5.0] - 2026-12-24

The `connect.*` files are downloads, not part of the npm package: to get these
changes there, download the file again.

### Added

- **All five clients resend a frame the relay was too busy to take.** After HTTP
  503 `{"error":"relay_busy"}` they wait (`Retry-After`, or a doubling delay) and
  try again, up to 5 times, keeping the order. Settings: `MCP_SEND_ATTEMPTS`,
  `MCP_RETRY_BASE_MS`, `MCP_RETRY_MAX_MS`, `MCP_SEND_TIMEOUT_MS`,
  `MCP_OPEN_TIMEOUT_MS`; the npx CLI also takes them as flags. Consumers do
  nothing.
- **`MCP_SEND_QUEUE` / `--send-queue`** (1000): how many frames the stdio bridge
  holds behind the one being sent. A request beyond it is refused with an error.

### Changed

- **BREAKING: every other failed send is reported, and never resent.** A command
  exits 1 with the reason on stderr and, for a request with an id, a JSON-RPC
  error (code `-32000`) on stdout whose `data.outcome` is `unknown` or
  `not_accepted`. If a script reads that stdout, check for `error`; otherwise do
  nothing. A POST with no answer now ends after 30 seconds.
- **The stdio bridge answers a request that did not get through** with that same
  error, so the MCP client no longer waits for a reply that cannot come. A failed
  notification is reported on stderr only. Consumers do nothing.
- **The stdio bridge sends one frame at a time, in the order it read them.** When
  stdin closes it finishes sending what it has read, then exits.
- **The receive leg opens before anything is sent.** The `connect.*` files wait
  up to 10 seconds for it instead of a fixed second, and stop with the reason if
  the relay refuses it.

### Fixed

- The npx CLI, `connect.ts` and `connect.go` followed a redirect of the POST,
  which sent the frame again. No client follows one now.
- The npx CLI, `connect.ts` and `connect.go` ignored the HTTP status of a send.
- The stdio bridge writes only JSON-RPC to stdout: a relay frame that is not is
  dropped with a note on stderr, without losing the frames next to it.
- `connect.ts` lost a reply that arrived before it started waiting.
- `connect.go` printed the relay URL, token included, when a connection failed.
- `connect.sh send` handles string ids, and no longer mistakes an `id` inside
  `params` for the request's own.

### Security

- Patch the Vite development dependency tree for GHSA-p4f5-76q4-ffq7; dev-server only; the published package is unchanged.

## [0.4.0] - 2026-11-24

### Changed

- **All five clients request MCP `2025-11-25`** in `initialize` (was
  `2025-06-18`): the library, `connect.ts`, `connect.sh`, `connect.py` and
  `connect.go`. That is the only wire change. The relay is its own transport (a
  POST inbox plus SSE / long-poll), not Streamable HTTP, so the spec's HTTP-level
  rules (the `MCP-Protocol-Version` header, Origin checks, `Mcp-Session-Id`) do
  not apply to it, and nothing these clients send (`initialize`, `tools/list`,
  `tools/call`) changed between revisions. A host that answers an older
  revision, as agent-integrations does by default with `2025-06-18`, is still
  accepted. Consumers do nothing. `tests/initialize.test.ts` runs every client
  against a fake relay and checks both cases on the wire.

- **CI: the lab-certificate gate verifies against the lab's rotated key list.**
  The lab's first signing key is retired: certificates it already issued still
  verify, and nothing new it signs ever can. Consumers do nothing.

- **Releases need a lab-run certificate.** `publish.yml` gains a read-only
  `lab-certificate` job that every publishing job needs: a tag is published only
  when the fancy-labs lab has certified that exact version and commit. Consumers
  do nothing; this changes how releases are cut, not what the package does.
- Rebranded the display name to Fancy Dev Kit (README and package description). Package names, the npm scope, URLs and the `fancy-ui` MCP id are unchanged.
- **Docs:** `AGENTS.md` added: the guide to using this package (install, its entries on the Fancy MCP catalog server, API essentials, traps), and it ships in the package. `CONTRIBUTING.md` added for the contributor notes, with `CLAUDE.md` as a symlink to it. The README points to the MCP server and to `AGENTS.md`. No code changed; nothing to do.
- CI: re-pin org third-party allowlist to 2614224

### Fixed
- **`CHANGELOG.md` is now in the published tarball.** `files` did not whitelist it, so npm never shipped it — and this package puts breaking changes in MINOR releases and tells you in the README to read the entry before taking one. The instruction existed for the author, who has the file, and not for the consumer, who is the only one being instructed. Nothing for you to do; the file simply arrives from this release on.

- **The client advertised 0.1.0 while the package shipped as 0.3.0.** A literal with nothing comparing it to `package.json`. It now reads `package.json` at runtime; `version.test.ts` fails if a literal returns.

### Security

- Update Vitest to 4.1.12 for security fixes; dev toolchain only, nothing to do.

- `source-map-js` is pinned forward to `^1.2.2` via `overrides`. Versions up to
  1.2.1 allow an event-loop denial of service through indexed source-map section
  offsets, and it arrives here transitively through the build toolchain.
  **Nothing for a consumer to do, and no runtime change**: an npm package does
  not ship a lockfile, so this governs builds OF this repo, not anything
  installed FROM it. Recorded rather than left silent because the override it
  sits beside — `shell-quote` `^1.9.0`, added for an earlier advisory — was
  carried with no note of why, and had drifted back inside the vulnerable range
  before anyone looked.
- **Dev toolchain only — no runtime change, nothing for consumers to do.** The
  lockfile now resolves `vite` 8.3.5 (was 8.2.2), whose bundled
  `launch-editor` fixes GHSA-587h-7wmj-h5pm (HIGH, `fs.existsSync()` check
  bypassable on Windows), GHSA-698v-4r3x-3vcv (`escapeCmdArgs()` omits `%`
  escaping on Windows) and GHSA-r825-w8mm-5pxw (editor CLI flag
  misinterpretation). `vite` is only reached through the test/dev toolchain
  and the published package does not ship our lockfile, so the exposure was
  this repo's own dev server.

## [0.3.0] — 2026-08-09

### Fixed

- **All four single-file clients were sending a token that had been decoded and
  never re-encoded.** A token containing `+` arrived at the server as a space
  and one containing `/` as a path separator, so authentication failed for any
  session whose token happened to include either. `connect.go`, `connect.py`
  and `connect.ts` all had it; `connect.sh` did not, by accident — it extracts
  the raw value with a regex instead of parsing.

  This was found by the new conformance runner, and it is not in the nine
  divergences the polyglot plan had already catalogued. It was a tenth.

- **The four clients defaulted to the `whiteboard-share` relay mount**, which
  the library stopped using. It kept working only because the server keeps that
  prefix as a back-compat alias — which is exactly why a wrong default survived
  unnoticed. All four now default to `agent-relay`.

### Added

- **`conformance/endpoints.json`** — one shared fixture table for endpoint
  resolution, and **`scripts/conformance-clients.mjs`**, which asserts every
  single-file client against it. `npm test` covers the library's half.

  CI now installs Python and Go and runs both halves on every push. It
  previously ran neither: `connect.go` was never compiled, `connect.py` never
  imported, `connect.sh` never executed — five implementations of one contract
  with a test suite that exercised one.

  A runtime that is not installed is reported as a SKIP and, if every client is
  skipped, fails the run. A missing toolchain must not read as a pass; that is
  the failure mode where `skipIf(!HAS_PHP)` turns a runner without PHP into a
  green build with zero coverage.

- Each client gained a `--print-endpoints` mode — the seam the conformance
  runner drives. It is also the smallest thing that makes a shell script
  testable at all.

- The `poll` endpoint is now resolved by every client. Cloudflare's HTTP/3 edge
  resets SSE, so a client that only knows about `events` silently receives
  nothing from behind it. **Resolving the URL is not the same as using it** —
  the long-poll receive loop is still only in the library, and is the remaining
  half of that fix.

## 0.2.0 — 2026-08-07

### Changed

- **BREAKING — Node 18 is no longer supported.** `engines.node` moves from `>=18` to `>=22`.

  **What you must do:** on Node 22 or newer, nothing. Note npm only *warns* on an `engines` mismatch while **pnpm fails the install**, so this surfaces differently depending on your package manager. Node 18 is end-of-life and 20 is maintenance-only.

### Why

These are the kit 0.5 platform floors, applied across every package at once so a consumer never has to resolve a mix. **No API changed, nothing was removed, nothing was renamed** — only what the package requires.

## 0.1.3 — 2026-07-15

### Fixed

- cancel relay calls on human takeover

## 0.1.2 — 2026-07-15

### Fixed

- make relay client adaptive and race-free

## 0.1.1 — 2026-06-16

- Maintenance only (2 internal commits).

## 0.1.0 — 2026-06-16

### Added

- npx CLI — zero-install MCP client + stdio bridge
- super-lite single-file MCP relay clients (bash / python / ts / go)

### Changed

- default relay path → agent-relay

### Fixed

- **`connect.sh` could not invoke a single tool, and said nothing about it.**
  `tools` worked, so a session looked connected; every `call` then exited after
  15 seconds with **no output at all**. An agent had no way to tell a dead
  session from an unattached browser from a client bug. Four separate defects,
  all producing the same silence (#1):

  - **The failure was piped away.** `await N | pretty` put the wait in a
    pipeline, so its non-zero exit was replaced by `pretty`'s zero — a failed
    call printed nothing and looked like success. The wait is now captured
    before formatting.
  - **`ARGS="${2:-{}}"` built invalid JSON.** Bash ends the expansion at the
    first `}`, so the trailing brace was appended literally and every call
    *with* arguments posted `"arguments":{}}}}`. The host dropped it without
    replying — and that is the form the co-browse prompt documents.
  - **HTTP status was discarded.** `post()` sent to `/dev/null`, so an expired
    token (401) or a bad session id (404) surfaced only as an unexplained
    timeout. Those now say exactly that.
  - **Argument validation ran too late and usually not at all.** It was gated on
    `command -v jq`, silently doing nothing wherever jq is absent — which is
    most machines — and it sat *after* the handshake, so a typo in the arguments
    was reported as a token problem. It now runs before any network call and
    falls back to node.

- **A timed-out wait now explains itself**, including the case that actually
  matters: the stream is alive but nothing answers, which almost always means no
  browser is attached to the session. Tool calls are answered by the page, not
  by the relay — which is exactly why `tools` can succeed while every `call`
  hangs. `MCP_WAIT_TICKS` raises the 15s ceiling for genuinely slow tools.

- **An early exit no longer dies inside its own cleanup.** The `EXIT` trap killed
  `$SSE_PID` unguarded, so a usage error printed a shell unbound-variable error
  instead of the usage message.

### Added

- Tests for `connect.sh`. There were none — the suite covered only endpoint
  parsing, which is why a fallback that could not make a single successful call
  shipped and stayed broken. All of them run without a live session.
