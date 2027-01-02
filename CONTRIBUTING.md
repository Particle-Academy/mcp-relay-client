# Contributing to mcp-relay-client

Notes for anyone, human or agent, working ON this package's code. How to USE the
package is in [AGENTS.md](./AGENTS.md); what it is, is in [README.md](./README.md).
`CLAUDE.md` is a symlink to this file, so Claude Code reads these notes when it
works in this repo.

## Build and test

```bash
npm install
npm run build        # tsup
npm run lint         # tsc --noEmit
npm test             # vitest run
npm run conformance  # every single-file client against the shared table
```

## Five implementations, one table

On Windows, use Git Bash for shell checks, never the WSL `bash` shim. The
header transport process tests accept `GIT_BASH` to select that executable;
the conformance runner uses `bash` from PATH. Keep temporary and Go cache
directories in your isolated workspace.

`tests/insecure-tls.test.ts` checks all five clients against a local self-signed
relay. It generates its short-lived certificate with the system `openssl`
command (`OPENSSL` can name it explicitly); no certificate package is needed.
Its Go build and certificate files stay in the test's private temporary folder.

This repo ships five implementations of one contract: `src/endpoints.ts` plus
`connect.sh`, `connect.py`, `connect.go` and `connect.ts`. They were
hand-transliterated in one commit and then diverged, because nothing asserted
them against a common table. `conformance/endpoints.json` is that table:

- `tests/conformance.test.ts` asserts the TypeScript library against it.
- `scripts/conformance-clients.mjs` runs each client's `--print-endpoints` mode
  and compares the JSON. A runtime that is not installed is SKIPPED and
  reported, never counted as a pass. It never uses `shell: true`, because the
  Windows shell re-parses `&` inside a URL.

Adding a language means adding a row to that script, never a second table. A
change to endpoint resolution (relay path, the `poll` leg, token handling) has
to land in all five implementations and in the table together.

## Sending, in all five clients

`tests/relay-busy.test.ts` runs `connect.sh`, `.py`, `.ts`, `.go` and the npx CLI
(with its stdio bridge) as real processes against a fake relay. A change to
sending lands in all five together. The CLI's half is `src/relay-sender.ts`.

- HTTP 503 with the body `{"error":"relay_busy"}` may be resent. The exact
  HTTP 400 `client_label_required` code also permits one label negotiation in
  CLI, Python, TypeScript and Go. Reopen the receive leg before retrying an
  unaccepted send; never negotiate twice. Bash prints the
  `MCP_CLIENT_LABEL=auto` instruction instead, keeping its Bash+curl contract.
  `tests/client-label.test.ts` drives all five against an HTTP boundary;
  `tests/label-transport.test.ts` holds the parser and retry guards.
  HTTP libraries resend on their own: a followed redirect or curl's `--retry` is a
  second delivery, so every client turns those off.
- Each client opens the receive leg before the first POST: the single-file ones
  wait for the SSE response headers, the CLI for its first long-poll answer.
  The CLI may choose SSE only on the first poll's exact HTTP 404
  `{"error":"not_found"}`. That choice persists; a successful poll prevents
  a later 404 from switching the transport.
- The bridge's stdout carries JSON-RPC and nothing else, and a request gets one
  answer: its reply or our error, never both.
- Never print a URL in an error. It carries the token.

`README.md` links to the raw files on `main`, so merging a change to a
`connect.*` file ships it without a tag.

## Changelog

Update `CHANGELOG.md` (`[Unreleased]`) in the same commit as the change.
