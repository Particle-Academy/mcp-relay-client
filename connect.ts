#!/usr/bin/env -S npx tsx
//
// connect.ts — super-lite MCP client for an agent-integrations relay session.
//
// Connects to a session-based MCP relay (the protocol shipped by
// @particle-academy/agent-integrations): POST JSON-RPC to /inbox, read the
// host's responses from a server-sent-events /events stream. Drives any app
// that mounts the relay + a MicroMcpServer (e.g. the Fancy UI Agent Playground).
//
// No npm deps — uses the runtime's built-in fetch. Run with any of:
//   bun connect.ts <url> ...
//   npx tsx connect.ts <url> ...
//   deno run -A connect.ts <url> ...
//   node --experimental-strip-types connect.ts <url> ...   (Node 22.6+)
//
// Usage:
//   connect.ts <url> tools                  # list the host's tools
//   connect.ts <url> call <name> ['<json>']  # call a tool (args default {})
//   connect.ts <url> send '<jsonrpc>'        # send a raw JSON-RPC frame
//   connect.ts <url> watch                   # stream every frame from the host
//
// <url> is whatever connection URL you were handed; the token (the "inline
// key") may be in it (#token=…, ?token=… or ?key=…) or supplied via MCP_TOKEN.
//
// Env: MCP_TOKEN, MCP_RELAY_PATH (default agent-relay), MCP_INSECURE (skip TLS).
// MCP_ALLOW_QUERY_FALLBACK=1 explicitly enables old-relay compatibility (default off).
// MCP_CLIENT_LABEL is a manual routing label or auto; it defaults to no label.
//
// Sending: HTTP 503 {"error":"relay_busy"} permits resending an unaccepted frame.
// HTTP 400 with the exact client_label_required code permits one labelled retry,
// after reconnecting. Other failures are reported without a resend.
//   MCP_SEND_ATTEMPTS=5        tries per frame, the first included
//   MCP_RETRY_BASE_MS=500      first wait, doubling; a longer Retry-After wins
//   MCP_RETRY_MAX_MS=10000     longest wait; a Retry-After above it ends the tries
//   MCP_SEND_TIMEOUT_MS=30000  how long one POST may take
//   MCP_OPEN_TIMEOUT_MS=10000  how long to wait for the receive stream to open

// Skip TLS verification for self-signed certs (local dev) — must run before fetch.
function insecureFromEnv(value: string | undefined): boolean {
  const normalized = (value ?? "").replace(/^[ \t\r\n\v\f]+|[ \t\r\n\v\f]+$/g, "").toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (!["", "0", "false", "no", "off"].includes(normalized)) {
    console.error("MCP_INSECURE accepts 1, true, yes, or on to skip TLS verification; unknown value ignored.");
  }
  return false;
}
if (insecureFromEnv(process.env.MCP_INSECURE)) process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

/** Labels are routing names, never credentials or a persisted identity. */
class RelayLabels {
  value: string | undefined;
  generation = 0;
  reconnect: (() => Promise<void>) | undefined;
  constructor(option?: string) {
    if (option && !option.trim()) throw new Error("client label must not be blank");
    this.value = option === "auto" ? randomLabel() : option || undefined;
  }
  require(): boolean {
    if (this.value !== undefined) return false;
    this.value = randomLabel(); this.generation++; return true;
  }
  address(raw: string): string {
    if (this.value === undefined) return raw;
    const url = new URL(raw); url.searchParams.set("client", this.value); return url.toString();
  }
}

function randomLabel(): string {
  return "client-" + Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function refusalBody(response: Response): Promise<unknown> {
  if (!response.body) return undefined;
  const reader = response.clone().body!.getReader();
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.length; if (size > 16384) return undefined;
      chunks.push(value);
    }
    const bytes = new Uint8Array(size); let at = 0;
    for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.length; }
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch { return undefined; }
  finally { void reader.cancel().catch(() => {}); }
}

async function requiresLabel(response: Response): Promise<boolean> {
  if (response.status !== 400) return false;
  const body = await refusalBody(response);
  return body !== null && typeof body === "object" && !Array.isArray(body)
    && Object.hasOwn(body, "error") && (body as { error?: unknown }).error === "client_label_required";
}

