import { existsSync } from 'node:fs';

/**
 * The node binary for child processes (MCP servers, hooks), at a path that survives a node upgrade.
 * `process.execPath` is the resolved real path, e.g. Homebrew's `.../Cellar/node/26.14.0/bin/node`;
 * an upgrade (even a rebuild to `26.14.0_2`) deletes that folder while the service keeps running, and
 * every later spawn fails with ENOENT. Homebrew's `.../opt/node/bin/node` link always points at the
 * installed version, so it is used when it exists.
 */
export function nodeBin(execPath = process.execPath, exists: (p: string) => boolean = existsSync): string {
  const m = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/.exec(execPath);
  if (!m) return execPath;
  const stable = `${m[1]}/opt/${m[2]}/bin/node`;
  return exists(stable) ? stable : execPath;
}
