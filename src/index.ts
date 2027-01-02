// mcp-relay-client — zero-install MCP client + stdio bridge for an
// agent-integrations relay session (the protocol shipped by
// @particle-academy/agent-integrations: POST JSON-RPC to /inbox, read the
// host's frames from long-poll /poll, or SSE on older relays). Drives an app with
// relay + a MicroMcpServer — e.g. the Fancy UI Agent Playground or a site-wide
// co-browse session.
//
// Run with no subcommand to act as a STDIO MCP SERVER (bridge): any MCP client
// (Claude Code/Desktop/Cursor) can mount a live browser session via
//   { "command": "npx", "args": ["-y", "mcp-relay-client", "<url>"] }
// or use the one-shot verbs (tools | call | send | watch) from a shell.

import process from "node:process";
import { relayAuthFetch } from "./relay-auth.js";
import { insecureFromEnv } from "./insecure.js";
import { RelayLabels, relayLabelFetch, requiresLabel, isPollUnavailable } from "./relay-label.js";
import { createInterface } from "node:readline";
import { endpoints, type Endpoints } from "./endpoints.js";
import {
  errorFor,
  hint,
  LIMIT_FLAGS,
  methodOf,
  readLimits,
  RelayClientError,
  reasonOf,
  requestsOf,
  sendFrame,
  sleep,
  type Failure,
  type Frame,
  type Limits,
} from "./relay-sender.js";
import { readFileSync } from "node:fs";

/**
 * This package's version, read from `package.json` rather than duplicated here.
 *
 * The literal it replaces said "0.1.0" while the package shipped as 0.3.0, and
 * the comment beside it asked a human to remember to bump both — which is the
 * failure, not the mitigation. Every version surface in this estate that was a
 * second copy had drifted, including one a user hit: `fancy-flow-py` reported
 * 0.1.0 from a 0.4.0 install for three releases.
 *
 * `../package.json` resolves from `src/` and from `dist/` alike (both are one
 * level below the package root), and npm always ships package.json regardless
 * of the `files` list.
 */
const VERSION: string = (
  JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as { version: string }
).version;

const HELP = `mcp-relay-client v${VERSION} — connect to an agent-integrations relay MCP session.

Usage
  npx -y mcp-relay-client <url>                 # stdio MCP bridge (default)
  npx -y mcp-relay-client <url> tools           # list the host's tools
  npx -y mcp-relay-client <url> call <name> ['<json>']
  npx -y mcp-relay-client <url> send '<jsonrpc-frame>'
  npx -y mcp-relay-client <url> watch           # stream every frame from the host

<url> is the session URL you were handed (Add-to-Claude / share link). The token
may be in it (?token=… / ?key=…) or passed via --token / MCP_TOKEN.

As an MCP server (mount a live browser session in any MCP client):
  { "command": "npx", "args": ["-y", "mcp-relay-client", "<url>"] }

Options / env
  --token <tok>     MCP_TOKEN      session token (if not in the URL)
  --relay <path>    MCP_RELAY_PATH relay mount path (default agent-relay)
  --client-label <label|auto> MCP_CLIENT_LABEL routing label (default none)
  MCP_ALLOW_QUERY_FALLBACK=1      opt into an old relay; defaults off, warns once
  --insecure        MCP_INSECURE   skip TLS verification (self-signed, local dev)
  --help -h         --version -v

Sending: HTTP 503 {"error":"relay_busy"} permits a resend. The exact HTTP 400
client_label_required code permits one label negotiation and unaccepted-send retry.
Other failures are reported, never resent.
  --send-attempts <n>    MCP_SEND_ATTEMPTS    tries per frame (default 5)
  --retry-base-ms <n>    MCP_RETRY_BASE_MS    first wait, doubling (500)
  --retry-max-ms <n>     MCP_RETRY_MAX_MS     longest wait (10000)
  --send-timeout-ms <n>  MCP_SEND_TIMEOUT_MS  how long one POST may take (30000)
  --open-timeout-ms <n>  MCP_OPEN_TIMEOUT_MS  wait for the receive leg (10000)
  --send-queue <n>       MCP_SEND_QUEUE       bridge: frames that may wait (1000)`;

const log = (msg: string): boolean => process.stderr.write(`mcp-relay-client: ${msg}\n`);

function die(msg: string): never {
  log(msg);
  process.exit(1);
}

const describe = (failure: Failure): string => failure.message + (failure.detail ? ` (${failure.detail})` : "");

