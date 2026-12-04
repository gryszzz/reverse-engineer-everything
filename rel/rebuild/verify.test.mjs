import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { verifyRebuild, verifyRebuildLive } from "./verify.mjs";

function slowProduct(t) {
  const root = mkdtempSync(join(tmpdir(), "ree-verify-deadline-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "test"));
  writeFileSync(
    join(root, "behavior-spec.json"),
    JSON.stringify({ features: [] }),
  );
  writeFileSync(
    join(root, "test/product.test.mjs"),
    'import { test } from "node:test";\ntest("slow", () => new Promise(resolve => setTimeout(resolve, 1000)));\n',
  );
  return root;
}

test("a slow product cannot block synchronous verification past its deadline", (t) => {
  const result = verifyRebuild(slowProduct(t), process.execPath, {
    timeoutMs: 100,
  });
  assert.equal(result.timed_out, true);
  assert.notEqual(result.exit_code, 0);
});

test("a slow product cannot leave live verification running past its deadline", async (t) => {
  const result = await verifyRebuildLive(slowProduct(t), { timeoutMs: 100 });
  assert.equal(result.timed_out, true);
  assert.notEqual(result.exit_code, 0);
});
