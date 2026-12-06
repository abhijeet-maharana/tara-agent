#!/usr/bin/env node
/**
 * tara's MCP server. Claude Code starts one per run (stdio, from the `--mcp-config` file tara-agent
 * writes), and every tool forwards to tara-agent's local API with that run's token:
 *   request_approval  a card (Approvals page + this thread) for anything that needs a person; the
 *                     answer comes back as the next message ("USER DECISION …")
 *   send_file         upload a file into the thread
 *   request_privileged  a root action (runs at once, or after approval), or a command for a person to run
 *   run_with_secrets, secret_run_output, secret_run_stop   an allowlisted command started with secrets
 *                     the run never sees, after a card (chat runs of host `secretRuns` projects only)
 *   permission        Allow/Deny buttons for tool calls (only when the run asks for prompts)
 *   propose_item, list_items, finish_item   approval cards for drafts that run later through a queue
 *   withdraw_card     close a waiting card of this thread (the person did it themselves)
 *   start_pull_request, open_pull_request   a GitHub PR from a workspace (host `github` projects only)
 *   read_ci_job       a GitHub Actions job: failed steps and log excerpt (read-only; host `github` projects only)
 *   set_reminder, list_reminders, cancel_reminder   reminders: a dashboard thread and a push notification (no run)
 *   data_tables, data_query, data_rows, data_get, data_upsert, data_patch   the project's own database
 *                     (projects with a `dataUrl`)
 *   vault_logins, vault_sign_in   saved website logins: tara-agent signs the project's Chrome in itself,
 *                     the run never sees a secret (TARA_VAULT_KEY set; src/vault/)
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { HANDED_OVER } from '../hooks/own-tabs.js';

const API = process.env.TARA_API ?? 'http://127.0.0.1:4100';
const TOKEN = process.env.TARA_RUN_TOKEN ?? '';
const PERMISSION_PROMPTS = process.env.TARA_PERMISSION_PROMPTS === '1';
const GITHUB_TOOLS = process.env.TARA_GITHUB_TOOLS === '1';
const DATA_TOOLS = process.env.TARA_DATA_TOOLS === '1';
const VAULT_TOOLS = process.env.TARA_VAULT_TOOLS === '1';
/** The commands `run_with_secrets` may start (JSON), set only for chat runs that have some. */
const SECRET_COMMANDS = ((): Array<{
  id: string;
  description: string;
  args: string[];
  input?: string;
  background: boolean;
}> => {
  try {
    return JSON.parse(process.env.TARA_SECRET_COMMANDS || '[]');
  } catch {
    return [];
  }
})();
/** A tool answer longer than this is cut (rows are summarised by count). */
const DATA_MAX_CHARS = 60_000;
/** Fetching or pushing a big repo can take minutes. */
const GITHUB_TIMEOUT_MS = 10 * 60_000;
/** Longest a permission prompt can wait in total (tara-agent itself denies after 10 minutes). */
const PERMISSION_DEADLINE_MS = 11 * 60_000;
const POLL_SECONDS = 45;
/** A secret run allowed for the session runs at once; a foreground one may take up to 2 hours. */
const SECRET_RUN_TIMEOUT_MS = 125 * 60_000;

async function api<T>(path: string, body?: unknown, timeoutMs = (POLL_SECONDS + 15) * 1000): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', 'x-tara-run': TOKEN },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(json.error || `tara-agent answered ${res.status}`);
  return json;
}

const text = (t: string, isError = false) => ({ content: [{ type: 'text' as const, text: t }], isError });

const server = new McpServer({ name: 'tara', version: '0.1.0' });

