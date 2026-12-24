import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AddressInfo } from "node:net";

/**
 * What the four single-file clients do when the relay does NOT accept a frame.
 *
 * One answer means "not accepted, send it again": HTTP 503 with the body
 * {"error":"relay_busy"}. After every other failure the frame may have been
 * delivered, and a tool call that runs twice is worse than one that is lost, so
 * those are reported and never resent.
 *
 * Each client runs as a real process against a real HTTP server. A runtime that
 * is not installed is skipped by name, never passed.
 */
const root = resolve(__dirname, "..");
const TSX = resolve(root, "node_modules/tsx/dist/cli.mjs");
const TOKEN = "SECRET-TOKEN-VALUE";

type Frame = { jsonrpc: string; id?: number | string; method?: string };
type Answer =
  | "accept"
  | "reset" // the connection drops with no answer
  | "hang" // no answer at all
  | { status: number; body?: string; headers?: Record<string, string> };
/** `nth` counts the POSTs of this method so far, from 1. */
type Script = (frame: Frame, nth: number) => Answer;

const busy = (retryAfter?: string): Answer => ({
  status: 503,
  body: '{"error":"relay_busy"}',
  headers: { "content-type": "application/json", ...(retryAfter ? { "retry-after": retryAfter } : {}) },
});

class FakeRelay {
  posts: Array<{ method: string; at: number; streamOpen: boolean }> = [];
  requests = 0;
  private sse = new Set<ServerResponse>();
  private server: Server;

  constructor(private script: Script, private events: { delayMs?: number; status?: number } = {}) {
    this.server = createServer((req, res) => void this.handle(req, res));
  }

  listen(): Promise<void> {
    return new Promise((done) => this.server.listen(0, "127.0.0.1", () => done()));
  }

