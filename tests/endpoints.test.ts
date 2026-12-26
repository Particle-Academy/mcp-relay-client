import { describe, it, expect } from "vitest";
import { endpoints } from "../src/endpoints.js";

describe("endpoints", () => {
  it("resolves a share URL (?session=&token=) against the default relay path", () => {
    const ep = endpoints("https://ui.particle.academy/agent-playground?session=ABC&token=XYZ");
    expect(ep.session).toBe("ABC");
    expect(ep.inbox).toBe("https://ui.particle.academy/agent-relay/ABC/inbox");
    expect(ep.headers.authorization).toBe("Bearer XYZ");
    expect(ep.events).toBe(
      "https://ui.particle.academy/agent-relay/ABC/events?direction=outbound",
    );
  });

  it("accepts ?key= as the token alias", () => {
    const ep = endpoints("https://x.test/?session=S1&key=K1");
    expect(ep.inbox).toBe("https://x.test/agent-relay/S1/inbox");
    expect(ep.headers.authorization).toBe("Bearer K1");
  });

  it("resolves a direct relay path URL and strips a trailing inbox/events/outbox segment", () => {
    const ep = endpoints("https://x.test/whiteboard-share/S2/events?token=T2");
    expect(ep.session).toBe("S2");
    expect(ep.inbox).toBe("https://x.test/whiteboard-share/S2/inbox");
    expect(ep.headers.authorization).toBe("Bearer T2");
  });

  it("honors an explicit token over the URL", () => {
    const ep = endpoints("https://x.test/?session=S3&token=URLTOK", { token: "OPTTOK" });
    expect(ep.headers.authorization).toBe("Bearer OPTTOK");
  });

  it("honors a custom relay path", () => {
    const ep = endpoints("https://x.test/?session=S4&token=T4", { relayPath: "agent-share" });
    expect(ep.inbox).toBe("https://x.test/agent-share/S4/inbox");
  });

  it("decodes the token for the header without putting it in the address", () => {
    const ep = endpoints("https://x.test/?session=S5&token=a%2Fb"); // a/b
    expect(ep.headers.authorization).toBe("Bearer a/b");
    expect(ep.inbox).not.toContain("token=");
  });

  it("throws when the token is missing", () => {
    expect(() => endpoints("https://x.test/?session=S6")).toThrow(/token/i);
  });

  it("throws when the session cannot be determined", () => {
    expect(() => endpoints("https://x.test/?token=T7")).toThrow(/session/i);
  });
});