server.registerTool(
  'request_approval',
  {
    title: 'Ask for approval',
    description:
      'Ask a person through a card on the Approvals page and in this thread, for anything that needs ' +
      'one: a decision before you act (spending money, changing prices, listings, ads or data, publishing, ' +
      'sending messages to others), a suggestion worth acting on, or something only a person can do (a login, ' +
      'an OTP, a call, a failure you could not fix: say exactly what, with options like "Done, continue" / ' +
      '"Skip"). Every button must let a session carry on with no further message: never a button that only promises ' +
      'a later reply ("I\'ll reply with the code", "I\'ll send it"), which makes the person tap and then type ' +
      '"done" as well. For a code, OTP or value only they have: buttons for each way they might finish ' +
      '("Done, I entered it" / "Skip"), and say in the details that they can instead reply in the thread ' +
      'with the value for you to enter. After calling it, END YOUR TURN without doing the action. With `handoff` (the ' +
      'usual case) the decision is acted on either by a fresh session in a new thread, from the card, its handoff ' +
      "notes and the project memory, or by this session continuing (the card advises one from this session's size, " +
      'and the person can pick the other); without it, the answer arrives here as your next message, starting with ' +
      '"USER DECISION".',
    inputSchema: {
      title: z
        .string()
        .min(1)
        .max(150)
        .describe('Short name of the decision, e.g. "Cut Amazon ad bids on 4 keywords"'),
      details: z
        .string()
        .min(1)
        .describe(
          'The exact proposal: what changes, the numbers, and why. Standard Markdown (**bold**, - bullets, [text](url), ``` blocks for anything to copy); it is read on a phone, so keep it short.',
        ),
      options: z
        .array(z.string().min(1).max(75))
        .min(2)
        .max(5)
        .optional()
        .describe('Button labels, first = the recommended choice. Default: Approve, Reject.'),
      kind: z
        .string()
        .max(40)
        .optional()
        .describe('What sort of decision, so scripts can find it (e.g. "post-topic"). Default "decision".'),
      handoff: z
        .string()
        .max(20_000)
        .optional()
        .describe(
          'Notes for a fresh session that may act on the decision in a new thread, without this conversation: ' +
            'what to do for each option, step by step, with every id, URL, file path, number and command it ' +
            'needs, and anything you found that it should know. Shown folded on the Approvals page. Leave it out ' +
            'only when the answer must come back to this very session (an OTP, a login in a browser you have open).',
        ),
    },
  },
  async (args) => {
    try {
      const { options } = await api<{ options: string[] }>('/internal/approval', args);
      return text(
        `Approval request posted in this thread and on the Approvals page (options: ${options.join(' / ')}). ` +
          'Stop now: end your turn without doing the action. ' +
          (args.handoff?.trim()
            ? 'The decision is acted on by a fresh session in a new thread (from the card and its handoff notes) or arrives here as your next message, as the card advises or the person picks.'
            : 'The decision arrives as your next message.'),
      );
    } catch (err) {
      return text(`Could not post the approval request: ${(err as Error).message}`, true);
    }
  },
);

server.registerTool(
  'send_file',
  {
    title: 'Send a file to this thread',
    description:
      'Upload a file (screenshot, PDF, CSV, image) into this thread (a download on its dashboard page). The file must be inside the project ' +
      'directory (for example .scratch/) or the temp directory.',
    inputSchema: {
      path: z.string().min(1).describe('Path to the file, absolute or relative to the project root'),
      comment: z.string().max(2000).optional().describe('Message to post with the file'),
    },
  },
  async (args) => {
    try {
      const { name } = await api<{ name: string }>('/internal/file', args);
      return text(`Posted ${name} to the thread.`);
    } catch (err) {
      return text(`Could not send the file: ${(err as Error).message}`, true);
    }
  },
);

server.registerTool(
  'ask_question',
  {
    title: 'Ask with answer buttons',
    description:
      'When you end your turn with a question whose answer is one of a few choices, call this with the choices: ' +
      'they show as buttons under your reply in this thread, and the one the person taps arrives as your next ' +
      'message (they can also type their own answer in a box under them). Mark the answer you recommend ' +
      'and say why in one sentence. Keep the question in your reply as well. Not for decisions ' +
      'before acting (money, data, publishing, messages to others): those are request_approval cards. After ' +
      'calling it, END YOUR TURN.',
    inputSchema: {
      question: z.string().min(1).max(500).describe('The question, short, e.g. "Which plan should I build?"'),
      options: z
        .array(z.string().min(1).max(75))
        .min(2)
        .max(6)
        .describe('The answers, each a short button label'),
      recommended: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('Index in `options` of the answer you recommend (default 0, the first)'),
      reason: z
        .string()
        .min(1)
        .max(300)
        .describe('One short sentence: why you recommend that answer (shown with it)'),
    },
  },
  async (args) => {
    try {
      await api('/internal/ask', args);
      return text(
        'Question posted with answer buttons. End your turn now: the answer arrives as your next message.',
      );
    } catch (err) {
      return text(`Could not post the question: ${(err as Error).message}`, true);
    }
  },
);

