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
  it("remembers an unsupported poll address across SSE reconnects", async () => {
    const { relay, result } = await bridge({ noPoll: true, breakEvents: true }, "auto", true);
    expect(result.code, result.stderr).toBe(0); expect(result.frames.map((frame) => frame.id)).toEqual([1, 2]);
    expect(relay.seen.filter((request) => request.path.endsWith("/poll"))).toHaveLength(1);
    expect(relay.seen.filter((request) => request.path.endsWith("/events")).length).toBeGreaterThanOrEqual(2);
    expect(new Set(relay.seen.map((request) => request.label)).size).toBe(1);
  }, 20_000);
  it("never switches to SSE on a reconnect after a poll already succeeded", async () => {
    const relay = new Relay({ pollReply: { status: 404, body: '{"error":"not_found"}', afterFirst: true } }); await relay.listen();
    try {
      const output = await new Promise<string>((done, reject) => {
        const child = spawn(process.execPath, [...entry, relay.url()], { cwd: root, stdio: ["pipe", "ignore", "pipe"], env: { ...process.env, MCP_CLIENT_LABEL: "auto" } });
        let stderr = ""; const deadline = setTimeout(() => { child.kill(); reject(new Error("404 reconnect did not settle")); }, 5000);
        const observe = setInterval(() => { if (relay.seen.some((request) => request.path.endsWith("/events"))) child.stdin.end(); }, 10);
        child.stderr.on("data", (chunk) => { stderr += String(chunk); if ((stderr.match(/HTTP 404/g) ?? []).length >= 2) child.stdin.end(); });
        child.on("error", reject); child.on("exit", () => { clearTimeout(deadline); clearInterval(observe); done(stderr); });
      });
      expect(output).toContain("404"); expect(relay.accepted).toEqual([]);
      expect(relay.seen.every((request) => request.path.endsWith("/poll"))).toBe(true);
    } finally { await relay.close(); }
  }, 10_000);
});

describe("CLI label option", () => {
  async function run(flags: string[], policy: Policy = {}, command = "tools", label = "environment-label") {
    const relay = new Relay(policy); await relay.listen();
    try {
      const out = await new Promise<{ code: number | string | undefined; stderr: string }>((done) => execFile(process.execPath, [...entry, relay.url(), command, ...flags], {
        cwd: root, encoding: "utf8", timeout: 10_000, env: { ...process.env, MCP_CLIENT_LABEL: label, MCP_ALLOW_QUERY_FALLBACK: "" },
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
  it("uses SSE only after the initial poll reports the exact missing route", async () => {
    const { relay, out } = await run([], { noPoll: true });
    expect(out.code, out.stderr).toBe(0); expect(relay.accepted).toEqual(["initialize", "notifications/initialized", "tools/list"]);
    expect(relay.seen.filter((request) => request.path.endsWith("/poll"))).toHaveLength(1);
    expect(relay.seen.every((request) => request.label === "environment-label")).toBe(true);
  });
  it("negotiates the label on the SSE leg of a strict maintenance relay", async () => {
    const { relay, out } = await run([], { noPoll: true, strict: "subscribe" }, "tools", "");
    expect(out.code, out.stderr).toBe(0); expect(relay.refused).toBe(1);
    expect(relay.seen.filter((request) => request.path.endsWith("/poll"))).toHaveLength(1);
    expect(new Set(relay.seen.filter((request) => request.label).map((request) => request.label)).size).toBe(1);
  });
  it.each([
    { status: 401, body: '{"error":"not_found"}' },
    { status: 403, body: '{"error":"not_found"}' },
    { status: 410, body: '{"error":"not_found"}' },
    { status: 500, body: '{"error":"not_found"}' },
    { status: 503, body: '{"error":"not_found"}' },
    { status: 404, body: '{"error":"session_gone"}' },
    { status: 404, body: '{"upstream":{"error":"not_found"}}' },
    { status: 404, body: '{"error":"not_found","message":"other response"}' },
  ])("does not choose SSE after another poll refusal: %j", async (pollReply) => {
    const { relay, out } = await run([], { pollReply });
    expect(out.code).not.toBe(0); expect(relay.seen.every((request) => request.path.endsWith("/poll"))).toBe(true);
    if (pollReply.status === 404) { expect(out.stderr).toContain("404"); expect(out.stderr).not.toContain("no such session"); }
  });
  it("keeps a later missing poll response as an error after a successful poll", async () => {
    const { relay, out } = await run([], { pollReply: { status: 404, body: '{"error":"not_found"}', afterFirst: true } }, "watch");
    expect(out.code).not.toBe(0); expect(out.stderr).toContain("404"); expect(out.stderr).not.toContain("no such session");
    expect(relay.seen.every((request) => request.path.endsWith("/poll"))).toBe(true);
  });
  it("does not choose SSE after a poll network fault", async () => {
    const { relay, out } = await run([], { pollReply: "network" });
    expect(out.code).not.toBe(0); expect(relay.seen.every((request) => request.path.endsWith("/poll"))).toBe(true);
  });
});
