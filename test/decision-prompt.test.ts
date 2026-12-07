import { describe, expect, it } from 'vitest';
import type { JobConfig } from '../src/config/schema.js';
import { decisionPromptHtml } from '../src/http/dashboard.js';
import { buildHandoffPrompt } from '../src/scheduler/prompt.js';

describe('a session acting on a decision shows the card on its page', () => {
  const card = {
    title: 'Send the invoice',
    body: 'Invoice #7 to **Acme**, total 120',
    declined: false,
    handoff: 'PDF at .scratch/inv7.pdf',
  };
  const job = { id: 'billing', name: 'Billing', skills: ['billing'], steps: [] } as unknown as JobConfig;
  const prompt = buildHandoffPrompt(job, 'agy', card, 'USER DECISION on "Send the invoice": Approve', {
    scratch: '/tmp/s',
  });

  it('keeps the card and the decision in view and folds the rest', () => {
    const html = decisionPromptHtml(prompt) ?? '';
    const [shown, folded] = html.split('<details>');
    expect(shown).toContain('Send the invoice');
    expect(shown).toContain('Invoice #7 to <b>Acme</b>');
    expect(shown).toContain('Approve');
    expect(shown).not.toContain('inv7.pdf');
    expect(folded).toContain('inv7.pdf');
    expect(folded).toContain('It continues here, in a new session');
    expect(folded).toContain('billing');
  });

  it('leaves other prompts alone', () => {
    expect(decisionPromptHtml('Run the job "Daily" (`daily`).')).toBeUndefined();
  });
});
