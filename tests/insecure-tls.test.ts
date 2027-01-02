import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Relay, token } from "./fixtures/label-relay.js";

const root = resolve(__dirname, "..");
const scratch = mkdtempSync(join(tmpdir(), "relay-tls-"));
const tsx = join(root, "node_modules/tsx/dist/cli.mjs");
const bash = process.env.GIT_BASH || "bash";
const go = join(scratch, process.platform === "win32" ? "connect.exe" : "connect");
let tls: { key: string; cert: string };
beforeAll(() => {
  const openssl = process.env.OPENSSL || "openssl";
  const key = join(scratch, "key.pem"), cert = join(scratch, "cert.pem");
  execFileSync(openssl, ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=example.invalid", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "pipe" });
  tls = { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
  execFileSync("go", ["build", "-o", go, "./connect.go"], { cwd: root, stdio: "pipe" });
}, 120_000);
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const clients = [
  { name: "CLI", command: process.execPath, args: [tsx, "src/index.ts"] },
  { name: "TypeScript", command: process.execPath, args: [tsx, "connect.ts"] },
  { name: "Python", command: "python", args: ["connect.py"] },
  { name: "Go", command: go, args: [] },
  { name: "Bash", command: bash, args: ["-c", 'exec bash connect.sh "$TLS_URL" tools'] },
];
type Client = (typeof clients)[number];
async function scenario(client: Client, value: string, flag = false) {
  const relay = new Relay({}, tls); await relay.listen();
  try {
    const args = client.name === "Bash" ? client.args : [...client.args, relay.url(), "tools", ...(flag ? ["--insecure"] : [])];
    const result = await new Promise<{ code: unknown; stdout: string; stderr: string }>((done) => execFile(client.command, args, {
      cwd: root, timeout: 20_000, encoding: "utf8", env: { ...process.env, MCP_INSECURE: value, NODE_TLS_REJECT_UNAUTHORIZED: "1", MCP_CLIENT_LABEL: "", MCP_ALLOW_QUERY_FALLBACK: "", TLS_URL: relay.url(), MCP_OPEN_TIMEOUT_MS: "1000", MCP_SEND_TIMEOUT_MS: "2000" },
    }, (error, stdout, stderr) => done({ code: error ? error.code ?? error.signal ?? "failed" : 0, stdout, stderr })));
    expect(result.stderr).not.toContain(token);
    return { ...result, accepted: [...relay.accepted], seen: [...relay.seen] };
  } finally { await relay.close(); }
}
function warns(stderr: string) { return stderr.split("\n").filter((line) => line.includes("MCP_INSECURE")); }
for (const client of clients) describe(client.name, () => {
  it.each(["", " \t\r\n\v\f", "0", " false ", "NO", "off"])("treats %j as off and refuses the untrusted certificate", async (value) => {
    const result = await scenario(client, value);
    expect(result.code).not.toBe(0); expect(result.seen).toEqual([]); expect(result.accepted).toEqual([]); expect(warns(result.stderr)).toEqual([]);
  }, 30000);
  it.each(["1", "true", "yes", "on", " TrUe ", "\tYeS\r\n\v\f"])("accepts %j explicitly for a self-signed development relay", async (value) => {
    const result = await scenario(client, value);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).result.tools).toEqual([{ name: "example_tool" }]);
    expect(result.accepted).toEqual(["initialize", "notifications/initialized", "tools/list"]); expect(warns(result.stderr)).toEqual([]);
  }, 30000);
  it.each(["2", "tru", "yes please", "yes\nno", "\u00a0true\u00a0", "\ufeff1"])("warns once for unknown value %j and keeps verification on", async (value) => {
    const result = await scenario(client, value);
    expect(result.code).not.toBe(0); expect(result.seen).toEqual([]); expect(result.accepted).toEqual([]);
    expect(warns(result.stderr)).toHaveLength(1); expect(warns(result.stderr)[0]).toMatch(/1.*true.*yes.*on/);
  }, 30000);
});
it("the explicit CLI flag still overrides an off environment value", async () => {
  const result = await scenario(clients[0]!, "0", true);
  expect(result.code, result.stderr).toBe(0); expect(JSON.parse(result.stdout).result.tools).toEqual([{ name: "example_tool" }]);
});
