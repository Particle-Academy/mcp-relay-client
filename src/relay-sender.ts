// The one place the CLI and the stdio bridge POST a frame to the relay.
//
// This sender repeats frames only after HTTP 503 {"error":"relay_busy"}, the
// answer that means it was not accepted. After anything else it may have been
// delivered, and a tool call that runs twice is worse than one that is lost.
// The label transport can separately negotiate client_label_required once;
// that fixed refusal proves the original send was never queued.
//
// connect.sh, .py, .ts and .go do the same thing by hand; tests/relay-busy.test.ts
// holds all five to it.

export type Frame = {
  jsonrpc: string;
  id?: number | string | null;
  method?: string;
  result?: unknown;
  error?: unknown;
  params?: unknown;
};

/** A diagnostic assembled locally without an address or credential. */
export class RelayClientError extends Error {}

/** Every limit: its env var (the flag is derived from it), default and smallest value. */
const SETTINGS = {
  attempts: ["MCP_SEND_ATTEMPTS", 5, 1],
  retryBaseMs: ["MCP_RETRY_BASE_MS", 500, 0],
  retryMaxMs: ["MCP_RETRY_MAX_MS", 10_000, 0],
  sendTimeoutMs: ["MCP_SEND_TIMEOUT_MS", 30_000, 1],
  openTimeoutMs: ["MCP_OPEN_TIMEOUT_MS", 10_000, 0],
  queue: ["MCP_SEND_QUEUE", 1000, 0],
} as const;

export type Limits = Record<keyof typeof SETTINGS, number>;

/** MCP_SEND_ATTEMPTS -> --send-attempts */
const flagOf = (env: string): string => "--" + env.slice(4).toLowerCase().replaceAll("_", "-");

/** Flag -> env var, for the argument parser. */
export const LIMIT_FLAGS = new Map(Object.values(SETTINGS).map(([env]) => [flagOf(env), env as string]));

/** Read the limits, by env var name. Throws naming the setting that is not usable. */
export function readLimits(values: Record<string, string | undefined>): Limits {
  const read = ([env, fallback, smallest]: readonly [string, number, number]): number => {
    const raw = values[env] || String(fallback);
    if (!/^[0-9]{1,9}$/.test(raw) || Number(raw) < smallest) {
      throw new RelayClientError(`${env} (${flagOf(env)}) must be a whole number from ${smallest} to 999999999`);
    }
    return Number(raw);
  };
  return Object.fromEntries(Object.entries(SETTINGS).map(([key, spec]) => [key, read(spec)])) as Limits;
}

export type Failure = {
  reason: "relay_busy" | "rejected" | "network" | "timeout" | "queue_full" | "not_connected";
  status?: number;
  /** How many times the frame was sent. */
  attempts: number;
  /** `not_accepted` is certain. After `unknown`, the frame may have been delivered. */
  outcome: "unknown" | "not_accepted";
  message: string;
  /** For a person, on stderr only. */
  detail?: string;
};

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export const methodOf = (frame: Frame | Frame[]): string =>
  Array.isArray(frame) ? "a batch" : typeof frame?.method === "string" ? frame.method : "the frame";

/** What a status usually means, for a person. */
export function hint(status: number): string {
  if (status === 401) return "the relay rejected the token; the session link may have expired, or the relay may be too old. Legacy relays need MCP_ALLOW_QUERY_FALLBACK=1; it cannot override a Bearer challenge or prior header acceptance";
  if (status === 403) return "the relay rejected the token; the session link may have expired";
  if (status === 404) return "the relay answered not found; check the relay path and session id";
  return "";
}

/** fetch() reports most failures as a bare "fetch failed", with the reason in `cause`. */
export function reasonOf(e: unknown): string {
  const refusal = e instanceof Error && /^(refused the receive leg|the relay refused the event stream) \(HTTP ([0-9]{3})\)/.exec(e.message);
  if (refusal) return `${refusal[1]} (HTTP ${refusal[2]}) ${hint(Number(refusal[2]))}`.trim();
  const cause = (e as { cause?: { code?: string } } | undefined)?.cause;
  return typeof cause?.code === "string" && /^E[A-Z0-9_]{1,40}$/.test(cause.code)
    ? cause.code : "network request failed";
}

