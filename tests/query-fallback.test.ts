import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server, type ServerResponse } from "node:http";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AddressInfo } from "node:net";

const token = "made-up-legacy-client-credential";
const root = resolve(__dirname, "..");
const clients = ["cli", "connect.ts", "connect.py", "connect.go", "connect.sh"];
let server: Server;
let folder: string;
let base: string;
let mode = "old";
const seen: Array<{ path: string; query: boolean; header: boolean }> = [];
const streams = new Set<ServerResponse>();
const frames: unknown[] = [];

beforeAll(async () => {
  folder = mkdtempSync(join(tmpdir(), "relay-legacy-"));
  execFileSync("go", ["build", "-o", join(folder, "connect.exe"), "./connect.go"], { cwd: root, stdio: "pipe" });
  server = createServer(async (req, res) => {
    const url = new URL(req.url!, base);
    const query = url.searchParams.get("token") === token;
    const header = req.headers.authorization === `Bearer ${token}`;
    seen.push({ path: url.pathname, query, header });
    const accepted = mode === "old" || mode === "legacy-network" ? query : mode === "accepted-then-refused" ? query || header && req.method !== "POST" : false;
    if (!accepted) {
      res.writeHead(401, mode === "new" || mode === "stripped" ? { "WWW-Authenticate": "Bearer" } : {}).end();
    } else if (url.pathname.endsWith("/events")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": ready\n\n");
      streams.add(res);
      res.on("close", () => streams.delete(res));
    } else if (url.pathname.endsWith("/poll")) {
      await new Promise((done) => setTimeout(done, 10));
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ subscriber: "legacy-reader", frames: frames.splice(0) }));
    } else {
      let body = "";
      for await (const chunk of req) body += chunk;
      const frame = JSON.parse(body);
      if (mode === "legacy-network") { req.socket.destroy(); return; }
      res.writeHead(202).end();
      if (frame.id != null) {
        const reply = { jsonrpc: "2.0", id: frame.id, result: {} };
        frames.push(reply);
        for (const stream of streams) stream.write(`data: ${JSON.stringify(reply)}\n\n`);
      }
    }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 60_000);

afterAll(async () => {
  for (const stream of streams) stream.destroy();
  server?.closeAllConnections();
  if (server) await new Promise<void>((done) => server.close(() => done()));
  if (folder) rmSync(folder, { recursive: true, force: true });
});

function run(client: string, allow: boolean): Promise<{ code: number | null; text: string }> {
  const command = client === "cli" || client === "connect.ts" ? process.execPath
    : client === "connect.sh" ? process.env.GIT_BASH || "bash" : client === "connect.py" ? "python" : join(folder, "connect.exe");
  const args = client === "cli" ? ["--import", "tsx", "src/index.ts"]
    : client === "connect.ts" ? ["--import", "tsx", "connect.ts"] : client === "connect.go" ? [] : [client];
  const child = spawn(command, [...args, `${base}/share#session=legacy-session&token=${token}`, "send", '{"jsonrpc":"2.0","method":"notifications/example"}'], {
    cwd: root, env: { ...process.env, MCP_TOKEN: "", MCP_ALLOW_QUERY_FALLBACK: allow ? "1" : "0", MCP_OPEN_TIMEOUT_MS: "2000" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let text = "";
  child.stdout.on("data", (chunk) => text += chunk);
  child.stderr.on("data", (chunk) => text += chunk);
  return new Promise((done, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(new Error("legacy client did not settle")); }, 15_000);
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => { clearTimeout(timer); done({ code, text }); });
  });
}

describe("explicit query compatibility in every client", () => {
  for (const client of clients) {
    it(`${client}: legacy network failures do not disclose the query credential or address`, async () => {
      mode = "legacy-network"; seen.length = 0; frames.length = 0;
      const result = await run(client, true);
      expect(result.code).not.toBe(0);
      expect(seen.some((request) => request.query)).toBe(true);
      expect(result.text.match(/session token is now sent in the request address/g)).toHaveLength(1);
      expect(result.text).not.toContain(token);
      expect(result.text).not.toContain(base);
    }, 20_000);

    for (const allow of [false, true]) {
      it(`${client}: old relay, option ${allow ? "on" : "off"}`, async () => {
        mode = "old"; seen.length = 0; frames.length = 0;
        const result = await run(client, allow);
        expect(result.code === 0, result.text).toBe(allow);
        expect(result.text).not.toContain(token);
        expect(result.text).not.toContain(base);
        expect(seen[0].header).toBe(true);
        expect(seen[0].query).toBe(false);
        if (allow) {
          expect(seen.slice(1).every((request) => request.query && !request.header)).toBe(true);
          expect(seen.some((request) => request.path.endsWith("/inbox"))).toBe(true);
          expect(result.text.match(/session token is now sent in the request address/g)).toHaveLength(1);
          expect(result.text).toMatch(/servers and proxies may log/);
        } else {
          expect(seen).toHaveLength(1);
          expect(result.text).toContain("MCP_ALLOW_QUERY_FALLBACK");
          expect(result.text).toMatch(/expired/);
          expect(result.text).toMatch(/old/);
        }
      }, 20_000);
    }
    for (const scenario of ["new", "stripped", "accepted-then-refused"]) {
      it(`${client}: ${scenario} never downgrades even with opt-in`, async () => {
        mode = scenario; seen.length = 0; frames.length = 0;
        const result = await run(client, true);
        expect(result.code, result.text).not.toBe(0);
        expect(seen.some((request) => request.query)).toBe(false);
        expect(result.text).not.toContain("session token is now sent in the request address");
        expect(result.text).not.toContain(token);
        expect(result.text).not.toContain(base);
        expect(result.text).toContain("401");
      }, 20_000);
    }
  }
});
