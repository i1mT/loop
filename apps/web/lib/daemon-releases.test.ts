import assert from "node:assert/strict";
import { test } from "node:test";
import { publishedDaemonUpdate, releaseKey, type DaemonReleaseManifest } from "./daemon-releases.ts";

const previous = "0.4.3-abcdef1";
const current = "0.4.3-abcdef2";
const release = (version: string, target: string) => ({ version, file: `loopd-${version}-${target}.tar.gz`, sha256: "a".repeat(64) });

function fixture(manifest: DaemonReleaseManifest, ...files: string[]) {
  return {
    async get() {
      const body = Response.json(manifest).body!;
      return { body, size: 0, httpEtag: "fixture" };
    },
    async head(key: string) {
      return files.some(file => releaseKey(file) === key) ? { size: 1 } : null;
    },
  };
}

test("便携包提醒识别同版本号的旧构建，且只显示适配本机的发布版本", async () => {
  const darwin = release(current, "darwin-arm64");
  const store = fixture({ "darwin-arm64": darwin }, release(previous, "darwin-arm64").file, darwin.file);
  assert.equal(await publishedDaemonUpdate("darwin", previous, store), current);
  assert.equal(await publishedDaemonUpdate("darwin", current, store), null);
  assert.equal(await publishedDaemonUpdate("darwin", "0.4.4-abcdef3", store), null);
  assert.equal(await publishedDaemonUpdate("linux", previous, store), null);
  assert.equal(await publishedDaemonUpdate("darwin", previous, fixture({ "darwin-arm64": darwin }, release(previous, "darwin-x64").file)), null);
});
