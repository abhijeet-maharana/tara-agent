import { describe, expect, it } from 'vitest';
import { hostConfigSchema } from '../src/config/schema.js';

describe('http.decisionsFromLocal', () => {
  it('is off by default, with or without an http section', () => {
    expect(hostConfigSchema.parse({ projects: ['/p'] }).http.decisionsFromLocal).toBe(false);
    expect(hostConfigSchema.parse({ projects: ['/p'], http: { port: 4190 } }).http.decisionsFromLocal).toBe(
      false,
    );
  });

  it('can be turned on for a one-computer trial', () => {
    const host = hostConfigSchema.parse({ projects: ['/p'], http: { decisionsFromLocal: true } });
    expect(host.http.decisionsFromLocal).toBe(true);
  });

  it('only takes a boolean', () => {
    expect(() => hostConfigSchema.parse({ projects: ['/p'], http: { decisionsFromLocal: 'yes' } })).toThrow();
  });
});
