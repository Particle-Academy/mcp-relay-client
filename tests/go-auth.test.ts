import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { expect, it } from "vitest";

// A cold Go toolchain compiles its testing dependencies before this assertion.
// Cover the existing child-process budget; the request itself still gets 1 s.
it("keeps the native Go request deadline alive through response consumption", () => {
  const output = execFileSync("go", ["test", "connect.go", "connect_test.go"], {
    cwd: resolve(__dirname, ".."), stdio: "pipe", encoding: "utf8", timeout: 60_000,
  });
  expect(output).toMatch(/^ok\s/m);
}, 65_000);