server.registerTool(
  'request_privileged',
  {
    title: 'Ask for something only root can do',
    description:
      'You have no sudo. When a step needs root (a "Permission denied" you cannot fix, restarting a service), ask ' +
      'for one of the root actions listed in your instructions with `action` (+ `args`), or, if none fits, for a ' +
      'person to run a `command`. An action marked "runs at once" returns its output now: check it and carry on. ' +
      'Anything else becomes an approval card: END YOUR TURN; the decision (and the command output) arrives as ' +
      'your next message, starting with "USER DECISION".',
    inputSchema: {
      action: z.string().max(80).optional().describe('Id of a root action, e.g. "fix-permissions"'),
      args: z
        .record(z.string(), z.string().max(500))
        .optional()
        .describe('The action\'s arguments, e.g. {"path": "/srv/shop/data"}'),
      command: z
        .string()
        .max(2000)
        .optional()
        .describe('Only when no action fits: the exact shell command to run'),
      reason: z
        .string()
        .min(1)
        .max(2000)
        .describe('What failed and why this fixes it (the error message, the file or service)'),
      title: z.string().max(150).optional().describe('Short card title; a default is made from the action'),
    },
  },
  async (args) => {
    try {
      const r = await api<{ ran?: boolean; ok?: boolean; result?: string }>('/internal/privileged', args);
      if (r.ran) return text(r.result ?? '', !r.ok);
      return text(
        'Approval card posted (Approvals page and this thread). Stop now: end your turn. The decision, and the ' +
          "action's output if it ran, arrives as your next message. A `command` card runs its command only when your " +
          'instructions say it has a "Run as <user>" button; otherwise the person runs it themselves (or, if the card ' +
          'offers it, continues the work in another project), so tell them which.',
      );
    } catch (err) {
      return text(`Could not ask for it: ${(err as Error).message}`, true);
    }
  },
);

if (SECRET_COMMANDS.length) {
  const list = SECRET_COMMANDS.map(
    (c) =>
      `- ${c.id}: ${c.description}${c.args.length ? ` (args: ${c.args.join(', ')})` : ''}${
        c.input ? ` (a person types ${c.input} on the card)` : ''
      }${c.background ? ' [keeps running]' : ''}`,
  ).join('\n');
  server.registerTool(
    'run_with_secrets',
    {
      title: 'Run a command that needs secrets',
      description:
        'Start one of these commands with secrets (production env values) that you never see:\n' +
        `${list}\n` +
        'It becomes an approval card listing the command and the files changed since the last commit: END YOUR ' +
        'TURN; the decision and the output arrive as your next message ("USER DECISION"). If the person already ' +
        'allowed it for this session it runs at once and returns its output. Secret values show as [NAME] in ' +
        'output. Never ask a person for a secret in chat and never try to read or print one: a command that takes ' +
        'a value has the person type it on the card.',
      inputSchema: {
        command: z.string().max(40).describe('One of the ids above'),
        args: z
          .record(z.string(), z.string().max(300))
          .optional()
          .describe("The command's arguments, if it takes any"),
        reason: z
          .string()
          .min(1)
          .max(2000)
          .describe('Why it is needed now (what you are testing or changing)'),
        title: z
          .string()
          .max(150)
          .optional()
          .describe('Short card title; a default is made from the command'),
      },
    },
    async (args) => {
      try {
        const r = await api<{ ran?: boolean; ok?: boolean; result?: string }>(
          '/internal/secret-run',
          args,
          SECRET_RUN_TIMEOUT_MS,
        );
        if (r.ran) return text(r.result ?? '', !r.ok);
        return text(
          'Approval card posted (Approvals page and this thread). Stop now: end your turn. The decision, and the ' +
            "command's output once it ran, arrives as your next message.",
        );
      } catch (err) {
        return text(`Could not ask for it: ${(err as Error).message}`, true);
      }
    },
  );

  server.registerTool(
    'secret_run_output',
    {
      title: 'Read a secret run',
      description:
        'The latest output of a command started with run_with_secrets (secret values shown as [NAME]), and ' +
        "whether it still runs. Without an id: this project's secret runs.",
      inputSchema: { id: z.string().max(80).optional().describe('The run id from the result') },
    },
    async ({ id }) => {
      try {
        return text(JSON.stringify(await api('/internal/secret-run-output', { id }), null, 2));
      } catch (err) {
        return text(`Could not read it: ${(err as Error).message}`, true);
      }
    },
  );

  server.registerTool(
    'secret_run_stop',
    {
      title: 'Stop a secret run',
      description: 'Stop a command started with run_with_secrets (a dev server, say).',
      inputSchema: { id: z.string().max(80).describe('The run id') },
    },
    async ({ id }) => {
      try {
        return text(JSON.stringify(await api('/internal/secret-run-stop', { id }), null, 2));
      } catch (err) {
        return text(`Could not stop it: ${(err as Error).message}`, true);
      }
    },
  );
}

const field = z.object({
  key: z.string().min(1).max(60).describe('Stable name, e.g. "note"'),
  label: z.string().min(1).max(80).describe('What the person sees, e.g. "Connection note"'),
  type: z.enum(['text', 'textarea', 'list']).default('textarea'),
  value: z.union([z.string(), z.array(z.string())]),
  maxLength: z.number().int().positive().optional().describe('Characters allowed (checked on every edit)'),
  required: z.boolean().optional(),
  readOnly: z.boolean().optional().describe('Shown but not editable, e.g. the recipient'),
});

