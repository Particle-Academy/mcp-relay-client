import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { RelayLabels, relayLabelFetch } from "../src/relay-label.js";

const refused = () => new Response('{"error":"client_label_required"}', { status: 400 });
describe("label negotiation boundaries", () => {
  it("does not relabel a manual or already automatic label", async () => {
    for (const option of ["worker", "auto"]) {
      const labels = new RelayLabels(option); const before = labels.value; let calls = 0;
      const request = relayLabelFetch(labels, async () => { calls++; return refused(); });
      expect((await request("https://example.com/inbox", { method: "POST" })).status).toBe(400);
      expect(calls).toBe(1); expect(labels.value).toBe(before);
    }
  });
  it("uses independent random labels for separate processes' state", () => {
    expect(new RelayLabels("auto").value).not.toBe(new RelayLabels("auto").value);
  });
  it("reconnects before retrying a refused send and keeps the chosen label", async () => {
    const labels = new RelayLabels(); const events: string[] = [];
    labels.reconnect = async () => { events.push("reconnect"); };
    const request = relayLabelFetch(labels, async (input) => {
      events.push(new URL(String(input)).searchParams.get("client") || "unlabelled");
      return events.length === 1 ? refused() : new Response("accepted", { status: 202 });
    });
    expect((await request("https://example.com/inbox", { method: "POST" })).status).toBe(202);
    expect(events).toEqual(["unlabelled", "reconnect", labels.value]);
  });
  it("discards an old poll subscriber on the labelled receive retry", async () => {
    const labels = new RelayLabels(); const addresses: URL[] = [];
    const request = relayLabelFetch(labels, async (input) => { addresses.push(new URL(String(input))); return addresses.length === 1 ? refused() : new Response("{}"); });
    await request("https://example.com/poll?direction=outbound&subscriber=old");
    expect(addresses[0]!.searchParams.get("subscriber")).toBe("old");
    expect(addresses[1]!.searchParams.has("subscriber")).toBe(false); expect(addresses[1]!.searchParams.get("client")).toBe(labels.value);
  });
  it("never negotiates a second identity in the same run", async () => {
    const labels = new RelayLabels(); const addresses: URL[] = [];
    const request = relayLabelFetch(labels, async (input) => { addresses.push(new URL(String(input))); return refused(); });
    for (let i = 0; i < 3; i++) expect((await request("https://example.com/events")).status).toBe(400);
    expect(addresses).toHaveLength(4); expect(new Set(addresses.slice(1).map((url) => url.searchParams.get("client")))).toEqual(new Set([labels.value]));
  });
  it("keeps a refused send unaccepted when reconnect fails", async () => {
    const labels = new RelayLabels(); let calls = 0;
    labels.reconnect = async () => { throw new Error("receiver unavailable"); };
    const request = relayLabelFetch(labels, async () => { calls++; return refused(); });
    const answer = await request("https://example.com/inbox", { method: "POST" });
    expect(answer.status).toBe(400); expect(await answer.text()).toBe('{"error":"client_label_required"}'); expect(calls).toBe(1);
  });
  it("does not retry after the request is aborted", async () => {
    const labels = new RelayLabels(); const abort = new AbortController(); let calls = 0;
    const request = relayLabelFetch(labels, async () => { calls++; abort.abort(); return refused(); });
    expect((await request("https://example.com/events", { signal: abort.signal })).status).toBe(400);
    expect(calls).toBe(1); expect(labels.value).toBeUndefined();
  });
  it("does not resend when cancellation arrives while reopening the receiver", async () => {
    const labels = new RelayLabels(); const abort = new AbortController(); let calls = 0;
    labels.reconnect = async () => { abort.abort(); };
    const request = relayLabelFetch(labels, async () => { calls++; return refused(); });
    expect((await request("https://example.com/inbox", { method: "POST", signal: abort.signal })).status).toBe(400);
    expect(calls).toBe(1);
  });
  it.each([200, 403, 503])("does not negotiate the code at HTTP %s", async (status) => {
    const labels = new RelayLabels(); let calls = 0;
    const request = relayLabelFetch(labels, async () => { calls++; return new Response('{"error":"client_label_required"}', { status }); });
    expect((await request("https://example.com/events")).status).toBe(status);
    expect(calls).toBe(1); expect(labels.value).toBeUndefined();
  });
  it.each([
    '{"error":"client_label_required"',
    '{"error":"client_label_required","message":"' + "x".repeat(16384) + '"}',
    '{"error":"other_refusal","message":"kept"}',
    '{"ERROR":"client_label_required"}',
    '{"error":"client_label_required_extra"}',
    '{"upstream":{"error":"client_label_required"}}',
  ])("keeps an unrelated, incomplete or excessive refusal readable (%#)", async (body) => {
    const labels = new RelayLabels(); let calls = 0;
    const request = relayLabelFetch(labels, async () => { calls++; return new Response(body, { status: 400 }); });
    const response = await request("https://example.com/events");
    expect(await response.text()).toBe(body); expect(calls).toBe(1); expect(labels.value).toBeUndefined();
  });
  it("Python keeps an unrelated HTTP refusal's body readable", () => {
    const source = `
import importlib.util, io, email.message, urllib.error, urllib.request
spec = importlib.util.spec_from_file_location("client", "connect.py")
client = importlib.util.module_from_spec(spec)
spec.loader.exec_module(client)
body = b'{"error":"other_refusal","message":"kept"}'
class Sender:
    def open(self, request, **kwargs):
        raise urllib.error.HTTPError(request.full_url, 400, "Bad Request", email.message.Message(), io.BytesIO(body))
relay = client.Relay("https://example.com/inbox", "https://example.com/events", {"authorization":"Bearer example_token"})
relay.sender = Sender()
try:
    relay._open(urllib.request.Request("https://example.com/inbox", data=b'{}'))
except urllib.error.HTTPError as error:
    assert error.read() == body, "refusal body was consumed"
    print("kept")
`;
    expect(execFileSync("python", ["-c", source], { cwd: resolve(__dirname, ".."), env: { ...process.env, MCP_CLIENT_LABEL: "" }, encoding: "utf8" }).trim()).toBe("kept");
  });
});
