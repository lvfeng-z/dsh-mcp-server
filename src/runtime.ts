import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

type DshManifest = { name?: string; version?: string; bin?: { dsh?: string } };

export function resolveDshPackage(globalRoot: string) {
  const manifestPath = join(globalRoot, '@deepseek-ai', 'dsh', 'package.json');
  let manifest: DshManifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as DshManifest;
  } catch (cause) {
    throw new Error(`DSH is unavailable in current Node.js global modules: ${manifestPath}`, { cause });
  }
  if (manifest.name !== '@deepseek-ai/dsh' || !manifest.version || !manifest.bin?.dsh) {
    throw new Error(`Invalid DSH package manifest: ${manifestPath}`);
  }
  const dshBin = realpathSync(resolve(dirname(manifestPath), manifest.bin.dsh));
  if (!statSync(dshBin).isFile()) throw new Error(`Invalid DSH executable entry: ${dshBin}`);
  return { dshBin, dshVersion: manifest.version };
}

export function inspectRuntime() {
  const nodePath = realpathSync(process.execPath);
  const npmCli = join(dirname(nodePath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const globalRoot = execFileSync(nodePath, [npmCli, 'root', '-g'], {
    encoding: 'utf8', timeout: 15_000,
  }).trim();
  const dsh = resolveDshPackage(globalRoot);
  const sdkVersion: string = require('@deepseek-ai/dsh-sdk-client/package.json').version;
  const actual = execFileSync(nodePath, [dsh.dshBin, '--version'], {
    encoding: 'utf8', timeout: 15_000,
  }).trim();
  if (actual !== dsh.dshVersion) throw new Error(`DSH version mismatch: manifest=${dsh.dshVersion}, CLI=${actual}`);
  if (sdkVersion !== dsh.dshVersion) {
    throw new Error(`DSH SDK ${sdkVersion} does not match installed DSH ${dsh.dshVersion}; update npm dependencies and rebuild.`);
  }
  return { nodePath, nodeVersion: process.version, globalRoot, ...dsh, sdkVersion };
}