server.registerTool(
  'propose_item',
  {
    title: 'Propose a draft for approval',
    description:
      'Leave a draft that should go out later (a LinkedIn note, an email, an application, a post) as an ' +
      'approval card. The person approves, edits or rejects it on the Approvals page; approved items run later ' +
      'through the given queue (see .tara/queues.json), at its time, one at a time, by its executor. Do not send ' +
      'the draft yourself. Proposing the same `key` again replaces the pending card (also after a revise request).',
    inputSchema: {
      kind: z.string().min(1).max(40).describe('What it is, e.g. "linkedin-outreach", "email", "post"'),
      key: z.string().min(1).max(120).describe('Stable id of the thing, e.g. "outreach:acme-jane"'),
      title: z.string().min(1).max(200).describe('One line: who/what, e.g. "Jane Doe, CTO at Acme (EU)"'),
      body: z.string().max(8000).optional().describe('Context the person needs to decide (markdown)'),
      fields: z.array(field).max(40).optional().describe('The editable draft: what the executor will send'),
      media: z
        .array(
          z.object({
            type: z.enum(['image', 'video', 'file']),
            url: z.string(),
            caption: z.string().optional(),
            poster: z.string().optional().describe('Videos: the still shown before play'),
          }),
        )
        .max(20)
        .optional(),
      checks: z
        .array(z.object({ text: z.string(), blocking: z.boolean() }))
        .max(20)
        .optional()
        .describe('Problems you already know of; blocking ones stop approval until fixed'),
      queue: z.string().min(1).describe('Queue that runs it once approved'),
      window: z.string().optional().describe("Window key in the queue's config, e.g. a region like EU"),
      runAfter: z.string().optional().describe('ISO time it must not run before'),
      autoApprove: z
        .boolean()
        .optional()
        .describe(
          "Ask for it to be approved without a person. Only works where the host's autoApprove rule covers this kind " +
            "and the project's server says yes; otherwise it waits like any card.",
        ),
    },
  },
  async ({ runAfter, ...args }) => {
    try {
      const at = runAfter ? Date.parse(runAfter) : undefined;
      if (at !== undefined && Number.isNaN(at)) return text('runAfter is not an ISO time', true);
      const { id, status, reply, checks } = await api<{
        id: string;
        status?: string;
        reply?: string;
        checks: Array<{ text: string; blocking: boolean }>;
      }>('/internal/item', { ...args, runAfter: at });
      if (status === 'approved')
        return text(`Card ${id} was approved without a person (${reply ?? 'auto'}); its queue runs it.`);
      const blocking = checks.filter((c) => c.blocking);
      return text(
        `Card ${id} is waiting for approval.${
          blocking.length
            ? ` It cannot be approved yet: ${blocking.map((c) => c.text).join('; ')}. Fix and propose again with the same key.`
            : ''
        }`,
      );
    } catch (err) {
      return text(`Could not propose the item: ${(err as Error).message}`, true);
    }
  },
);

server.registerTool(
  'list_items',
  {
    title: "List this project's approval cards",
    description:
      'Approval cards of this project: waiting, approved (scheduled) and running by default. Check before proposing ' +
      'so you update a card (same key) instead of adding a duplicate.',
    inputSchema: {
      status: z
        .string()
        .optional()
        .describe('Comma list: pending, approved, running, done, failed, rejected, expired'),
      kind: z.string().optional(),
    },
  },
  async ({ status, kind }) => {
    try {
      const q = new URLSearchParams({ ...(status && { status }), ...(kind && { kind }) });
      const { items } = await api<{ items: unknown[] }>(`/internal/items${q.size ? `?${q}` : ''}`);
      return text(JSON.stringify(items));
    } catch (err) {
      return text(`Could not list items: ${(err as Error).message}`, true);
    }
  },
);

server.registerTool(
  'finish_item',
  {
    title: 'Report an approved item',
    description:
      'Report the result of one approved item you were given under "## Approved items": done (with what happened, ' +
      'e.g. the URL), failed (with why), or later when it cannot go yet (a daily cap, outside its window, paused): ' +
      'it goes back in its queue until retryAt (ISO time or ms), or an hour from now. Report every item, as soon ' +
      'as it is done. An item you never report is marked failed and is not run again.',
    inputSchema: {
      id: z.string().min(1),
      status: z.enum(['done', 'failed', 'later']),
      result: z.string().max(4000).optional(),
      retryAt: z.union([z.string(), z.number()]).optional(),
    },
  },
  async (args) => {
    try {
      await api('/internal/item-done', args);
      return text(`Reported ${args.id} as ${args.status}.`);
    } catch (err) {
      return text(`Could not report the item: ${(err as Error).message}`, true);
    }
  },
);

