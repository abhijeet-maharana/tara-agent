import { describe, expect, it } from 'vitest';
import { decisionPromptHtml } from '../src/http/dashboard.js';
import { buildDecisionPrompt } from '../src/scheduler/prompt.js';

describe('a session acting on a decision shows the card on its page', () => {
  const card = {
    title: 'Send the invoice',
    body: 'Invoice #7 to **Acme**, total 120',
    declined: false,
    handoff: 'PDF at .scratch/inv7.pdf',
  };
  const prompt = buildDecisionPrompt(card, 'USER DECISION on "Send the invoice": Approve', {
    job: { id: 'billing', name: 'Billing', skills: ['billing'], steps: [] },
    earlier: { url: 'https://desk.example.ts.net/t/web-shop/1.1', sessionId: 'sid-1' },
  });

  it('keeps the card and the decision in view and folds the rest', () => {
    const html = decisionPromptHtml(prompt) ?? '';
    const [shown, folded] = html.split('<details>');
    expect(shown).toContain('Send the invoice');
    expect(shown).toContain('Invoice #7 to <b>Acme</b>');
    expect(shown).toContain('Approve');
    expect(shown).not.toContain('inv7.pdf');
    expect(folded).toContain('inv7.pdf');
    expect(folded).toContain('A person decided on an approval card');
    expect(folded).toContain('billing');
  });

  it('leaves other prompts alone', () => {
    expect(decisionPromptHtml('Run the job "Daily" (`daily`).')).toBeUndefined();
  });
});