/** Write to stdout, and resolve once it is out: process.exit() can cut a pipe short. */
const print = (text: string): Promise<void> => new Promise((done) => process.stdout.write(text, () => done()));

type PollPayload = { subscriber?: string; frames?: Array<Frame | string> };
class LabelRefused extends Error {}
class PollUnavailable extends Error {}
type ReceiveMode = { mode: "undecided" | "poll" | "events" };
type ReceiveConnection = PollPayload & { events?: Response };

async function pollOnce(url: string, subscriber: string, wait: number, signal: AbortSignal, headers: Record<string, string>, request: typeof fetch): Promise<PollPayload> {
  const suffix = `${url}&wait=${wait}${subscriber ? `&subscriber=${encodeURIComponent(subscriber)}` : ""}`;
  const res = await request(suffix, { signal, redirect: "manual", headers: { ...headers, accept: "application/json", "cache-control": "no-cache" } });
  if (!res.ok) {
    const why = hint(res.status);
    if (await requiresLabel(res)) throw new LabelRefused(`refused the receive leg (HTTP ${res.status})`);
    if (await isPollUnavailable(res)) throw new PollUnavailable("refused the receive leg (HTTP 404)");
    throw new Error(`refused the receive leg (HTTP ${res.status})${why ? `: ${why}` : ""}`);
  }
  return (await res.json()) as PollPayload;
}

/** The receive leg is open once the relay has given us a subscriber. */
function openPoll(url: string, limits: Limits, signal: AbortSignal, headers: Record<string, string>, request: typeof fetch): Promise<PollPayload> {
  return pollOnce(url, "", 0, AbortSignal.any([signal, AbortSignal.timeout(Math.max(1000, limits.openTimeoutMs))]), headers, request);
}

/** Select once: only an initial, exact missing-poll response permits SSE. */
async function openReceive(ep: Endpoints, limits: Limits, signal: AbortSignal, request: typeof fetch, choice: ReceiveMode): Promise<ReceiveConnection> {
  if (choice.mode !== "events") {
    try {
      const first = await openPoll(ep.poll, limits, signal, ep.headers, request);
      choice.mode = "poll"; return first;
    } catch (error) {
      if (choice.mode !== "undecided" || !(error instanceof PollUnavailable)) throw error;
      choice.mode = "events";
    }
  }
  // The deadline covers opening, not the lifetime of a healthy event stream.
  const opening = new AbortController();
  const deadline = setTimeout(() => opening.abort(), Math.max(1000, limits.openTimeoutMs));
  try {
    const response = await request(ep.events, {
      signal: AbortSignal.any([signal, opening.signal]), redirect: "manual",
      headers: { ...ep.headers, accept: "text/event-stream", "cache-control": "no-cache" },
    });
    if (!response.ok) {
      if (await requiresLabel(response)) throw new LabelRefused(`refused the receive leg (HTTP ${response.status})`);
      throw new Error(`refused the receive leg (HTTP ${response.status})`);
    }
    if (!response.body) throw new Error("the relay sent no event stream");
    return { events: response };
  } finally { clearTimeout(deadline); }
}

async function readReceive(ep: Endpoints, connection: ReceiveConnection, onFrame: (frame: Frame) => void, signal: AbortSignal, request: typeof fetch): Promise<void> {
  if (!connection.events) return readPoll(ep.poll, connection.subscriber ?? "", onFrame, signal, ep.headers, request);
  const reader = connection.events.body!.getReader(); const decoder = new TextDecoder(); let buffer = "";
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read(); if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let separator: RegExpExecArray | null;
      while ((separator = /\r?\n\r?\n/.exec(buffer))) {
        const block = buffer.slice(0, separator.index); buffer = buffer.slice(separator.index + separator[0].length);
        const data = block.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, "")).join("\n");
        if (data) framesOf({ frames: [data] }).forEach(onFrame);
      }
    }
  } finally { void reader.cancel().catch(() => {}); }
}

/** The JSON-RPC frames of a poll. Anything else is dropped: stdout carries JSON-RPC only. */
function framesOf(payload: PollPayload): Frame[] {
  const frames: Frame[] = [];
  for (const raw of payload.frames ?? []) {
    try {
      const frame = (typeof raw === "string" ? JSON.parse(raw) : raw) as Frame;
      if (Array.isArray(frame) || frame?.jsonrpc === "2.0") frames.push(frame);
      else log("skipping a relay frame that is not JSON-RPC");
    } catch {
      log("skipping a relay frame that is not JSON");
    }
  }
  return frames;
}