/** The wait a Retry-After header asks for, in ms; 0 when there is none we can read. */
function retryAfterMs(value: string | null): number {
  const v = (value ?? "").trim();
  if (/^[0-9]+$/.test(v)) return Number(v) * 1000;
  const at = v.endsWith("GMT") ? Date.parse(v) : NaN;
  return Number.isNaN(at) ? 0 : Math.max(0, at - Date.now());
}

const UNKNOWN = "Whether it was accepted is unknown, so it was not sent again.";

/**
 * Send one frame. Resolves to null once the relay has accepted it, or to why it
 * did not get through; it never rejects. Await it before sending the next one:
 * that is what keeps the order.
 */
export async function sendFrame(
  inbox: string,
  frame: Frame | Frame[],
  limits: Limits,
  /** Called before each wait. */
  note: (message: string) => void,
  /** Checked after each wait: true means the frame is no longer wanted. */
  cancelled: () => boolean = () => false,
  headers: Record<string, string> = {},
  request: typeof fetch = fetch,
): Promise<Failure | null> {
  const method = methodOf(frame);
  for (let attempts = 1; ; attempts++) {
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
      if ((e as Error | undefined)?.name === "TimeoutError") {
        return { reason: "timeout", attempts, outcome: "unknown", message: `no answer to ${method} within ${limits.sendTimeoutMs} ms. ${UNKNOWN}` };
      }
      return { reason: "network", attempts, outcome: "unknown", message: `the connection failed while sending ${method}. ${UNKNOWN}`, detail: reasonOf(e) };
    }
    if (res.ok) {
      void res.body?.cancel().catch(() => {});
      return null;
    }

    const { status } = res;
    // A body that is cut off or is not JSON cannot count as relay_busy.
    const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
    if (status !== 503 || body?.error !== "relay_busy") {
      if (status >= 400 && status < 500 && status !== 408) {
        return { reason: "rejected", status, attempts, outcome: "not_accepted", message: `the relay refused ${method} with HTTP ${status}. It was not accepted.`, detail: hint(status) };
      }
      return { reason: "rejected", status, attempts, outcome: "unknown", message: `the relay answered ${method} with HTTP ${status}. ${UNKNOWN}` };
    }

    const busy: Failure = { reason: "relay_busy", status, attempts, outcome: "not_accepted", message: `the relay is busy and did not accept ${method} (attempts: ${attempts}). It is safe to send it again.` };
    if (attempts >= limits.attempts) return busy;
    const asked = retryAfterMs(res.headers.get("retry-after"));
    if (asked > limits.retryMaxMs) return { ...busy, detail: `it asked for a wait of ${asked} ms, above MCP_RETRY_MAX_MS` };
    const wait = Math.max(asked, Math.min(limits.retryBaseMs * 2 ** (attempts - 1), limits.retryMaxMs));
    note(`the relay is busy; sending ${method} again in ${wait} ms (attempt ${attempts + 1} of ${limits.attempts}).`);
    await sleep(wait);
    if (cancelled()) return busy;
  }
}

/** The requests in a frame or batch: what the sender is owed an answer to. */
export const requestsOf = (frame: Frame | Frame[]): Frame[] =>
  (Array.isArray(frame) ? frame : [frame]).filter((f) => f?.id != null && typeof f.method === "string");

/** The JSON-RPC error for a request that did not get through. */
export function errorFor(request: Frame, failure: Failure): Frame {
  const { message, reason, status, attempts, outcome } = failure;
  return {
    jsonrpc: "2.0",
    id: request.id,
    error: { code: -32000, message, data: { reason, method: request.method, status, attempts, outcome } },
  };
}
