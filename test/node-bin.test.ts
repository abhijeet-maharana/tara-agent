import { describe, expect, it } from 'vitest';
import { nodeBin } from '../src/util/node-bin.js';

describe('nodeBin', () => {
  it('uses the Homebrew opt link instead of the versioned Cellar path', () => {
    expect(nodeBin('/opt/homebrew/Cellar/node/26.14.0/bin/node', () => true)).toBe(
      '/opt/homebrew/opt/node/bin/node',
    );
    expect(nodeBin('/opt/homebrew/Cellar/node@24/24.1.0_1/bin/node', () => true)).toBe(
      '/opt/homebrew/opt/node@24/bin/node',
    );
  });

  it('keeps execPath when there is no opt link or it is not a Cellar path', () => {
    expect(nodeBin('/opt/homebrew/Cellar/node/26.14.0/bin/node', () => false)).toBe(
      '/opt/homebrew/Cellar/node/26.14.0/bin/node',
    );
    expect(nodeBin('/usr/local/bin/node', () => true)).toBe('/usr/local/bin/node');
  });
});