async function readPoll(
  url: string,
  subscriber: string,
  onFrame: (frame: Frame) => void,
  signal: AbortSignal,
  headers: Record<string, string>,
  request: typeof fetch,
): Promise<void> {
  let current = subscriber;
  while (!signal.aborted) {
    const payload = await pollOnce(url, current, 20_000, signal, headers, request);
    current = payload.subscriber ?? current;
    framesOf(payload).forEach(onFrame);
  }
}

/**
 * STDIO MCP bridge: newline-delimited JSON-RPC on stdin → relay inbox; relay
 * frames → stdout (one JSON per line). Transparent — the initialize handshake,
 * tool calls, and the host's `notifications/agent_activity` reverse channel all
 * flow through untouched. Reconnects the receive leg while stdin is open.
 *
 * Frames go out one at a time, in the order they were read. A request that does
 * not get through is answered with a JSON-RPC error, so the client never waits
 * for a reply that cannot come; a notification is reported on stderr only.
 */
async function bridge(ep: Endpoints, limits: Limits, request: typeof fetch, labels: RelayLabels): Promise<void> {
  const ac = new AbortController();
  const receiveMode: ReceiveMode = { mode: "undecided" };
  let closing = false;
  const write = (frame: unknown) => process.stdout.write(JSON.stringify(frame) + "\n");
  const key = (id: unknown) => JSON.stringify(id);

  // A request gets one answer. `sending` holds the ids of the frame on its way
  // that have no reply yet; `gaveUp` those we answered with an error although
  // the relay may still have delivered them.
  let sending = new Set<string>();
  const gaveUp = new Set<string>();

  const receive = (frame: Frame): void => {
    if (frame.id != null && frame.method === undefined) {
      if (gaveUp.delete(key(frame.id))) {
        log(`dropping a late reply to request ${key(frame.id)}, already answered with an error`);
        return;
      }
      sending.delete(key(frame.id));
    }
    write(frame);
  };

  let isOpen = false;
  let openError = "";
  let opened!: () => void;
  const open = new Promise<void>((resolve) => { opened = resolve; });
  const openDeadline = sleep(Math.max(1000, limits.openTimeoutMs));
  let receiverAbort: AbortController | undefined;
  let relabelOpened: { resolve(): void; reject(error: unknown): void } | undefined;
  labels.reconnect = () => new Promise<void>((resolve, reject) => {
    isOpen = false; relabelOpened = { resolve, reject }; receiverAbort?.abort();
  });

  // Relay → stdout. Long-poll is the CDN-safe path and does not pin a PHP SSE worker.
  void (async () => {
    let attempt = 0;
    while (!closing) {
      receiverAbort = new AbortController();
      const signal = AbortSignal.any([ac.signal, receiverAbort.signal]);
      try {
        const first = await openReceive(ep, limits, signal, request, receiveMode);
        framesOf(first).forEach(receive);
        attempt = 0;
        isOpen = true;
        opened();
        relabelOpened?.resolve(); relabelOpened = undefined;
        await readReceive(ep, first, receive, signal, request);
      } catch (e) {
        if (closing) return;
        if (signal.aborted && relabelOpened) continue;
        relabelOpened?.reject(e); relabelOpened = undefined;
        openError = `relay ${reasonOf(e)}`;
        if (e instanceof LabelRefused || (e instanceof Error && /\(HTTP (401|403|410)\)/.test(e.message))) {
          isOpen = false;
          opened();
          log(openError);
          return;
        }
        log(`${openError} — reconnecting`);
      }
      if (closing) return;
      await sleep(Math.min(5000, 250 * 2 ** attempt++));
    }
  })();

  const giveUp = (frame: Frame | Frame[], failure: Failure): void => {
    log(describe(failure));
    const errors = requestsOf(frame)
      .filter((r) => failure.attempts === 0 || sending.has(key(r.id)))
      .map((r) => errorFor(r, failure));
    if (failure.outcome === "unknown") for (const e of errors) gaveUp.add(key(e.id));
    if (errors.length > 0) write(Array.isArray(frame) ? errors : errors[0]);
  };

  // stdin → relay inbox (each line is one JSON-RPC frame), one at a time.
  const queue: Array<Frame | Frame[]> = [];
  let draining: Promise<void> | null = null;
  const drain = async (): Promise<void> => {
    for (let frame = queue.shift(); frame !== undefined; frame = queue.shift()) {
      if (!isOpen) await Promise.race([open, openDeadline]);
      if (!isOpen) {
        giveUp(frame, {
          reason: "not_connected",
          attempts: 0,
          outcome: "not_accepted",
          message: `the receive leg is not open, so ${methodOf(frame)} was not sent.`,
          detail: openError,
        });
        continue;
      }
      sending = new Set(requestsOf(frame).map((r) => key(r.id)));
      for (const id of sending) gaveUp.delete(id); // the client is using this id again
      const failure = await sendFrame(ep.inbox, frame, limits, log, undefined, ep.headers, request);
      if (failure) giveUp(frame, failure);
      sending = new Set();
    }
    draining = null;
  };

  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    const t = line.trim();
    if (!t) return;
    let frame: Frame | Frame[];
    try {
      frame = JSON.parse(t);
    } catch {
      log("skipping non-JSON stdin line");
      return;
    }
    if (frame === null || typeof frame !== "object") {
      log("skipping a stdin line that is not a JSON-RPC frame");
      return;
    }
    if (draining && queue.length >= limits.queue) {
      giveUp(frame, {
        reason: "queue_full",
        attempts: 0,
        outcome: "not_accepted",
        message: `the send queue is full (${queue.length} waiting), so ${methodOf(frame)} was not sent. It is safe to send it again.`,
      });
      return;
    }
    queue.push(frame);
    draining ??= drain();
  });

  log(`bridging session ${ep.session} (Ctrl-C to stop)`);

  await new Promise<void>((resolve) => {
    // stdin EOF → client disconnected. What it already sent still goes out.
    rl.on("close", () => void Promise.resolve(draining).then(() => resolve()));
    const stop = () => {
      if (draining) log(`stopped with ${queue.length + 1} frame(s) unsent or unconfirmed`);
      resolve();
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  });
  closing = true;
  ac.abort();
  await print("");
  process.exit(0);
}

