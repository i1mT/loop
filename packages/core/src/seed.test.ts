import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSeed, seedInstruction } from "./seed.js";

test("起始提交：合法分支和哈希通过，主分支与坏哈希拒绝", () => {
  const sha = "a".repeat(40);
  assert.deepEqual(parseSeed({ branch: "feat/login", headSha: sha.toUpperCase() }), { branch: "feat/login", headSha: sha });
  assert.equal(parseSeed(null), null);
  assert.throws(() => parseSeed({ branch: "main", headSha: sha }), /main/);
  assert.throws(() => parseSeed({ branch: "feat/../x", headSha: sha }), /branch/);
  assert.throws(() => parseSeed({ branch: "feat/login", headSha: "abc" }), /headSha/);
  assert.match(seedInstruction({ branch: "feat/login", headSha: sha }), /feat\/login/);
});
