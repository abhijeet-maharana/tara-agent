import { describe, expect, it } from 'vitest';
import { deployReport } from '../src/http/dashboard.js';

describe('deployReport', () => {
  const report = (outcome: string) =>
    `Deploy report from tara-release (the deploy started in this session has finished): ${outcome}\nCheck it (\`curl -s http://127.0.0.1:4000/health\`), then tell the owner.`;

  it('keeps the outcome on one line, without the health JSON or the instructions', () => {
    expect(
      deployReport(report('✓ app 20260101-120000 is live and healthy: {"ok":true,"build":{"source":"ab')),
    ).toEqual({
      text: '✓ app 20260101-120000 is live and healthy',
      failed: false,
    });
  });

  it('marks a rollback or a failure', () => {
    expect(deployReport(report('↩ app is on 20260101-110000 and healthy'))?.failed).toBe(true);
    expect(deployReport(report('✗ app is unhealthy on 20260101-120000: HTTP 502'))).toEqual({
      text: '✗ app is unhealthy on 20260101-120000: HTTP 502',
      failed: true,
    });
  });

  it('leaves any other message alone', () => {
    expect(deployReport('Deploy the app please')).toBeUndefined();
  });
});
