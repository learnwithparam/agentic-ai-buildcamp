import assert from "node:assert/strict";
import { test } from "node:test";
import { waitFor } from "./langfuse-code-eval";

// Issue #145, 29 Nov 2026: after 23 restarts on one machine, langfuse-web took longer than a fixed
// two minutes to answer, and setup failed while the container was still starting. A service that
// is still running is waited for; one that stopped fails at once, naming itself.
test("a service still running is waited for, and one that stopped fails at once", async () => {
  let asks = 0;
  await waitFor("web", () => ++asks > 80, () => true, { tries: 150, pauseMs: 0 });
  assert.equal(asks, 81);

  let checks = 0;
  await assert.rejects(
    waitFor("web", () => false, () => ++checks < 3, { tries: 150, pauseMs: 0 }),
    /web stopped before it was ready/
  );
  assert.equal(checks, 3);

  await assert.rejects(waitFor("web", () => false, () => true, { tries: 5, pauseMs: 0 }), /web was not ready within/);
});
