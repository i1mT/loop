import { compareDaemonVersions, daemonVersion } from "@loop/core";
import { getEnv } from "./env.ts";
import type { ObjectStore } from "./object-store.ts";

export const releaseKey = (file: string) => `daemon-releases/${file}`;
export const releaseTarget = /^(darwin|linux)-(arm64|x64)$/;

export interface DaemonRelease { version: string; file: string; sha256: string }
export type DaemonReleaseManifest = Record<string, DaemonRelease>;

export async function readDaemonReleases(files: Pick<ObjectStore, "get">): Promise<DaemonReleaseManifest> {
  const manifest = await files.get(releaseKey("manifest.json"));
  return manifest ? new Response(manifest.body).json() : {};
}

type ReleaseStore = Pick<ObjectStore, "get" | "head">;
const manifestCache = new WeakMap<ReleaseStore, { at: number; data: DaemonReleaseManifest; platforms: Map<string, string[]> }>();

export function clearDaemonReleaseCache(files: ReleaseStore) {
  manifestCache.delete(files);
}

/** 便携版以下载清单为准。同版本号的不同提交无法排序，沿用安装器的更新规则。 */
export async function publishedDaemonUpdate(os: string | null, version: string | null, store?: ReleaseStore): Promise<string | null> {
  if ((os !== "darwin" && os !== "linux") || !version?.includes("-") || !daemonVersion(version)) return null;
  try {
    const files = store ?? getEnv().FILES;
    let cached = manifestCache.get(files);
    if (!cached || Date.now() - cached.at >= 30_000) {
      cached = { at: Date.now(), data: await readDaemonReleases(files), platforms: new Map() };
      manifestCache.set(files, cached);
    }
    const targets = [`${os}-arm64`, `${os}-x64`];
    const versions = targets.map((target) => daemonVersion(cached.data[target]?.version));
    let latest = versions[0];
    if (versions[0] !== versions[1]) {
      // 旧 daemon 只上报操作系统。根据该构建已发布的包确定架构，避免提示下载另一种架构。
      const key = `${os}:${version}`;
      let platforms = cached.platforms.get(key);
      if (!platforms) {
        const found = await Promise.all(targets.map(async target => (await files.head(releaseKey(`loopd-${version}-${target}.tar.gz`))) ? target : null));
        platforms = found.filter(target => target !== null);
        cached.platforms.set(key, platforms);
      }
      latest = platforms.length === 1 ? daemonVersion(cached.data[platforms[0]]?.version) : null;
    }
    const comparison = latest ? compareDaemonVersions(version, latest) : null;
    return comparison !== null && comparison <= 0 && latest !== version ? latest : null;
  } catch {
    // 下载服务暂不可用时，任务和机器列表仍可加载。
    return null;
  }
}