  url(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/p?session=S&token=${TOKEN}`;
  }

  methods(): string[] {
    return this.posts.map((p) => p.method);
  }

  count(method: string): number {
    return this.posts.filter((p) => p.method === method).length;
  }

  private deliver(frame: Frame): void {
    if (frame.id == null) return;
    const reply = { jsonrpc: "2.0", id: frame.id, result: { answered: frame.method } };
    setTimeout(() => {
      for (const res of this.sse) res.write(`data: ${JSON.stringify(reply)}\n\n`);
    }, 10);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.requests++;
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (path.endsWith("/events")) {
      if (this.events.delayMs) await new Promise((r) => setTimeout(r, this.events.delayMs));
      if (this.events.status) return void res.writeHead(this.events.status).end();
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": open\n\n");
      this.sse.add(res);
      req.on("close", () => this.sse.delete(res));
      return;
    }
    if (req.method !== "POST") return void res.writeHead(404).end();

    let body = "";
    for await (const chunk of req) body += chunk;
    const frame = JSON.parse(body) as Frame;
    const method = frame.method ?? "";
    this.posts.push({ method, at: Date.now(), streamOpen: this.sse.size > 0 });
    const answer = this.script(frame, this.count(method));

    if (answer === "hang") return;
    if (answer === "reset") return void req.socket.destroy();
    if (answer === "accept") {
      res.writeHead(202).end();
      this.deliver(frame);
      return;
    }
    res.writeHead(answer.status, answer.headers).end(answer.body ?? "");
  }

  close(): Promise<void> {
    this.server.closeAllConnections();
    return new Promise((done) => this.server.close(() => done()));
  }
}

const has = (cmd: string, args: string[]): boolean => {
  try {
    execFileSync(cmd, args, { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

const HAS_GO = has("go", ["version"]);
const build = mkdtempSync(join(tmpdir(), "mcp-relay-client-"));
const GO_BIN = join(build, process.platform === "win32" ? "connect.exe" : "connect");

beforeAll(() => {
  if (HAS_GO) execFileSync("go", ["build", "-o", GO_BIN, "./connect.go"], { cwd: root, stdio: "pipe" });
}, 300_000);
afterAll(() => rmSync(build, { recursive: true, force: true }));

type Client = { name: string; available: boolean; argv: (args: string[]) => [string, string[]] };
const CLIENTS: Client[] = [
  {
    name: "connect.sh",
    available: has("bash", ["-c", "command -v curl"]),
    // Arguments travel in env vars: Git Bash on Windows mangles braces in argv.
    argv: (args) => ["bash", ["-c", `exec bash connect.sh ${args.map((_, i) => `"$ARG${i}"`).join(" ")}`]],
  },
  { name: "connect.py", available: has("python", ["--version"]), argv: (args) => ["python", ["connect.py", ...args]] },
  { name: "connect.ts", available: true, argv: (args) => ["node", [TSX, "connect.ts", ...args]] },
  { name: "connect.go", available: HAS_GO, argv: (args) => [GO_BIN, args] },
];

type Result = { code: number; stdout: string; stderr: string };

function run(client: Client, args: string[], env: Record<string, string>): Promise<Result> {
  const [cmd, argv] = client.argv(args);
  const passed = Object.fromEntries(args.map((a, i) => [`ARG${i}`, a]));
  return new Promise((done) => {
    execFile(
      cmd,
      argv,
      { cwd: root, timeout: 60_000, encoding: "utf8", env: { ...process.env, ...passed, ...env } },
      (err, stdout, stderr) => {
        const code = err ? (err as { code?: unknown }).code : 0;
        done({ code: typeof code === "number" ? code : -1, stdout, stderr });
      },
    );
  });
}

async function scenario(
  client: Client,
  script: Script,
  args: string[] = ["call", "probe_tool"],
  env: Record<string, string> = {},
  events: { delayMs?: number; status?: number } = {},
): Promise<{ relay: FakeRelay; out: Result }> {
  const relay = new FakeRelay(script, events);
  await relay.listen();
  try {
    return { relay, out: await run(client, [relay.url(), ...args], { MCP_RETRY_BASE_MS: "1", ...env }) };
  } finally {
    await relay.close();
  }
}

/** Only `method` fails; everything else is accepted. */
const on = (method: string, answer: (nth: number) => Answer): Script => (frame, nth) =>
  frame.method === method ? answer(nth) : "accept";

type RpcError = {
  jsonrpc: string;
  id: number | string;
  error: { code: number; message: string; data: { reason: string; method: string; status?: number; attempts: number; outcome: string } };
};

function expectRpcError(out: Result, id: number | string, data: Partial<RpcError["error"]["data"]>): void {
  let parsed: RpcError;
  try {
    parsed = JSON.parse(out.stdout) as RpcError;
  } catch {
    throw new Error(`stdout is not one JSON-RPC frame.\nstdout: ${out.stdout}\nstderr: ${out.stderr}`);
  }
  expect(parsed.jsonrpc).toBe("2.0");
  expect(parsed.id).toBe(id);
  expect(parsed.error.code).toBe(-32000);
  expect(parsed.error.data).toMatchObject(data);
  if (data.outcome === "unknown") {
    expect(parsed.error.message).toContain("unknown");
    expect(out.stderr).toContain("unknown");
  }
  expect(out.stderr).toMatch(/error:/);
  expect(out.code).toBe(1);
}

const ONCE: Array<{ name: string; answer: Answer; data: Partial<RpcError["error"]["data"]> }> = [
  { name: "HTTP 500", answer: { status: 500 }, data: { reason: "rejected", status: 500, outcome: "unknown" } },
  { name: "HTTP 502", answer: { status: 502, body: "bad gateway" }, data: { reason: "rejected", status: 502, outcome: "unknown" } },
  { name: "a proxy's HTTP 503", answer: { status: 503, body: "<h1>Unavailable</h1>", headers: { "retry-after": "0" } }, data: { reason: "rejected", status: 503, outcome: "unknown" } },
  { name: "HTTP 503 with another error", answer: { status: 503, body: '{"error":"draining"}' }, data: { reason: "rejected", status: 503, outcome: "unknown" } },
  { name: "HTTP 503 with relay_busy nested deeper", answer: { status: 503, body: '{"upstream":{"error":"relay_busy"}}' }, data: { reason: "rejected", status: 503, outcome: "unknown" } },
  { name: "HTTP 500 with a relay_busy body", answer: { status: 500, body: '{"error":"relay_busy"}' }, data: { reason: "rejected", status: 500, outcome: "unknown" } },
  { name: "HTTP 401", answer: { status: 401 }, data: { reason: "rejected", status: 401, outcome: "not_accepted" } },
  { name: "HTTP 404", answer: { status: 404 }, data: { reason: "rejected", status: 404, outcome: "not_accepted" } },
  { name: "HTTP 307", answer: { status: 307, headers: { location: "/agent-relay/S/inbox?token=x" } }, data: { reason: "rejected", status: 307, outcome: "unknown" } },
  { name: "a dropped connection", answer: "reset", data: { reason: "network", outcome: "unknown" } },
  { name: "a timeout", answer: "hang", data: { reason: "timeout", outcome: "unknown" } },
];

for (const client of CLIENTS) {
  describe.skipIf(!client.available).concurrent(client.name, () => {
    it("resends after relay_busy, no sooner than Retry-After", async () => {
      const { relay, out } = await scenario(client, on("tools/call", (n) => (n <= 2 ? busy("1") : "accept")));

      expect(relay.count("tools/call"), out.stderr).toBe(3);
      const at = relay.posts.filter((p) => p.method === "tools/call").map((p) => p.at);
      expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(950);
      expect(at[2]! - at[1]!).toBeGreaterThanOrEqual(950);
      expect(JSON.parse(out.stdout).result.answered).toBe("tools/call");
      expect(out.code).toBe(0);
    }, 60_000);

    it("backs off on its own when there is no Retry-After", async () => {
      const { relay, out } = await scenario(client, on("tools/call", (n) => (n <= 2 ? busy() : "accept")), undefined, {
        MCP_RETRY_BASE_MS: "300",
      });

      const at = relay.posts.filter((p) => p.method === "tools/call").map((p) => p.at);
      expect(at, out.stderr).toHaveLength(3);
      expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(280);
      expect(at[2]! - at[1]!).toBeGreaterThanOrEqual(580);
    }, 60_000);

    it("reads Retry-After as an HTTP date too", async () => {
      const { relay, out } = await scenario(
        client,
        on("tools/call", (n) => (n === 1 ? busy(new Date(Date.now() + 3000).toUTCString()) : "accept")),
      );

      const at = relay.posts.filter((p) => p.method === "tools/call").map((p) => p.at);
      expect(at, out.stderr).toHaveLength(2);
      // The date has one-second resolution, and so does connect.sh's clock.
      expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(900);
    }, 60_000);

    it("keeps the order: nothing is sent while an earlier frame is still busy", async () => {
      const { relay, out } = await scenario(client, (_f, nth) => (nth === 1 ? busy() : "accept"), ["tools"]);

      expect(relay.methods(), out.stderr).toEqual([
        "initialize",
        "initialize",
        "notifications/initialized",
        "notifications/initialized",
        "tools/list",
        "tools/list",
      ]);
      expect(out.code).toBe(0);
    }, 60_000);

    it("gives up after 5 attempts and says the frame was not accepted", async () => {
      const { relay, out } = await scenario(client, on("tools/call", () => busy()));

      expect(relay.count("tools/call")).toBe(5);
      expectRpcError(out, 3, { reason: "relay_busy", method: "tools/call", status: 503, attempts: 5, outcome: "not_accepted" });
      expect(out.stderr).toMatch(/busy/);
    }, 60_000);

    it("takes the number of attempts from MCP_SEND_ATTEMPTS", async () => {
      const { relay, out } = await scenario(client, on("tools/call", () => busy()), undefined, { MCP_SEND_ATTEMPTS: "2" });

      expect(relay.count("tools/call")).toBe(2);
      expectRpcError(out, 3, { reason: "relay_busy", attempts: 2, outcome: "not_accepted" });
    }, 60_000);

    it("does not resend early when Retry-After is above MCP_RETRY_MAX_MS", async () => {
      const { relay, out } = await scenario(client, on("tools/call", () => busy("2")), undefined, { MCP_RETRY_MAX_MS: "1000" });

      expect(relay.count("tools/call")).toBe(1);
      expectRpcError(out, 3, { reason: "relay_busy", attempts: 1, outcome: "not_accepted" });
    }, 60_000);

    for (const c of ONCE) {
      it(`reports ${c.name} and never resends`, async () => {
        const { relay, out } = await scenario(client, on("tools/call", () => c.answer), undefined, {
          MCP_SEND_TIMEOUT_MS: "1500",
        });

        expect(relay.count("tools/call"), out.stderr).toBe(1);
        expectRpcError(out, 3, { method: "tools/call", attempts: 1, ...c.data });
        expect(out.stdout + out.stderr).not.toContain(TOKEN);
      }, 60_000);
    }

    it("never resends once a retry ends in a failure of unknown outcome", async () => {
      const { relay, out } = await scenario(client, on("tools/call", (n) => (n === 1 ? busy() : "reset")));

      expect(relay.count("tools/call")).toBe(2);
      expectRpcError(out, 3, { reason: "network", attempts: 2, outcome: "unknown" });
    }, 60_000);

    it("reports a failed notification on stderr only, and sends nothing after it", async () => {
      const { relay, out } = await scenario(client, on("notifications/initialized", () => ({ status: 500 })));

      expect(relay.methods()).toEqual(["initialize", "notifications/initialized"]);
      expect(out.stdout).toBe("");
      expect(out.stderr).toMatch(/error:.*notifications\/initialized/);
      expect(out.code).toBe(1);
    }, 60_000);

    it("answers a raw frame under its own id, string ids included", async () => {
      const frame = '{"jsonrpc":"2.0","id":"req-a","method":"x/y","params":{"id":42}}';
      const { relay, out } = await scenario(client, on("x/y", () => ({ status: 500 })), ["send", frame]);

      expect(relay.count("x/y")).toBe(1);
      expectRpcError(out, "req-a", { method: "x/y", status: 500, outcome: "unknown" });
    }, 60_000);

    it("waits for a string id's reply", async () => {
      const frame = '{"jsonrpc":"2.0","id":"req-a","method":"x/y","params":{"id":42}}';
      const { out } = await scenario(client, () => "accept", ["send", frame]);

      expect(JSON.parse(out.stdout)).toMatchObject({ id: "req-a", result: { answered: "x/y" } });
    }, 60_000);

    it("sends nothing until the receive stream is open", async () => {
      const { relay, out } = await scenario(client, () => "accept", undefined, {}, { delayMs: 2500 });

      expect(relay.posts[0]?.streamOpen, out.stderr).toBe(true);
      expect(out.code, out.stderr).toBe(0);
    }, 60_000);

    it("sends nothing when the receive stream is refused", async () => {
      const { relay, out } = await scenario(client, () => "accept", undefined, {}, { status: 401 });

      expect(relay.posts).toEqual([]);
      expect(out.stderr).toMatch(/error:.*401/);
      expect(out.code).toBe(1);
    }, 60_000);

    it("sends anyway once MCP_OPEN_TIMEOUT_MS has passed, and says so", async () => {
      const { relay, out } = await scenario(client, () => ({ status: 500 }), undefined, { MCP_OPEN_TIMEOUT_MS: "1200" }, { delayMs: 8000 });

      expect(relay.count("initialize")).toBe(1);
      expect(out.stderr).toMatch(/has not opened/);
    }, 60_000);

    it("refuses a setting that is not a number before touching the network", async () => {
      const { relay, out } = await scenario(client, () => "accept", undefined, { MCP_SEND_ATTEMPTS: "lots" });

      expect(relay.requests).toBe(0);
      expect(out.stderr).toContain("MCP_SEND_ATTEMPTS");
      expect(out.code).not.toBe(0);
    }, 60_000);
  });
}
