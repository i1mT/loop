import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { investigateProject } from "./project-inquiry.ts";
import { FAKE_SPEC, git, makeRepo } from "./testing/fixtures.ts";

test("代码调查在项目仓库的独立提交副本里运行", async () => {
  const repo = makeRepo();
  try {
    writeFileSync(join(repo, "a.txt"), "未提交的新内容\n");
    writeFileSync(join(repo, "draft.txt"), "未提交的临时文件\n");
    const before = git(repo, "status", "--porcelain");
    const result = await investigateProject({
      id: "example-inquiry", leaseId: "example-lease", repoPath: repo, agent: "fake",
      model: null, effort: null, question: "fixture-read-project",
    }, FAKE_SPEC);
    assert.equal(result.commitSha, git(repo, "rev-parse", "HEAD").trim());
    assert.match(result.answer, /a\.txt:1 hello。未提交草稿：无/);
    assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), "未提交的新内容\n");
    assert.equal(git(repo, "status", "--porcelain"), before);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
