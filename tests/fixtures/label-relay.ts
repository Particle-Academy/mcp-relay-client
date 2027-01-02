import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createSecureServer } from "node:https";
import type { AddressInfo } from "node:net";
export const token = "example_relay_token_123456789";

type Seen = { method: string; path: string; label: string; subscriber: string; authorization: string | undefined; tokenInQuery: boolean };
type Frame = { jsonrpc: string; method?: string; id?: number; result?: unknown };
export type Policy = { strict?: "subscribe" | "send" | "always"; queryOnly?: boolean; breakPoll?: boolean; noPoll?: boolean; breakEvents?: boolean; pollReply?: "network" | { status: number; body: string; afterFirst?: boolean }; refusal?: { status: number; body: string } };
export class Relay {
  readonly seen: Seen[] = [];
  readonly accepted: string[] = [];
  refused = 0;
  private dropped = false;
  private readonly streams = new Map<ServerResponse, string>();
  private readonly polls = new Map<string, { label: string; frames: Frame[] }>();
  private readonly server: ReturnType<typeof createServer> | ReturnType<typeof createSecureServer>;
  constructor(private readonly policy: Policy = {}, private readonly tls?: { key: string; cert: string }) {
    const handle = (req: IncomingMessage, res: ServerResponse) => void this.handle(req, res);
    this.server = tls ? createSecureServer(tls, handle) : createServer(handle);
  }
  async listen() { await new Promise<void>((done) => this.server.listen(0, "127.0.0.1", done)); }
  url() { return `${this.tls ? "https" : "http"}://127.0.0.1:${(this.server.address() as AddressInfo).port}/share#session=example-session&token=${token}`; }
  async close() { this.server.closeAllConnections(); await new Promise<void>((done) => this.server.close(() => done())); }
  private async handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const receive = url.pathname.endsWith("/events") || url.pathname.endsWith("/poll");
    const label = url.searchParams.get("client") ?? "";
    let frame: Frame | undefined;
    if (!receive) { let body = ""; for await (const chunk of req) body += chunk; frame = JSON.parse(body) as Frame; }
    this.seen.push({ method: receive ? "receive" : frame?.method ?? "", path: url.pathname, label, subscriber: url.searchParams.get("subscriber") ?? "", authorization: req.headers.authorization, tokenInQuery: url.searchParams.has("token") });
    if (url.pathname.endsWith("/poll")) {
      if (this.policy.noPoll) { res.writeHead(404, { "content-type": "application/json" }).end('{"error":"not_found"}'); return; }
      if (this.policy.pollReply === "network") { req.socket.destroy(); return; }
      if (this.policy.pollReply && (!this.policy.pollReply.afterFirst || this.seen.filter((request) => request.path.endsWith("/poll")).length > 1)) {
        res.writeHead(this.policy.pollReply.status, { "content-type": "application/json" }).end(this.policy.pollReply.body); return;
      }
    }
    if (this.policy.queryOnly && url.searchParams.get("token") !== token) { res.writeHead(401).end(); return; }
    const refusal = this.policy.refusal ?? { status: 400, body: '{"error":"client_label_required","message":"Add a client label"}' };
    if (this.policy.strict === "always" || this.policy.refusal || (!label && (this.policy.strict === "subscribe" || (!receive && this.policy.strict === "send")))) {
      this.refused++; res.writeHead(refusal.status, { "content-type": "application/json" }).end(refusal.body); return;
    }
    if (receive && url.pathname.endsWith("/events")) {
      res.writeHead(200, { "content-type": "text/event-stream" }); res.write(": open\n\n"); this.streams.set(res, label);
      if (this.policy.breakEvents && !this.dropped) { this.dropped = true; setTimeout(() => res.end(), 10); }
      req.on("close", () => this.streams.delete(res)); return;
    }
    if (receive) {
      if (this.policy.breakPoll && url.searchParams.has("subscriber") && !this.dropped) { this.dropped = true; res.writeHead(503).end(); return; }
      let subscriber = url.searchParams.get("subscriber") ?? "";
      if (subscriber && this.polls.get(subscriber)?.label !== label) { res.writeHead(403).end('{"error":"client_label_mismatch"}'); return; }
      if (!subscriber) { subscriber = `subscriber-${this.polls.size}`; this.polls.set(subscriber, { label, frames: [] }); }
      const poll = this.polls.get(subscriber)!;
      for (let i = 0; i < 20 && !poll.frames.length && url.searchParams.get("wait") !== "0"; i++) await new Promise((done) => setTimeout(done, 5));
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ subscriber, frames: poll.frames.splice(0) })); return;
    }
    this.accepted.push(frame?.method ?? ""); res.writeHead(202).end();
    if (frame?.id === undefined) return;
    const reply: Frame = { jsonrpc: "2.0", id: frame.id, result: frame.method === "tools/list" ? { tools: [{ name: "example_tool" }] } : { protocolVersion: "2025-11-25", capabilities: {}, serverInfo: { name: "example", version: "1" } } };
    setTimeout(() => {
      for (const [stream, owner] of this.streams) if (owner === label) stream.write(`data: ${JSON.stringify(reply)}\n\n`);
      for (const poll of this.polls.values()) if (poll.label === label) poll.frames.push(reply);
    }, 5);
  }
}
