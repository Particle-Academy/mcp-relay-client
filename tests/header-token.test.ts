import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server, type ServerResponse } from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import type { AddressInfo } from "node:net";
import { endpoints } from "../src/endpoints";
import { reasonOf } from "../src/relay-sender";

const TOKEN = "made-up-relay-header-token";
const root = resolve(__dirname, "..");
const bash = process.env.GIT_BASH || "bash";
let server: Server;
let base: string;
let folder: string;
const seen: Array<{ address: string; authorization?: string }> = [];
const streams = new Set<ServerResponse>();
const frames: unknown[] = [];
const clients = ["cli", "connect.sh", "connect.py", "connect.ts", "connect.go"];

beforeAll(async () => {
  folder = mkdtempSync(join(tmpdir(), "relay-header-"));
  execFileSync("go", ["build", "-o", join(folder, "connect.exe"), "./connect.go"], { cwd: root, stdio: "pipe" });
  server = createServer(async (req, res) => {
    seen.push({ address: req.url ?? "", authorization: req.headers.authorization });
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      res.writeHead(401, { "WWW-Authenticate": "Bearer" }).end();
    } else if (req.url?.includes("/events")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": open\n\n");
      streams.add(res);
      res.on("close", () => streams.delete(res));
    } else if (req.url?.includes("/poll")) {
      await new Promise((done) => setTimeout(done, 10));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ subscriber: "header-reader", frames: frames.splice(0) }));
    } else {
      let body = "";
      for await (const part of req) body += part;
      const frame = JSON.parse(body);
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
  server?.closeAllConnections();
  if (server) await new Promise<void>((done) => server.close(() => done()));
  if (folder) rmSync(folder, { recursive: true, force: true });
});

function run(client: string, token = TOKEN, addressBase = base, extraEnv: NodeJS.ProcessEnv = {}): Promise<{ code: number | null; text: string }> {
  const url = `${addressBase}/share#session=header-session&token=${token}`;
  const command = client === "cli" || client === "connect.ts" ? process.execPath
    : client === "connect.sh" ? bash : client === "connect.py" ? "python" : join(folder, "connect.exe");
  const file = client === "cli" ? ["--import", "tsx", "src/index.ts"]
    : client === "connect.ts" ? ["--import", "tsx", "connect.ts"]
      : client === "connect.go" ? [] : [client];
  const child = spawn(command, [...file, url, "send", '{"jsonrpc":"2.0","method":"notifications/example"}'], {
    cwd: root,
    env: { ...process.env, MCP_TOKEN: "", MCP_OPEN_TIMEOUT_MS: "2000", ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let text = "";
  child.stdout.on("data", (chunk) => text += chunk);
  child.stderr.on("data", (chunk) => text += chunk);
  return new Promise((done, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(new Error("client did not settle")); }, 15_000);
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => { clearTimeout(timer); done({ code, text }); });
  });
}

describe("header credentials", () => {
  for (const client of ["connect.go", "connect.py", "connect.sh"]) {
    it(`${client}: connection failures retain a useful cause without the address or token`, async () => {
      const closed = createServer();
      await new Promise<void>((done) => closed.listen(0, "127.0.0.1", done));
      const address = `http://127.0.0.1:${(closed.address() as AddressInfo).port}`;
      await new Promise<void>((done) => closed.close(() => done()));
      const result = await run(client, TOKEN, address);
      expect(result.code).not.toBe(0);
      expect(result.text).toMatch(/refused|could not connect|curl exit 7/i);
      expect(result.text).not.toContain(TOKEN);
      expect(result.text).not.toContain(address);
    }, 20_000);
  }

  it("connect.sh keeps the Bearer value out of curl's process arguments", async () => {
    const bin = join(folder, "bin");
    mkdirSync(bin);
    const trace = join(folder, "curl-args").replaceAll("\\", "/");
    const headers = join(folder, "curl-headers").replaceAll("\\", "/");
    writeFileSync(join(bin, "curl"), readFileSync(join(root, "tests/fixtures/curl-argv.sh")), { mode: 0o755 });
    const bashEnv = join(folder, "curl-path.sh").replaceAll("\\", "/");
    writeFileSync(bashEnv, 'PATH="$RELAY_CURL_BIN:$PATH"\nexport PATH\n');
    const shellBin = bin.replaceAll("\\", "/").replace(/^([A-Za-z]):/, (_drive, letter: string) => "/" + letter.toLowerCase());
    const realCurl = execFileSync(bash, ["-c", "command -v curl"], { encoding: "utf8" }).trim();
    const result = await run("connect.sh", TOKEN, base, {
      PATH: bin + delimiter + process.env.PATH, REAL_CURL: realCurl,
      BASH_ENV: bashEnv, RELAY_CURL_BIN: shellBin, RELAY_CURL_ARGS: trace, RELAY_CURL_HEADERS: headers,
    });
    expect(result.code, result.text).toBe(0);
    const args = readFileSync(trace, "utf8");
    expect(args).not.toContain(TOKEN);
    expect(args).toMatch(/@[^\r\n]+/);
    expect(readFileSync(headers, "utf8")).toContain(`Authorization: Bearer ${TOKEN}`);
  }, 20_000);

  it("keeps fragment parsing while returning token-free addresses and separate headers", () => {
    const result = endpoints("https://example.test/share#session=header-session&token=a%2Fb%2Bc");
    for (const address of [result.inbox, result.events, result.poll]) {
      expect(new URL(address).searchParams.has("token")).toBe(false);
      expect(address).not.toContain("a%2Fb%2Bc");
    }
    expect(result).toHaveProperty("headers.authorization", "Bearer a/b+c");
  });

  it("does not forward arbitrary network error text containing the credential or full address", () => {
    const detail = reasonOf(new Error(`failed ${TOKEN} ${base}/private-address`));
    expect(detail).not.toContain(TOKEN);
    expect(detail).not.toContain(base);
  });

  for (const client of clients) {
    it(`${client}: a fragment link uses the header on every network request`, async () => {
      seen.length = 0;
      frames.length = 0;
      const result = await run(client);
      expect(result.code, result.text).toBe(0);
      expect(seen.some((request) => request.address.includes("/inbox"))).toBe(true);
      expect(seen.every((request) => request.authorization === `Bearer ${TOKEN}`)).toBe(true);
      expect(seen.every((request) => !request.address.includes(TOKEN) && !request.address.includes("token="))).toBe(true);
    }, 20_000);
    it(`${client}: a wrong header token is refused once without query fallback or secret diagnostics`, async () => {
      seen.length = 0;
      frames.length = 0;
      const wrong = "made-up-wrong-credential";
      const result = await run(client, wrong);
      expect(result.code).not.toBe(0);
      expect(result.text).toContain("401");
      expect(result.text).not.toContain(wrong);
      expect(result.text).not.toContain(base);
      expect(seen).toHaveLength(1);
      expect(seen[0].authorization).toBe(`Bearer ${wrong}`);
      expect(seen[0].address).not.toContain("token=");
    }, 20_000);
  }
});
