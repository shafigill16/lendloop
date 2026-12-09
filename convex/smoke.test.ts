import { expect, test } from "vitest";
import { api } from "./_generated/api";
import { initTest } from "./test.setup";

test("convex-test runs", async () => {
  expect(await initTest().query(api.smoke.ping, {})).toBe("pong");
});