server.registerTool(
  'withdraw_card',
  {
    title: 'Close a waiting card',
    description:
      "Close any of this project's approval cards that is still waiting, when it no longer needs the person: " +
      'they did the work themselves, it no longer applies (role closed, post deleted), it is a duplicate, or a ' +
      'newer card replaces it. No approval needed. It ends as cancelled with your reason, on the Approvals page ' +
      'and in its thread. Never ask the person to tap a button just to clear a card. Find the id with list_items.',
    inputSchema: {
      id: z.string().min(1).describe('Card id from list_items'),
      reason: z.string().max(500).optional().describe('Why, e.g. "Sent the email himself"'),
    },
  },
  async (args) => {
    try {
      await api('/internal/withdraw', args);
      return text(`Closed card ${args.id}.`);
    } catch (err) {
      return text(`Could not close the card: ${(err as Error).message}`, true);
    }
  },
);

if (process.env.TARA_REMINDER_TOOLS === '1') {
  server.registerTool(
    'set_reminder',
    {
      title: 'Set a reminder',
      description:
        'Send the person a reminder (a push notification and a thread on the dashboard) at a time (`at`) or on a schedule (`cron`). Posting it starts no run: ' +
        'tara-agent posts the text itself and mentions the owner. Use it whenever the person asks to be ' +
        "reminded; check list_reminders first so you don't add the same one twice. For work to be done later, " +
        'use schedule_task instead. Set `notify` only when they ' +
        "ask for it to go out beyond the dashboard and its push notification too (the project's reminder hook, e.g. its WhatsApp group).",
      inputSchema: {
        text: z.string().min(1).max(1000).describe('What to remind about, as it should read'),
        cron: z
          .string()
          .optional()
          .describe(
            'Repeating: five-field cron in the host\'s timezone, e.g. "30 9 19 * *" = 9:30 on the 19th',
          ),
        at: z.string().optional().describe('Once: ISO time with its offset, e.g. 2026-11-19T09:30:00+05:30'),
        notify: z.boolean().optional().describe("Also send through the project's reminder hook"),
      },
    },
    async (args) => {
      try {
        const r = await api<{ id: string; nextAt: number }>('/internal/reminder', args);
        return text(`Reminder ${r.id} set; next at ${new Date(r.nextAt).toISOString()}.`);
      } catch (err) {
        return text(`Could not set the reminder: ${(err as Error).message}`, true);
      }
    },
  );

  server.registerTool(
    'schedule_task',
    {
      title: 'Schedule a task for later',
      description:
        'Do something later, once: at `at`, tara-agent opens a fresh "Run <title>" thread in this project and ' +
        'starts a new run of you with `note` as its only instructions, then the task is gone. Use it for anything ' +
        'that should happen at a later time ("check the PR at 5pm", "post the summary tomorrow at 9") or to come ' +
        'back to something yourself. The run remembers nothing of this conversation, so the note must stand alone: ' +
        'what to do, links, ids, paths, what counts as done, who to tell. Check list_reminders first; ' +
        'cancel_reminder stops it. Repeating work belongs in a job, not here.',
      inputSchema: {
        note: z.string().min(1).max(4000).describe('Self-contained instructions for the future run'),
        at: z.string().describe('When: ISO time with its offset, e.g. 2026-11-19T09:30:00+05:30'),
        title: z
          .string()
          .max(80)
          .optional()
          .describe('Short name for the thread, e.g. "Check PR 142 CI" (shown as "Run <title>")'),
      },
    },
    async ({ note, at, title }) => {
      try {
        const r = await api<{ id: string; nextAt: number }>('/internal/reminder', {
          text: note,
          at,
          title,
          task: true,
        });
        return text(`Task ${r.id} scheduled for ${new Date(r.nextAt).toISOString()}.`);
      } catch (err) {
        return text(`Could not schedule the task: ${(err as Error).message}`, true);
      }
    },
  );

  server.registerTool(
    'list_reminders',
    {
      title: "List this project's reminders and scheduled tasks",
      description:
        'Reminders and scheduled tasks (`task: true`) still to come in this project, soonest first (nextAt in epoch ms).',
      inputSchema: {},
    },
    async () => {
      try {
        const { reminders } = await api<{ reminders: unknown[] }>('/internal/reminders');
        return text(JSON.stringify(reminders));
      } catch (err) {
        return text(`Could not list reminders: ${(err as Error).message}`, true);
      }
    },
  );

  server.registerTool(
    'cancel_reminder',
    {
      title: 'Cancel a reminder or scheduled task',
      description: 'Stop a reminder or scheduled task (its id from list_reminders). No approval needed.',
      inputSchema: { id: z.string().min(1) },
    },
    async (args) => {
      try {
        await api('/internal/reminder-cancel', args);
        return text(`Cancelled reminder ${args.id}.`);
      } catch (err) {
        return text(`Could not cancel the reminder: ${(err as Error).message}`, true);
      }
    },
  );
}

