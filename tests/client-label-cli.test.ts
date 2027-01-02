import { describe, expect, it } from "vitest";
import { execFile, spawn } from "node:child_process";
import { resolve } from "node:path";
import { Relay, type Policy } from "./fixtures/label-relay.js";

const root = resolve(__dirname, "..");
const entry = [resolve(root, "node_modules/tsx/dist/cli.mjs"), "src/index.ts"];
type Frame = { id?: number; result?: unknown; error?: { data?: { outcome?: string } } };
async function bridge(policy: Policy, label = "", waitReconnect = false) {
  const relay = new Relay(policy); await relay.listen();
  try {
    const result = await new Promise<{ code: number | null; frames: Frame[]; stderr: string }>((done, reject) => {
      const child = spawn(process.execPath, [...entry, relay.url()], { cwd: root, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, MCP_CLIENT_LABEL: label, MCP_OPEN_TIMEOUT_MS: "1000", MCP_SEND_TIMEOUT_MS: "3000" } });
      const frames: Frame[] = []; let buffer = ""; let stderr = ""; const timeout = setTimeout(() => child.kill(), 15_000);
      child.stderr.on("data", (chunk) => { stderr += String(chunk); });
      child.stdout.on("data", (chunk) => {
        buffer += String(chunk); let newline;
        while ((newline = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1); if (!line.trim()) continue;
          const frame = JSON.parse(line) as Frame; frames.push(frame);
          if (frame.error || frame.id === 2) child.stdin.end();
          else if (frame.id === 1) child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n');
        }
      });
      child.on("error", reject);
      child.on("exit", (code) => { clearTimeout(timeout); done({ code, frames, stderr }); });
      void (async () => {
        if (waitReconnect) {
          const until = Date.now() + 4000;
          while (relay.seen.filter((request) => request.method === "receive").length < 3) {
            if (Date.now() > until) throw new Error("receive reconnect did not arrive");
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        }
        child.stdin.write('{"jsonrpc":"2.0","id":1,"method":"initialize"}\n');
      })().catch((error) => { child.kill(); reject(error); });
    });
    return { relay, result };
  } finally { await relay.close(); }
}

describe("stdio label lifecycle", () => {
  it.each(["subscribe", "send"] as const)("negotiates once on %s without losing or duplicating a queued request", async (strict) => {
    const { relay, result } = await bridge({ strict });
    expect(result.code, result.stderr).toBe(0); expect(result.frames.map((frame) => frame.id)).toEqual([1, 2]);
    expect(result.frames.every((frame) => !frame.error)).toBe(true);
    expect(relay.refused).toBe(1); expect(relay.accepted).toEqual(["initialize", "notifications/initialized", "tools/list"]);
    expect(new Set(relay.seen.filter((request) => request.label).map((request) => request.label)).size).toBe(1);
  }, 20_000);
  it("stops the receive loop when the generated label is refused", async () => {
    const { relay, result } = await bridge({ strict: "always" });
    expect(relay.refused).toBe(2); expect(relay.accepted).toEqual([]);
    expect(result.frames).toHaveLength(1); expect(result.frames[0]?.error?.data?.outcome).toBe("not_accepted");
  }, 20_000);
  it("keeps its automatic label across a normal receive reconnect", async () => {
    const { relay, result } = await bridge({ breakPoll: true }, "auto", true);
    expect(result.code, result.stderr).toBe(0); expect(result.frames.map((frame) => frame.id)).toEqual([1, 2]);
    expect(new Set(relay.seen.map((request) => request.label)).size).toBe(1);
    expect(relay.seen[0]?.label).toMatch(/^client-[a-f0-9]{32}$/);
    expect(relay.accepted).toEqual(["initialize", "notifications/initialized", "tools/list"]);
  }, 20_000);
});

describe("CLI label option", () => {
  async function run(flags: string[]) {
    const relay = new Relay(); await relay.listen();
    try {
      const out = await new Promise<{ code: number | string | undefined; stderr: string }>((done) => execFile(process.execPath, [...entry, relay.url(), "tools", ...flags], {
        cwd: root, encoding: "utf8", timeout: 10_000, env: { ...process.env, MCP_CLIENT_LABEL: "environment-label" },
      }, (error, _stdout, stderr) => done({ code: error ? error.code : 0, stderr })));
      return { relay, out };
    } finally { await relay.close(); }
  }
  it("prefers the manual flag to the environment", async () => {
    const { relay, out } = await run(["--client-label", "flag-label"]);
    expect(out.code, out.stderr).toBe(0); expect(relay.seen.every((request) => request.label === "flag-label")).toBe(true);
  });
  it("refuses a missing option value before opening the relay", async () => {
    const { relay, out } = await run(["--client-label"]);
    expect(out.code).not.toBe(0); expect(out.stderr).toContain("--client-label"); expect(relay.seen).toEqual([]);
  });
});