async function isPollUnavailable(response: Response): Promise<boolean> {
  if (response.status !== 404) return false;
  const body = await refusalBody(response);
  return body !== null && typeof body === "object" && !Array.isArray(body) && Object.keys(body).length === 1
    && Object.hasOwn(body, "error") && (body as { error?: unknown }).error === "not_found";
}

/** Only the new relay's exact refusal proves that a labelled retry is safe. */
function relayLabelFetch(labels: RelayLabels, request: typeof fetch): typeof fetch {
  return async (input, init) => {
    const generation = labels.generation;
    const send = (resetSubscriber = false) => {
      const url = new URL(labels.address(String(input)));
      if (resetSubscriber) url.searchParams.delete("subscriber");
      return request(url, init);
    };
    const response = await send();
    if (!await requiresLabel(response) || init?.signal?.aborted) return response;
    if (!labels.require() && generation === labels.generation) return response;
    // A refused send was not queued. Open the new receive leg before retrying
    // it, and let the consumer retire any old poll subscriber or SSE reader.
    if ((init?.method ?? "GET").toUpperCase() === "POST") {
      try { await labels.reconnect?.(); } catch { return response; }
    }
    if (init?.signal?.aborted) return response;
    await response.body?.cancel().catch(() => {});
    return send(true); // One retry, never another negotiation at this label.
  };
}

const relayLabels = new RelayLabels(process.env.MCP_CLIENT_LABEL);

const RELAY_PATH = process.env.MCP_RELAY_PATH || "agent-relay";

type Frame = { jsonrpc: string; id?: number | string; method?: string; result?: unknown; error?: unknown; params?: unknown };

function die(msg: string): never {
  process.stderr.write("error: " + msg + "\n");
  process.exit(1);
}

