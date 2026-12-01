// 最小的 zip 写入：只存储不压缩，零依赖，Node 和 Cloudflare Workers 都能运行。
// skill 包只有几十 KB，不压缩也不影响下载。

export interface ZipEntry {
  /** 包内路径，用正斜杠，不以斜杠开头 */
  path: string;
  data: Uint8Array;
  /** Unix 权限，默认 0o644。解压后可执行的脚本传 0o755 */
  mode?: number;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// 固定时间戳：同样的内容每次打出同样的字节，便于核对。
const DOS_TIME = 0;
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;
const UTF8_NAMES = 0x0800;
const REGULAR_FILE = 0o100000;

function concat(chunks: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(chunks.reduce((sum, chunk) => sum + chunk.length, 0)));
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

export function buildZip(entries: ZipEntry[]): Uint8Array<ArrayBuffer> {
  const encoder = new TextEncoder();
  const body: Uint8Array[] = [];
  const directory: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    if (!entry.path || entry.path.startsWith("/") || entry.path.split("/").some((part) => part === ".." || part === "")) {
      throw new Error(`zip 路径不合法：${entry.path}`);
    }
    const name = encoder.encode(entry.path);
    const crc = crc32(entry.data);
    const size = entry.data.length;

    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true); // 解压所需版本
    lv.setUint16(6, UTF8_NAMES, true);
    lv.setUint16(8, 0, true); // 0 = 只存储
    lv.setUint16(10, DOS_TIME, true);
    lv.setUint16(12, DOS_DATE, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, name.length, true);
    lv.setUint16(28, 0, true);
    local.set(name, 30);

    const header = new Uint8Array(46 + name.length);
    const hv = new DataView(header.buffer);
    hv.setUint32(0, 0x02014b50, true);
    hv.setUint16(4, (3 << 8) | 20, true); // 3 = Unix，权限位才会被解压工具采用
    hv.setUint16(6, 20, true);
    hv.setUint16(8, UTF8_NAMES, true);
    hv.setUint16(10, 0, true);
    hv.setUint16(12, DOS_TIME, true);
    hv.setUint16(14, DOS_DATE, true);
    hv.setUint32(16, crc, true);
    hv.setUint32(20, size, true);
    hv.setUint32(24, size, true);
    hv.setUint16(28, name.length, true);
    hv.setUint32(38, ((REGULAR_FILE | (entry.mode ?? 0o644)) << 16) >>> 0, true);
    hv.setUint32(42, offset, true);
    header.set(name, 46);

    body.push(local, entry.data);
    directory.push(header);
    offset += local.length + size;
  }
  const directoryBytes = concat(directory);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, directoryBytes.length, true);
  ev.setUint32(16, offset, true);
  return concat([...body, directoryBytes, end]);
}
