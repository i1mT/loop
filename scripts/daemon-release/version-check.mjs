import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { baseVersion, compareBase, isPackagedPath, parseRelease } from './published.mjs';

const root = resolve(import.meta.dirname, '../..');
const packagePath = 'apps/daemon/package.json';

export function requireVersionBump(previous, next, changedFiles) {
  const from = baseVersion(previous);
  const to = baseVersion(next);
  if (!from || !to) throw new Error('daemon 版本必须使用主版本.次版本.修订版本');
  const changed = changedFiles.filter(isPackagedPath);
  if (changed.length && compareBase(to, from) <= 0) {
    throw new Error(`daemon 安装包内容有变动，请提高 ${packagePath} 的版本号（当前 ${next}，基准 ${previous}）。\n${changed.slice(0, 8).join('\n')}`);
  }
}

export function checkDaemonVersion(base = 'HEAD^', head) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  const previous = JSON.parse(git('show', `${base}:${packagePath}`)).version;
  const current = JSON.parse(head ? git('show', `${head}:${packagePath}`) : readFileSync(resolve(root, packagePath), 'utf8')).version;
  const changed = git('diff', '--name-only', '--no-renames', '-z', base, ...(head ? [head] : []), '--').split('\0').filter(Boolean);
  requireVersionBump(previous, current, changed);
}

export function requireNewRelease(current, next) {
  if (!Object.keys(next).length) throw new Error('发布清单没有安装包');
  for (const [target, entry] of Object.entries(next)) {
    const release = parseRelease(`${entry.version} ${entry.file} ${entry.sha256}`);
    if (!release || !/^(darwin|linux)-(arm64|x64)$/.test(target) || entry.file !== `loopd-${entry.version}-${target}.tar.gz`) {
      throw new Error(`安装包清单无效：${target}`);
    }
    const old = current[target];
    if (!old) continue;
    if (old.version === entry.version && old.file === entry.file && old.sha256 === entry.sha256) continue;
    const previous = parseRelease(`${old.version} ${old.file} ${old.sha256}`);
    if (!previous || compareBase(release.base, previous.base) <= 0) {
      throw new Error(`${target} 已发布 ${old.version}，发布 ${entry.version} 前请提高 daemon 版本号`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    checkDaemonVersion(process.argv[2], process.argv[3]);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