if (process.env.TARA_JOB_TOOLS === '1') {
  server.registerTool(
    'list_jobs',
    {
      title: "List this project's scheduled jobs",
      description: 'The scheduled jobs of this project, with ids, next run and last status.',
      inputSchema: {},
    },
    async () => {
      try {
        const { jobs } = await api<{ jobs: unknown[] }>('/internal/jobs');
        return text(JSON.stringify(jobs));
      } catch (err) {
        return text(`Could not list jobs: ${(err as Error).message}`, true);
      }
    },
  );
  server.registerTool(
    'run_job',
    {
      title: 'Run a scheduled job now',
      description:
        "Start one of this project's scheduled jobs right away (as if its schedule fired). It runs in its own " +
        'thread; this call returns as soon as it has started.',
      inputSchema: { id: z.string().min(1).describe('Job id from list_jobs') },
    },
    async ({ id }) => {
      try {
        const { result, name } = await api<{ result: string; name?: string }>('/internal/run-job', { id });
        const what = name ?? id;
        if (result === 'started') return text(`Started "${what}". It runs in a thread of its own.`);
        if (result === 'running') return text(`"${what}" is already running.`);
        if (result === 'paused') return text(`"${what}" is paused, so it was not started.`);
        return text(`Could not start "${what}": ${result}`, true);
      } catch (err) {
        return text(`Could not start the job: ${(err as Error).message}`, true);
      }
    },
  );
}

