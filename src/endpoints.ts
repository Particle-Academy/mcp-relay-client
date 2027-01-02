// Pure URL → relay-endpoint resolution. Kept dependency-free + side-effect-free
// so it's unit-testable without touching the network.
import { RelayClientError } from "./relay-sender.js";

export type Endpoints = { session: string; inbox: string; events: string; poll: string; headers: { authorization: string } };

export type EndpointOptions = {
  /** Explicit token; falls back to token=/key= in the URL's fragment, then its query. */
  token?: string;
  /** Relay mount path. Default "agent-relay" (the agent-integrations broker). */
  relayPath?: string;
  /** A caller-selected routing label, already resolved when using "auto". */
  clientLabel?: string;
};

/**
 * Resolve the relay POST (inbox) + SSE (events) endpoints from whatever
 * connection URL the user was handed. Two URL shapes are accepted:
 *
 *   1. Share URL:   https://host/anything#session=<id>&token=<tok>
 *                   (or ?session=<id>&token=<tok>)
 *   2. Direct path: https://host/<relayPath>/<id>[/inbox|/events|/outbox]?token=<tok>
 *
 * A value in the fragment wins over the same value in the query.
 *
 * The agent (outbound) side reads the host's frames from `events?direction=outbound`
 * and POSTs its own frames to `inbox`.
 */
export function endpoints(rawUrl: string, opts: EndpointOptions = {}): Endpoints {
  let u: URL;
  try { u = new URL(rawUrl); } catch { throw new RelayClientError("invalid relay address"); }
  if (!["http:", "https:"].includes(u.protocol) || u.username || u.password) throw new RelayClientError("invalid relay address");
  const relayPath = (opts.relayPath ?? "agent-relay").replace(/^\/|\/$/g, "");
  // The fragment first: `buildShareUrl` puts the session and token there because
  // a fragment is never sent to a server. Each value falls back to the query.
  const f = new URLSearchParams(u.hash.slice(1));
  const q = u.searchParams;
  const token = opts.token || f.get("token") || f.get("key") || q.get("token") || q.get("key") || "";

  let session = "";
  let base = "";

  const qSession = f.get("session") || q.get("session");
  if (qSession) {
    session = qSession;
    base = `${u.origin}/${relayPath}`;
  } else {
    let segs = u.pathname.split("/").filter(Boolean);
    if (segs.length && ["inbox", "events", "outbox"].includes(segs[segs.length - 1]!)) {
      segs = segs.slice(0, -1);
    }
    session = segs[segs.length - 1] ?? "";
    base = u.origin + segs.slice(0, -1).map((s) => "/" + s).join("");
  }

  if (!token) throw new RelayClientError("no token in URL and --token / MCP_TOKEN unset");
  if (!/^[A-Za-z0-9._~+\/-]+=*$/.test(token)) throw new RelayClientError("invalid relay token for a Bearer header");
  if (!session) throw new RelayClientError("could not determine session id from URL");

  const label = opts.clientLabel ? `client=${encodeURIComponent(opts.clientLabel)}` : "";
  return {
    session,
    inbox: `${base}/${session}/inbox${label ? `?${label}` : ""}`,
    events: `${base}/${session}/events?direction=outbound${label ? `&${label}` : ""}`,
    poll: `${base}/${session}/poll?direction=outbound${label ? `&${label}` : ""}`,
    headers: { authorization: `Bearer ${token}` },
  };
}
