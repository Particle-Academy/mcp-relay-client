import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Relay, token, type Policy } from "./fixtures/label-relay.js";

const root = resolve(__dirname, "..");
const tsx = resolve(root, "node_modules/tsx/dist/cli.mjs");
const bash = process.env.GIT_BASH || "bash";
const available = (command: string, args: string[]) => {
  try { execFileSync(command, args, { stdio: "ignore" }); return true; } catch { return false; }
};
const hasGo = available("go", ["version"]);
const build = mkdtempSync(join(tmpdir(), "relay-label-"));
const go = join(build, process.platform === "win32" ? "connect.exe" : "connect");
beforeAll(() => { if (hasGo) execFileSync("go", ["build", "-o", go, "./connect.go"], { cwd: root, stdio: "pipe" }); }, 120_000);
afterAll(() => rmSync(build, { recursive: true, force: true }));

type Client = { name: string; available: boolean; command: string; args: string[] };
const clients: Client[] = [
  { name: "Bash", available: available(bash, ["-c", "command -v curl"]), command: bash, args: ["-c", 'exec bash connect.sh "$LABEL_URL" tools'] },
  { name: "Python", available: available("python", ["--version"]), command: "python", args: ["connect.py"] },
  { name: "TypeScript", available: true, command: process.execPath, args: [tsx, "connect.ts"] },
  { name: "Go", available: hasGo, command: go, args: [] },
  { name: "CLI", available: true, command: process.execPath, args: [tsx, "src/index.ts"] },
];
type Result = { code: number | string | undefined; stdout: string; stderr: string };
async function scenario(client: Client, policy: Policy, label = "", extra: Record<string, string> = {}) {
  const relay = new Relay(policy); await relay.listen();
  const url = relay.url();
  try {
    const out = await new Promise<Result>((done) => execFile(client.command, client.name === "Bash" ? client.args : [...client.args, url, "tools"], {
      cwd: root, timeout: 20_000, encoding: "utf8", env: { ...process.env, MCP_CLIENT_LABEL: label, LABEL_URL: url, MCP_OPEN_TIMEOUT_MS: "3000", MCP_SEND_TIMEOUT_MS: "3000", ...extra },
    }, (error, stdout, stderr) => done({ code: error ? error.code : 0, stdout, stderr })));
    return { relay, out };
  } finally { await relay.close(); }
}
function success(result: Awaited<ReturnType<typeof scenario>>) {
  expect(result.out.code, result.out.stderr).toBe(0);
  expect(JSON.parse(result.out.stdout).result.tools).toEqual([{ name: "example_tool" }]);
  expect(result.relay.accepted).toEqual(["initialize", "notifications/initialized", "tools/list"]);
  expect(result.relay.seen.every((request) => request.authorization === `Bearer ${token}` && !request.tokenInQuery)).toBe(true);
}

for (const client of clients) describe.skipIf(!client.available)(client.name, () => {
  it("keeps no label by default for released relay compatibility", async () => {
    const result = await scenario(client, {}); success(result); expect(result.relay.seen.every((request) => request.label === "")).toBe(true);
  }, 30_000);
  it("uses the manual label on every send and receive", async () => {
    const result = await scenario(client, {}, "worker +/&="); success(result); expect(result.relay.seen.every((request) => request.label === "worker +/&=")).toBe(true);
  }, 30_000);
  it("creates one random auto label for this process", async () => {
    const result = await scenario(client, {}, "auto"); success(result); const labels = new Set(result.relay.seen.map((request) => request.label));
    expect(labels.size).toBe(1); expect([...labels][0]).toMatch(/^client-[a-f0-9]{32}$/);
  }, 30_000);
  it("keeps explicit query compatibility when the maintenance relay also requires a label", async () => {
    const { relay, out } = await scenario(client, { queryOnly: true, strict: "subscribe" }, client.name === "Bash" ? "auto" : "", { MCP_ALLOW_QUERY_FALLBACK: "1" });
    expect(out.code, out.stderr).toBe(0); expect(JSON.parse(out.stdout).result.tools).toEqual([{ name: "example_tool" }]);
    expect(relay.accepted).toEqual(["initialize", "notifications/initialized", "tools/list"]);
    expect(relay.seen[0]?.tokenInQuery).toBe(false); expect(relay.seen.slice(1).every((request) => request.tokenInQuery && !request.authorization)).toBe(true);
    expect(new Set(relay.seen.filter((request) => request.label).map((request) => request.label)).size).toBe(1);
  }, 30_000);
  it.each(["subscribe", "send"] as const)(client.name === "Bash" ? "reports the strict code on %s without a parser dependency or a resend" : "negotiates the exact strict code on %s once, reconnecting before any accepted call", async (strict) => {
    const result = await scenario(client, { strict });
    if (client.name === "Bash") {
      expect(result.out.code).not.toBe(0); expect(result.relay.refused).toBe(1); expect(result.relay.accepted).toEqual([]);
      expect(result.out.stderr).toContain("MCP_CLIENT_LABEL=auto"); return;
    }
    success(result); expect(result.relay.refused).toBe(1);
    const labels = result.relay.seen.filter((request) => request.label).map((request) => request.label);
    expect(new Set(labels).size).toBe(1); expect(labels[0]).toMatch(/^client-[a-f0-9]{32}$/);
    const firstLabelledReceive = result.relay.seen.findIndex((request) => request.method === "receive" && request.label !== "");
    const acceptedInitialize = result.relay.seen.findIndex((request) => request.method === "initialize" && request.label !== "");
    expect(firstLabelledReceive).toBeGreaterThanOrEqual(0); expect(acceptedInitialize).toBeGreaterThan(firstLabelledReceive);
  }, 30_000);
  it("does not negotiate again when the new label is refused too", async () => {
    const { relay, out } = await scenario(client, { strict: "always" }); expect(out.code).not.toBe(0); expect(relay.refused).toBe(client.name === "Bash" ? 1 : 2); expect(relay.accepted).toEqual([]);
  }, 30_000);
  it.each([
    { status: 403, body: '{"error":"client_label_mismatch"}' },
    { status: 503, body: '{"error":"client_label_required"}' },
    { status: 400, body: '{"upstream":{"error":"client_label_required"}}' },
    { status: 400, body: '{"error":"client_label_required_extra"}' },
    { status: 400, body: '{"ERROR":"client_label_required"}' },
  ])("does not relabel another refusal: %j", async (refusal) => {
    const { relay, out } = await scenario(client, { refusal }); expect(out.code).not.toBe(0); expect(relay.seen.every((request) => !request.label)).toBe(true); expect(relay.accepted).toEqual([]);
    expect(out.stderr).not.toContain(token); expect(out.stderr).not.toContain("http://");
  }, 30_000);
});