if (GITHUB_TOOLS) {
  const branch = z
    .string()
    .min(2)
    .max(80)
    .describe('Short name for the change, e.g. "fix-otp-retry"; the branch is <agent name>/<this>');
  server.registerTool(
    'start_pull_request',
    {
      title: 'Start a pull request',
      description:
        'When someone asks for a pull request (PR), call this first. It returns a workspace folder: a fresh copy ' +
        "of the base branch from GitHub, or of the branch's open PR to add to it. Make the change THERE, not in " +
        'the project folder (that one has uncommitted local work and is not what GitHub has). The workspace has ' +
        'no node_modules. Then call open_pull_request with the same branch. You cannot push, merge or change ' +
        '.github/, env or key files.',
      inputSchema: { branch },
    },
    async (args) => {
      try {
        const r = await api<{ dir: string; branch: string; base: string; existing: boolean; commit: string }>(
          '/internal/pr-start',
          args,
          GITHUB_TIMEOUT_MS,
        );
        return text(
          `Workspace for ${r.branch}: ${r.dir}\n` +
            (r.existing
              ? `A copy of the existing branch ${r.branch} (${r.commit}); open_pull_request adds a commit to its PR.`
              : `A copy of ${r.base} (${r.commit}).`) +
            ' Edit files there, then call open_pull_request.',
        );
      } catch (err) {
        return text(`Could not start the pull request: ${(err as Error).message}`, true);
      }
    },
  );
  server.registerTool(
    'open_pull_request',
    {
      title: 'Open the pull request',
      description:
        'Commits everything changed in the workspace from start_pull_request, pushes it and opens the PR (or adds ' +
        'the commit to its open PR). Reply with the PR link. Nobody merges it but a person.',
      inputSchema: {
        branch,
        title: z
          .string()
          .min(3)
          .max(200)
          .describe('PR title and commit message, e.g. "fix: retry OTP send once"'),
        body: z
          .string()
          .max(60_000)
          .optional()
          .describe('PR description (markdown): what changed, why, and how it was checked'),
      },
    },
    async (args) => {
      try {
        const r = await api<{ url: string; branch: string; files: string[]; updated: boolean }>(
          '/internal/pr-open',
          args,
          GITHUB_TIMEOUT_MS,
        );
        return text(
          `${r.updated ? 'Added a commit to' : 'Opened'} ${r.url} (${r.branch}, ${r.files.length} files: ` +
            `${r.files.slice(0, 20).join(', ')}${r.files.length > 20 ? ', …' : ''}). The workspace was deleted.`,
        );
      } catch (err) {
        return text(`Could not open the pull request: ${(err as Error).message}`, true);
      }
    },
  );
  server.registerTool(
    'read_ci_job',
    {
      title: 'Read a CI job',
      description:
        "Reads a GitHub Actions job of this project's repo (read-only): its workflow, branch, commit, conclusion, " +
        'the steps that failed, the lines around the first ##[error] and the last ~300 log lines. Use it when ' +
        'someone shares a failed CI job. It cannot rerun or cancel anything, and refuses other repos.',
      inputSchema: {
        job: z
          .string()
          .min(1)
          .max(500)
          .describe(
            'The job URL (https://github.com/<owner>/<repo>/actions/runs/<run>/job/<job>) or the job id',
          ),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      try {
        const r = await api<{
          id: string;
          name: string;
          workflow: string;
          branch: string;
          sha: string;
          status: string;
          conclusion: string | null;
          url: string;
          failedSteps: Array<{ number: number; name: string; conclusion: string }>;
          firstError?: { line: number; lines: string[] };
          tail: string[];
          logLines: number;
          logMissing?: string;
        }>('/internal/ci-job', args, 3 * 60_000);
        const out = [
          `Job ${r.id}: ${r.name}${r.workflow ? ` (workflow "${r.workflow}")` : ''}`,
          `Branch ${r.branch || '?'} at ${r.sha.slice(0, 12)}; ${r.status}${r.conclusion ? `, ${r.conclusion}` : ''}`,
          r.url,
          r.failedSteps.length
            ? `Failed steps: ${r.failedSteps.map((s) => `#${s.number} ${s.name} (${s.conclusion})`).join('; ')}`
            : 'No failed steps.',
        ];
        if (r.logMissing) out.push(`No log: ${r.logMissing}.`);
        const tailFrom = r.logLines - r.tail.length + 1;
        if (r.firstError && r.firstError.line < tailFrom)
          out.push(
            '',
            `--- Around the first ##[error] (log line ${r.firstError.line}) ---`,
            ...r.firstError.lines,
          );
        if (r.tail.length)
          out.push('', `--- Last ${r.tail.length} of ${r.logLines} log lines ---`, ...r.tail);
        return text(out.join('\n'));
      } catch (err) {
        return text(`Could not read the CI job: ${(err as Error).message}`, true);
      }
    },
  );
}

if (PERMISSION_PROMPTS) {
  server.registerTool(
    'permission',
    {
      title: 'Permission prompt (used by Claude Code, not by the model)',
      description: 'Asks the person (Allow/Deny in the thread) whether a tool call may run.',
      inputSchema: {
        tool_name: z.string(),
        input: z.record(z.string(), z.unknown()),
        tool_use_id: z.string().optional(),
      },
    },
    async (args) => {
      const deny = (message: string) => text(JSON.stringify({ behavior: 'deny', message }));
      try {
        const { id } = await api<{ id: string }>('/internal/permission', {
          tool_name: args.tool_name,
          input: args.input,
        });
        const deadline = Date.now() + PERMISSION_DEADLINE_MS;
        while (Date.now() < deadline) {
          const { decision } = await api<{ decision: unknown }>(
            `/internal/permission/${encodeURIComponent(id)}?wait=${POLL_SECONDS}`,
          );
          if (decision) return text(JSON.stringify(decision));
        }
        return deny('Nobody answered the permission prompt in time.');
      } catch (err) {
        return deny(`Permission prompt failed: ${(err as Error).message}`);
      }
    },
  );
}

if (DATA_TOOLS) {
  const table = z
    .string()
    .regex(/^[a-z_][a-z0-9_]*$/)
    .describe('Table name, as data_tables lists it');
  const key = z
    .string()
    .min(1)
    .describe("The row's primary key; for a composite key, its parts joined with '|' (e.g. \"jobs|123\")");
  const data = async (body: object) => {
    try {
      const { result } = await api<{ result: unknown }>('/internal/data', body);
      const out = JSON.stringify(result, null, 1);
      return text(
        out.length > DATA_MAX_CHARS
          ? `${out.slice(0, DATA_MAX_CHARS)}\n… (cut at ${DATA_MAX_CHARS} characters: ask for fewer rows or columns)`
          : out,
      );
    } catch (err) {
      return text(`Data call failed: ${(err as Error).message}`, true);
    }
  };
  server.registerTool(
    'data_tables',
    {
      title: "List the project's data tables",
      description:
        "The project's own database (where its jobs keep records, instead of JSON files): every table with what it holds, " +
        'its row count, its columns (key ones marked) and whether agents may write it (`agentWritable`). Start here.',
      inputSchema: {},
    },
    () => data({ action: 'tables' }),
  );
  server.registerTool(
    'data_query',
    {
      title: 'Read the project data with SQL',
      description:
        'One read-only SQLite query (SELECT or WITH, one statement, up to 1000 rows) on the project database. ' +
        'Use ? placeholders with `params` for values. JSON columns named `data` come back parsed; filter them ' +
        "with json_extract(data, '$.field').",
      inputSchema: {
        sql: z.string().min(1).max(10_000),
        params: z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
      },
    },
    (args) => data({ action: 'sql', ...args }),
  );
  server.registerTool(
    'data_rows',
    {
      title: 'Read rows of a table',
      description: 'Rows of one table, newest first (by updated_at when it has one), `limit` at a time.',
      inputSchema: {
        table,
        limit: z.number().int().min(1).max(1000).optional().describe('Default 50'),
        offset: z.number().int().min(0).optional(),
      },
    },
    (args) => data({ action: 'rows', ...args }),
  );
  server.registerTool(
    'data_get',
    {
      title: 'Read one row',
      description: 'One row by its primary key.',
      inputSchema: { table, key },
    },
    (args) => data({ action: 'get', ...args }),
  );
  server.registerTool(
    'data_upsert',
    {
      title: 'Add or replace a row',
      description:
        'Insert a row, or update the row with the same key (columns left out keep their value). Only tables ' +
        'marked agentWritable; created_at and updated_at are set for you. Object values are stored as JSON.',
      inputSchema: {
        table,
        row: z.record(z.string(), z.unknown()).describe('column: value, including every key column'),
      },
    },
    (args) => data({ action: 'upsert', ...args }),
  );
  server.registerTool(
    'data_patch',
    {
      title: 'Change some fields of a row',
      description:
        'Update the given fields of one row (agentWritable tables only). An object for the `data` column is ' +
        'merged into the stored one: only the keys you give change, and a key set to null is removed.',
      inputSchema: {
        table,
        key,
        fields: z.record(z.string(), z.unknown()).describe('column: new value'),
      },
    },
    (args) => data({ action: 'patch', ...args }),
  );
}

if (VAULT_TOOLS) {
  server.registerTool(
    'vault_logins',
    {
      title: 'List the saved logins',
      description:
        "Website logins saved in tara's vault for this project: id, service, the account, the sites each is " +
        'for, and whether it holds an authenticator key. You never see a password; `vault_sign_in` uses them.',
      inputSchema: {},
    },
    async () => {
      try {
        const { logins } = await api<{ logins: unknown[] }>('/internal/vault-logins');
        return text(logins.length ? JSON.stringify(logins, null, 1) : 'No saved logins for this project.');
      } catch (err) {
        return text(`Could not list the saved logins: ${(err as Error).message}`, true);
      }
    },
  );
  server.registerTool(
    'vault_sign_in',
    {
      title: 'Sign in with a saved login',
      description:
        "When a site in the project's Chrome asks you to sign in (or a page shows you signed out) and " +
        '`vault_logins` has a login for it, call this BEFORE raising a login card. tara-agent opens its own tab, ' +
        'types the account, password and authenticator code there, submits, closes that tab, and tells you how it ' +
        'went; the session then holds in the shared Chrome. Afterwards reload your own tab (navigate_page to the ' +
        'page you wanted). Statuses: signed-in / already-signed-in (go on); needs-code with a tab left open for ' +
        'you (the site sent a one-time code by email or SMS: finish in that tab as the result says); captcha / ' +
        'needs-code / failed / wrong-site otherwise (raise a login card for a person with what it said). Never call ' +
        'it twice for the same login after a failure: a second wrong try can lock the account.',
      inputSchema: {
        login: z.string().min(1).max(100).describe('The login id or service name from vault_logins'),
        url: z
          .string()
          .url()
          .optional()
          .describe("A sign-in page to open instead of the saved one (must be on the login's sites)"),
      },
    },
    async (args) => {
      try {
        const r = await api<{
          status: string;
          message: string;
          url?: string;
          title?: string;
          handOver?: boolean;
        }>(
          '/internal/vault-sign-in',
          args,
          // Longer than the vault's own limit (100 s).
          130_000,
        );
        if (r.handOver && r.url)
          return text(
            `${r.status}: ${r.message}\n${HANDED_OVER}${r.url}\n` +
              'Finish it there: list_pages, then select_page (or use the pageId of) the page at that address; get the ' +
              "code (your skill or the login's note says where; only one sent after you called vault_sign_in, or one " +
              'still valid if the site sends none while the last is valid); type it into the code box(es) and submit; ' +
              'check the page shows you signed in; then close that tab and reload your own. A wrong or missing code: ' +
              'close the tab and raise a login card for a person (request_approval, no handoff); never call ' +
              'vault_sign_in again for it.',
            false,
          );
        const ok = r.status === 'signed-in' || r.status === 'already-signed-in';
        return text(
          `${r.status}: ${r.message}${r.url ? `\nThe tab ended at ${r.url}${r.title ? ` ("${r.title}")` : ''}.` : ''}` +
            (ok
              ? '\nNow reload your own tab.'
              : '\nRaise a login card for a person (request_approval, no handoff).'),
          !ok,
        );
      } catch (err) {
        return text(`Vault sign-in refused: ${(err as Error).message}`, true);
      }
    },
  );
}

await server.connect(new StdioServerTransport());