/** One-shot request/response over the relay (tools | call | send). */
async function command(ep: Endpoints, limits: Limits, cmd: string, rest: string[], httpRequest: typeof fetch, labels: RelayLabels): Promise<void> {
  const ac = new AbortController();
  const receiveMode: ReceiveMode = { mode: "undecided" };
  const pending = new Map<number | string, (f: Frame) => void>();

  const receive = (frame: Frame) => {
      if (frame.method === "notifications/agent_activity") {
        const params = frame.params as { source?: string; action?: string; meta?: unknown; target?: { label?: string } } | undefined;
        if (params?.source === "user" && pending.size > 0) {
          const detail = params.target?.label ?? params.action ?? "Human interaction";
          for (const [id, resolve] of pending) {
            resolve({
              jsonrpc: "2.0",
              id,
              error: {
                code: -32001,
                message: `Human took control: ${detail}. The pending agent action was cancelled; call page_describe before acting again.`,
                data: params.meta,
              },
            });
          }
          pending.clear();
          return;
        }
      }
      if (frame.id != null && pending.has(frame.id)) {
        pending.get(frame.id)!(frame);
        pending.delete(frame.id);
      }
  };
  let receiverAbort: AbortController | undefined;
  const connect = async () => {
    receiverAbort?.abort(); receiverAbort = new AbortController();
    const signal = AbortSignal.any([ac.signal, receiverAbort.signal]);
    const opened = await openReceive(ep, limits, signal, httpRequest, receiveMode);
    framesOf(opened).forEach(receive);
    void readReceive(ep, opened, receive, signal, httpRequest)
      .catch((error) => { if (!signal.aborted) log(reasonOf(error)); });
  };
  labels.reconnect = connect;
  await connect().catch((e) => die(`relay ${reasonOf(e)}. Nothing was sent.`));

  // Send one frame, or report why not and exit.
  const post = async (frame: Frame, settled: () => boolean = () => false): Promise<void> => {
    const failure = await sendFrame(ep.inbox, frame, limits, log, settled, ep.headers, httpRequest);
    if (!failure || settled()) return;
    const [failed] = requestsOf(frame);
    if (failed) await print(JSON.stringify(errorFor(failed, failure), null, 2) + "\n");
    die(describe(failure));
  };

  // Send a request and wait for its reply. The wait starts once the relay has
  // accepted it. A human taking control meanwhile settles it, which stops a resend.
  const request = async (frame: Frame, timeout = 15000): Promise<Frame | null> => {
    const id = frame.id!;
    const reply = new Promise<Frame>((resolve) => pending.set(id, resolve));
    await post(frame, () => !pending.has(id));
    const answer = await Promise.race([reply, sleep(timeout).then(() => null)]);
    pending.delete(id);
    return answer;
  };

  const initialized = await request({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      // MCP lifecycle: request the latest revision we support. The host may
      // answer an older one; nothing this client sends differs between
      // revisions, so any answer is accepted (tests/initialize.test.ts).
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "mcp-relay-client", version: VERSION },
    },
  });
  if (initialized === null) {
    die("no response — is the session live and the host connected?");
  }
  await post({ jsonrpc: "2.0", method: "notifications/initialized" });

  let result: Frame | null;
  if (cmd === "tools") {
    result = await request({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  } else if (cmd === "call") {
    const name = rest[0];
    if (!name) die("usage: <url> call <name> ['<json-args>']");
    let args: unknown = {};
    if (rest[1]) {
      try {
        args = JSON.parse(rest[1]);
      } catch {
        die("call arguments must be valid JSON");
      }
    }
    result = await request({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: args } });
  } else if (cmd === "send") {
    if (!rest[0]) die("usage: <url> send '<jsonrpc-frame>'");
    let frame: Frame;
    try {
      frame = JSON.parse(rest[0]);
    } catch {
      die("send frame must be valid JSON");
    }
    if (frame?.id != null) {
      result = await request(frame);
    } else {
      await post(frame);
      result = null;
    }
  } else {
    die("unknown command (use tools | call | send | watch, or omit for the stdio bridge)");
  }

  await print((result != null ? JSON.stringify(result, null, 2) : "(no response)") + "\n");
  ac.abort();
  process.exit(0);
}

