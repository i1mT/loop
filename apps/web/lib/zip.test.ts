import assert from "node:assert/strict";
import test from "node:test";
import { crc32 as nodeCrc32 } from "node:zlib";
import { buildZip, crc32 } from "./zip.ts";

interface Parsed { name: string; mode: number; crc: number; data: Uint8Array }

/** 按 zip 规范从目录区读回每个文件，独立于写入逻辑。 */
function readZip(zip: Uint8Array): Parsed[] {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const end = zip.length - 22;
  assert.equal(view.getUint32(end, true), 0x06054b50, "末尾必须是目录结束记录");
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  assert.equal(at + view.getUint32(end + 12, true), end, "目录区必须紧挨结束记录");
  const files: Parsed[] = [];
  for (let i = 0; i < count; i++) {
    assert.equal(view.getUint32(at, true), 0x02014b50);
    assert.equal(view.getUint16(at + 10, true), 0, "只存储，不压缩");
    const size = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const local = view.getUint32(at + 42, true);
    const name = new TextDecoder().decode(zip.subarray(at + 46, at + 46 + nameLength));
    assert.equal(view.getUint32(local, true), 0x04034b50);
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    files.push({
      name,
      mode: (view.getUint32(at + 38, true) >>> 16) & 0o777,
      crc: view.getUint32(at + 16, true),
      data: zip.subarray(start, start + size),
    });
    at += 46 + nameLength;
  }
  return files;
}

test("CRC32 与标准向量和 Node 自带实现一致", () => {
  const sample = new TextEncoder().encode("123456789");
  assert.equal(crc32(sample), 0xcbf43926);
  const text = new TextEncoder().encode("Loop skill 包 — 中文也要对");
  assert.equal(crc32(text), nodeCrc32(text));
  assert.equal(crc32(new Uint8Array()), 0);
});

test("zip 里每个文件的名字、内容、校验和权限都能读回来", () => {
  const script = new TextEncoder().encode("#!/usr/bin/env node\nconsole.log('hi');\n");
  const doc = new TextEncoder().encode("# 中文标题\n");
  const files = readZip(buildZip([
    { path: "loop/SKILL.md", data: doc },
    { path: "loop/scripts/loop.mjs", data: script, mode: 0o755 },
    { path: "loop/空文件.txt", data: new Uint8Array() },
  ]));
  assert.deepEqual(files.map((file) => file.name), ["loop/SKILL.md", "loop/scripts/loop.mjs", "loop/空文件.txt"]);
  assert.deepEqual(files.map((file) => file.mode), [0o644, 0o755, 0o644]);
  assert.deepEqual(files[0].data, doc);
  assert.deepEqual(files[1].data, script);
  assert.equal(files[2].data.length, 0);
  for (const file of files) assert.equal(file.crc, nodeCrc32(file.data));
});

test("同样的内容每次打出同样的字节", () => {
  const entries = [{ path: "a/b.txt", data: new TextEncoder().encode("same") }];
  assert.deepEqual(buildZip(entries), buildZip(entries));
});

test("路径不能逃出解压目录", () => {
  const data = new Uint8Array();
  for (const path of ["", "/etc/passwd", "../x", "a/../x", "a//b"]) {
    assert.throws(() => buildZip([{ path, data }]), /路径不合法/, path);
  }
});