function setting(name: string, fallback: number, smallest: number): number {
  const raw = process.env[name] || String(fallback);
  if (!/^[0-9]{1,9}$/.test(raw) || Number(raw) < smallest) {
    die(`${name} must be a whole number from ${smallest} to 999999999, not '${raw}'`);
  }
  return Number(raw);
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The wait a Retry-After header asks for, in ms; 0 when there is none we can read. */
function retryAfterMs(value: string | null): number {
  const v = (value ?? "").trim();
  if (/^[0-9]+$/.test(v)) return Number(v) * 1000;
  const at = v.endsWith("GMT") ? Date.parse(v) : NaN;
  return Number.isNaN(at) ? 0 : Math.max(0, at - Date.now());
}

function hint(status: number): string {
  if (status === 401) return "the relay rejected the token; the session link may have expired, or the relay may be too old. Legacy relays need MCP_ALLOW_QUERY_FALLBACK=1; it cannot override a Bearer challenge or prior header acceptance";
  if (status === 403) return "the relay rejected the token; the session link may have expired";
  if (status === 404) return "the relay answered not found; check the relay path and session id";
  return "";
}

/** fetch() reports most failures as a bare "fetch failed", with the reason in `cause`. */
function reasonOf(e: unknown): string {
  const refusal = e instanceof Error && /^(the relay refused the event stream) \(HTTP ([0-9]{3})\)/.exec(e.message);
  if (refusal) return `${refusal[1]} (HTTP ${refusal[2]}) ${hint(Number(refusal[2]))}`.trim();
  const cause = (e as { cause?: { code?: string } })?.cause;
  return typeof cause?.code === "string" && /^E[A-Z0-9_]{1,40}$/.test(cause.code) ? cause.code : "network request failed";
}

const UNKNOWN = "Whether it was accepted is unknown, so it was not sent again.";

/** One run's authentication memory, shared by the receive and send requests. */
function relayAuthFetch(authorization: string): typeof fetch {
  const headerOrigins = new Set<string>();
  const legacyOrigins = new Set<string>();
  const token = authorization.slice("Bearer ".length);
  let warned = false;
  return async (input, init) => {
    const address = new URL(String(input));
    const origin = address.origin;
    const header = !legacyOrigins.has(origin) || headerOrigins.has(origin);
    const request = async (useHeader: boolean): Promise<Response> => {
      const target = new URL(address);
      const headers = new Headers(init?.headers);
      if (useHeader) headers.set("authorization", authorization);
      else { headers.delete("authorization"); target.searchParams.set("token", token); }
      return fetch(target, { ...init, headers, redirect: "manual" });
    };
    const response = await request(header);
    if (header && response.ok) headerOrigins.add(origin);
    if (response.status === 401 && /(?:^|,)\s*Bearer(?:\s|,|$)/i.test(response.headers.get("www-authenticate") ?? "")) {
      headerOrigins.add(origin);
      return response;
    }
    if (!header || response.status !== 401 || process.env.MCP_ALLOW_QUERY_FALLBACK !== "1" || headerOrigins.has(origin) || init?.signal?.aborted) return response;
    await response.body?.cancel().catch(() => {});
    if (init?.signal?.aborted || headerOrigins.has(origin)) return response;
    legacyOrigins.add(origin);
    if (!warned) {
      warned = true;
      process.stderr.write("warning: the session token is now sent in the request address, where servers and proxies may log it.\n");
    }
    return request(false);
  };
}

function endpoints(rawUrl: string): { session: string; inbox: string; events: string; poll: string; headers: { authorization: string } } {
  const u = new URL(rawUrl);
  // The fragment first: `buildShareUrl` puts the session and token there because
  // a fragment is never sent to a server. Each value falls back to the query.
  const f = new URLSearchParams(u.hash.slice(1));
  const q = u.searchParams;
  const token = process.env.MCP_TOKEN || f.get("token") || f.get("key") || q.get("token") || q.get("key") || "";
  const origin = u.origin;
  let session = "";
  let base = "";
  const qSession = f.get("session") || q.get("session");
  if (qSession) {
    session = qSession;
    base = `${origin}/${RELAY_PATH.replace(/^\/|\/$/g, "")}`;
  } else {
    let segs = u.pathname.split("/").filter(Boolean);
    if (segs.length && ["inbox", "events", "outbox"].includes(segs[segs.length - 1])) segs = segs.slice(0, -1);
    session = segs[segs.length - 1] || "";
    base = origin + segs.slice(0, -1).map((s) => "/" + s).join("");
  }
  if (!token) die("no token in URL and MCP_TOKEN unset");

  // URL parsing decoded the value. Carry those bytes in the Bearer header,
  // separately from the endpoints; never re-encode a credential into a URL.
  if (!/^[A-Za-z0-9._~+\/-]+=*$/.test(token)) die("invalid relay token for a Bearer header");
  if (!session) die("could not determine session from URL");
  return {
    session,
    inbox: relayLabels.address(`${base}/${session}/inbox`),
    events: relayLabels.address(`${base}/${session}/events?direction=outbound`),
    // The CDN-safe receive leg. Cloudflare's HTTP/3 edge resets SSE, so a
    // client that only knows about `events` silently receives nothing from
    // behind it.
    poll: relayLabels.address(`${base}/${session}/poll?direction=outbound`),
    headers: { authorization: `Bearer ${token}` },
  };
}

async function main(): Promise<void> {
  const [url, cmd, ...rest] = process.argv.slice(2);
  if (!url || !cmd) {
    process.stderr.write("usage: connect.ts <url> {tools|call <name> [json]|send <frame>|watch}\n");
    process.exit(2);
  }
  // Conformance hook — resolve and print, so this client can be asserted
  // against conformance/endpoints.json in CI like every other implementation of
  // this contract.
  if (cmd === "--print-endpoints") {
    console.log(JSON.stringify(endpoints(url)));
    return;
  }

  const { inbox, events, headers } = endpoints(url);
  const request = relayLabelFetch(relayLabels, relayAuthFetch(headers.authorization));

  const limits = {
    attempts: setting("MCP_SEND_ATTEMPTS", 5, 1),
    retryBaseMs: setting("MCP_RETRY_BASE_MS", 500, 0),
    retryMaxMs: setting("MCP_RETRY_MAX_MS", 10000, 0),
    sendTimeoutMs: setting("MCP_SEND_TIMEOUT_MS", 30000, 1),
    openTimeoutMs: setting("MCP_OPEN_TIMEOUT_MS", 10000, 0),
  };

  // A reply can arrive before anyone waits for it, so keep the ones nobody has claimed.
  const pending = new Map<number | string, (f: Frame) => void>();
  const arrived = new Map<number | string, Frame>();
  let opened: () => void = () => {};
  const open = new Promise<"open">((resolve) => (opened = () => resolve("open")));
  const watching = cmd === "watch";

  // Background SSE reader.
  const ac = new AbortController();
  let receiverAbort = new AbortController();
  const initialSignal = AbortSignal.any([ac.signal, receiverAbort.signal]);
  const readSSE = async (signal = initialSignal, onOpen: () => void = () => {}): Promise<void> => {
    const res = await request(events, { signal, redirect: "manual", headers: { ...headers, accept: "text/event-stream" } });
    if (!res.ok) {
      const why = hint(res.status);
      throw new Error(`the relay refused the event stream (HTTP ${res.status})${why ? `: ${why}` : ""}`);
    }
    if (!res.body) throw new Error("the relay sent no event stream");
    opened(); onOpen();
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const line = block.split("\n").find((l) => l.startsWith("data: "));
        if (!line) continue;
        let frame: Frame;
        try {
          frame = JSON.parse(line.slice(6));
        } catch {
          continue;
        }
        if (watching) {
          console.log(JSON.stringify(frame));
        } else if (frame.id != null) {
          const waiter = pending.get(frame.id);
          if (waiter) waiter(frame);
          else arrived.set(frame.id, frame);
          pending.delete(frame.id);
        }
      }
    }
  };

  relayLabels.reconnect = async () => {
    receiverAbort.abort(); receiverAbort = new AbortController();
    const signal = AbortSignal.any([ac.signal, receiverAbort.signal]);
    let ready = false;
    const openAgain = new Promise<void>((resolve, reject) => {
      void readSSE(signal, () => { ready = true; resolve(); }).catch((error) => {
        if (signal.aborted) return;
        if (!ready) reject(error);
        else process.stderr.write(`warning: the event stream broke (${reasonOf(error)})\n`);
      });
    });
    try {
      await Promise.race([openAgain, sleep(Math.max(1000, limits.openTimeoutMs)).then(() => { throw new Error("could not reopen the receive stream"); })]);
    } catch (error) { receiverAbort.abort(); throw error; }
  };

  if (watching) {
    process.stderr.write("# watching (Ctrl-C to stop)\n");
    await readSSE();
    return;
  }

  let isOpen = false;
  void open.then(() => (isOpen = true));
  const broken = readSSE().then(
    () => new Promise<never>(() => {}),
    (e: unknown) => {
      if (initialSignal.aborted) return new Promise<never>(() => {});
      if (isOpen) process.stderr.write(`warning: the event stream broke (${reasonOf(e)})\n`);
      return e;
    },
  );

  // A frame that did not get through, said twice: on stderr for a person, and on
  // stdout as the JSON-RPC error of a request that has an id.
  const fail = async (
    frame: Frame,
    data: { reason: string; status?: number; attempts: number; outcome: "unknown" | "not_accepted" },
    message: string,
    detail = "",
  ): Promise<never> => {
    if (frame.id != null && typeof frame.method === "string") {
      const { reason, ...rest } = data;
      const error = { code: -32000, message, data: { reason, method: frame.method, ...rest } };
      const text = JSON.stringify({ jsonrpc: "2.0", id: frame.id, error }, null, 2) + "\n";
      await new Promise<void>((done) => process.stdout.write(text, () => done()));
    }
    die(message + (detail ? ` (${detail})` : ""));
  };

  // Send one frame, or report why not and exit. Resolves once the relay has
  // accepted it, so the frames of one run always go out in order.
  const post = async (frame: Frame): Promise<void> => {
    const method = frame.method || "the frame";
    for (let attempt = 1; ; attempt++) {
      let res: Response;
      try {
        res = await request(inbox, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify(frame),
          redirect: "manual", // following one would send the frame a second time
          signal: AbortSignal.timeout(limits.sendTimeoutMs),
        });
      } catch (e) {
        if ((e as Error)?.name === "TimeoutError") {
          return fail(frame, { reason: "timeout", attempts: attempt, outcome: "unknown" }, `no answer to ${method} within ${limits.sendTimeoutMs} ms. ${UNKNOWN}`);
        }
        return fail(frame, { reason: "network", attempts: attempt, outcome: "unknown" }, `the connection failed while sending ${method}. ${UNKNOWN}`, reasonOf(e));
      }
      if (res.ok) {
        void res.body?.cancel().catch(() => {});
        return;
      }

      const { status } = res;
      // A body that is cut off or is not JSON cannot count as relay_busy.
      const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
      if (status !== 503 || body?.error !== "relay_busy") {
        if (status >= 400 && status < 500 && status !== 408) {
          return fail(frame, { reason: "rejected", status, attempts: attempt, outcome: "not_accepted" }, `the relay refused ${method} with HTTP ${status}. It was not accepted.`, hint(status));
        }
        return fail(frame, { reason: "rejected", status, attempts: attempt, outcome: "unknown" }, `the relay answered ${method} with HTTP ${status}. ${UNKNOWN}`);
      }

      let detail = "";
      if (attempt < limits.attempts) {
        const asked = retryAfterMs(res.headers.get("retry-after"));
        if (asked <= limits.retryMaxMs) {
          const wait = Math.max(asked, Math.min(limits.retryBaseMs * 2 ** (attempt - 1), limits.retryMaxMs));
          process.stderr.write(`note: the relay is busy; sending ${method} again in ${wait} ms (attempt ${attempt + 1} of ${limits.attempts}).\n`);
          await sleep(wait);
          continue;
        }
        detail = `it asked for a wait of ${asked} ms, above MCP_RETRY_MAX_MS`;
      }
      return fail(frame, { reason: "relay_busy", status, attempts: attempt, outcome: "not_accepted" }, `the relay is busy and did not accept ${method} (attempts: ${attempt}). It is safe to send it again.`, detail);
    }
  };
  const awaitId = (id: number | string, timeout = 15000): Promise<Frame | null> =>
    new Promise((resolve) => {
      const early = arrived.get(id);
      if (early) return resolve(early);
      pending.set(id, resolve);
      setTimeout(() => {
        if (pending.delete(id)) resolve(null);
      }, timeout);
    });

  // Send nothing until the receive stream is open: a relay that does not hold
  // frames for a late subscriber would drop the reply.
  const began = Date.now();
  await sleep(1000); // let the subscription register (pings host: peer_joined)
  const state = await Promise.race([open, broken, sleep(Math.max(0, limits.openTimeoutMs - 1000)).then(() => "late")]);
  if (state === "late") {
    process.stderr.write(`warning: the event stream has not opened after ${Date.now() - began} ms; sending anyway, but the reply may be missed.\n`);
  } else if (state !== "open") {
    die(`${reasonOf(state)}. Nothing was sent.`);
  }
  await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "connect.ts", version: "1" } } });
  if ((await awaitId(1)) === null) die("no response — is the session live and the host connected?");
  await post({ jsonrpc: "2.0", method: "notifications/initialized" });

  let result: Frame | null;
  if (cmd === "tools") {
    await post({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    result = await awaitId(2);
  } else if (cmd === "call") {
    const name = rest[0];
    if (!name) die("usage: connect.ts <url> call <name> ['<json-args>']");
    const args = rest[1] ? JSON.parse(rest[1]) : {};
    await post({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: args } });
    result = await awaitId(3);
  } else if (cmd === "send") {
    if (!rest[0]) die("usage: connect.ts <url> send '<jsonrpc-frame>'");
    const frame: Frame = JSON.parse(rest[0]);
    await post(frame);
    result = frame.id != null ? await awaitId(frame.id) : null;
  } else {
    die("unknown command (use tools|call|send|watch)");
  }

  console.log(result != null ? JSON.stringify(result, null, 2) : "(no response)");
  ac.abort();
  process.exit(0);
}

main().catch((e) => die(reasonOf(e)));