/** Stream every frame the host emits (debugging / observing). */
async function watch(ep: Endpoints, limits: Limits, request: typeof fetch): Promise<void> {
  const ac = new AbortController();
  const receiveMode: ReceiveMode = { mode: "undecided" };
  process.stderr.write(`mcp-relay-client: watching session ${ep.session} (Ctrl-C to stop)\n`);
  process.on("SIGINT", () => {
    ac.abort();
    process.exit(0);
  });
  const opened = await openReceive(ep, limits, ac.signal, request, receiveMode);
  await readReceive(
    ep,
    opened,
    (frame) => process.stdout.write(JSON.stringify(frame) + "\n"),
    ac.signal,
    request,
  );
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(HELP + "\n");
    return;
  }
  if (argv.includes("--version") || argv.includes("-v")) {
    process.stdout.write(VERSION + "\n");
    return;
  }

  // Pull options out, leaving positional [url, cmd, ...rest].
  let token: string | undefined = process.env.MCP_TOKEN;
  let relayPath: string | undefined = process.env.MCP_RELAY_PATH;
  let clientLabel: string | undefined = process.env.MCP_CLIENT_LABEL;
  let insecure = insecureFromEnv(process.env.MCP_INSECURE, log);
  const settings = { ...process.env };
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--token") token = argv[++i];
    else if (a === "--relay") relayPath = argv[++i];
    else if (a === "--client-label") {
      clientLabel = argv[++i];
      if (clientLabel === undefined) die("--client-label needs a label or auto");
    }
    else if (a === "--insecure") insecure = true;
    else if (LIMIT_FLAGS.has(a)) settings[LIMIT_FLAGS.get(a)!] = argv[++i] ?? "nothing";
    else positional.push(a);
  }

  const [url, cmd, ...rest] = positional;
  if (!url) {
    process.stderr.write(HELP + "\n");
    process.exit(2);
  }

  // Self-signed certs (local dev). Must be set before any fetch.
  if (insecure) process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

  const limits = readLimits(settings);
  const labels = new RelayLabels(clientLabel);
  const ep = endpoints(url, { token, relayPath, clientLabel: labels.value });
  const request = relayLabelFetch(labels, relayAuthFetch(ep.headers.authorization, process.env.MCP_ALLOW_QUERY_FALLBACK === "1", log));

  if (!cmd) return bridge(ep, limits, request, labels); // default: stdio MCP server bridge
  if (cmd === "watch") return watch(ep, limits, request);
  return command(ep, limits, cmd, rest, request, labels);
}

main().catch((e) => die(e instanceof RelayClientError ? e.message : reasonOf(e)));
