import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/**
 * Every temp folder the tests make goes in one folder of this test run, removed at the end. Tests make
 * thousands of `mkdtemp` folders and most don't remove them; on a host whose TMPDIR is shared (a service's
 * temp folder), they piled up by the gigabyte.
 */
export default function setup(): () => void {
  const root = mkdtempSync(path.join(tmpdir(), 'tara-vitest-'));
  process.env.TMPDIR = root;
  return () => rmSync(root, { recursive: true, force: true });
}
