import type { Block } from '../sessions/manager.js';

/** A GFM table's separator row, e.g. `| --- | :---: |`. */
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?\s*$/m;

/** Whether the markdown holds a table. */
export function hasTable(markdown: string): boolean {
  return TABLE_RULE.test(markdown);
}

/** A block of markdown text, cut to `max` characters. */
export function textBlock(markdown: string, max: number): Block {
  return { type: 'markdown', text: markdown.slice(0, max) };
}

export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}
