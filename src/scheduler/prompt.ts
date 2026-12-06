import type { Harness, JobConfig } from '../config/schema.js';
import { MEMORY_LEARN_NOTE } from '../memory/memory.js';
import type { Item } from '../store/store.js';
import { hasTable } from '../web/format.js';

export const JOB_SYSTEM_PROMPT = `You are running a scheduled job unattended, through tara-agent. Nobody is watching live.
- Do the whole job now. Never wait for input mid-turn.
- Finish first, ask at the end: do every part that needs no decision, all the way through, and never stop midway for an approval you can do without. Then raise one \`request_approval\` card per thing that needs a person (a decision, a suggestion, a login or a failure you could not fix) and end your turn. Give each card its \`handoff\` notes: its decision is acted on later by a fresh session in a new thread, which has only the card, those notes and the project memory. Drafts that go out later go through \`propose_item\`.
- Nothing worth reporting: reply with one ✅ line that says so and why, so the owner can trust it without opening the run, e.g. "✅ Nothing to do: no new notices since yesterday 18:00 (12 checked)". It is your run's headline like any other reply.
- Cards you raise wait on the Approvals page, and the Inbox shows only your headline's first line next to the run. So that line says what they are about in a few words (e.g. "⚠️ 3 UI issues found"); the cards carry the details.
- If the job itself could not be done (a login, a page or a script broke), start the reply with ❌ and the reason, then the evidence: a first line starting with ❌ marks the run failed. Problems the job found are ⚠️, never ❌.
- Reply format: a headline of 1–6 lines, then a line containing only ---, then the full details. The headline is what the owner sees first (its first line in the Inbox's list of runs, the whole of it at the top of the run's page), and the details stay below it, a tap away. So the headline must stand alone: the outcome in the first line (e.g. "✅ Amazon Prime is on again", "⚠️ 3 Meesho labels downloaded, 1 order failed"), then, when the result is a list (orders, labels, prices), a small markdown table of it (a few rows; the rest in the details). Write normal markdown and use a markdown table whenever the content fits one.
- Keep the reply clean: a one-line headline with the outcome (✅ nothing to do, ⚠️ what needs action), then a table, then only what someone has to act on. No item-by-item lines that just say 0 or OK, no process narration. This beats a report layout in the job's skill: keep its facts, use this layout. WhatsApp messages keep their own format.
- Temporary files (request bodies, downloads, one-off helpers) go in $TARA_SCRATCH, never in the repo; it is deleted automatically later. Data this job needs on its next run goes in $TARA_JOB_DATA.
- Never busy-wait. Background subagents and commands notify you when they finish, so don't poll them. When you must wait for something outside (a page, a file another process writes), use the Monitor tool or a background command; never a shell loop around \`read -t N < /dev/zero\`, \`yes\` or an empty \`while\`, which spins a CPU core at 100% (the host watchdog kills it after 2 minutes).
- A script that would make every run faster or more reliable is worth keeping: save it in the \`scripts/\` folder of the job's skill, run it from there, and add it to the skill (what it does, when to run it, how to read its output). Fix a script the skill runs when it is wrong, instead of working around it.`;

/** For a job's `steps`: sessions that run before the main prompt and only feed it. */
export const STEP_SYSTEM_PROMPT = `You are one step of a scheduled job, running unattended through tara-agent. Nobody is watching live and nobody reads your reply but the job's next session.
- Do only this step, all the way through, then reply with its result in the form the step asks for. Never wait for input or ask questions.
- You have no tara tools: don't try to post, send files or ask for approval. The job's main session does that with your result.
- Temporary files go in $TARA_SCRATCH (named below); the main session can read them there.`;

/**
 * The follow-up turn after a run (`selfImprove`). `reasons` say what went wrong; empty means the run
 * was clean and only gets a look back for what it had to figure out.
 */
/** What one session (or a whole job run) used, for a learning turn to weigh. */
export interface RunUse {
  /** At API prices; unknown on some CLIs. */
  costUsd?: number;
  /** Input tokens including cache reads and writes. */
  inputTokens: number;
  outputTokens: number;
  toolCalls: number;
  durationMs: number;
}

/** The numbers a learning turn sees, so it can make the next run cheaper as well as more reliable. */
export interface UsageNote {
  /** The session being looked back at (a step's, or the main one). */
  session: RunUse;
  /** The whole job run (its steps and the main session) when there were steps. */
  run?: RunUse;
  /** The job's usual whole run: the median of its recent scheduled runs. */
  typical?: { costUsd: number; durationMs: number; runs: number };
}

/** A run this many times its job's usual cost is called out as expensive. */
export const EXPENSIVE_RUN = 1.5;

const money = (usd: number) => (usd >= 10 ? `$${Math.round(usd)}` : `$${usd.toFixed(2)}`);
const tokens = (n: number) =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1_000 ? `${Math.round(n / 1_000)}k` : String(n);
const minutes = (ms: number) => `${Math.max(1, Math.round(ms / 60_000))} min`;
const describeUse = (u: RunUse) =>
  [
    u.costUsd !== undefined ? `${money(u.costUsd)} at API prices` : undefined,
    `${tokens(u.inputTokens)} input tokens (most of it re-read from cache) and ${tokens(u.outputTokens)} output`,
    `${u.toolCalls} tool ${u.toolCalls === 1 ? 'call' : 'calls'}`,
    minutes(u.durationMs),
  ]
    .filter(Boolean)
    .join(', ');

/** The usage paragraph of a learning prompt: what the run used, against the job's usual. */
export function usageParagraph(note: UsageNote, step?: string): string {
  const lines = [`What ${step ? 'this step' : 'this session'} used: ${describeUse(note.session)}.`];
  const whole = note.run;
  if (whole) {
    const share =
      step && whole.costUsd && note.session.costUsd !== undefined
        ? ` This step was ${Math.round((note.session.costUsd / whole.costUsd) * 100)}% of its cost.`
        : '';
    lines.push(`The whole job run (all its steps and the report): ${describeUse(whole)}.${share}`);
  }
  const typical = note.typical;
  const cost = (whole ?? note.session).costUsd;
  if (typical) {
    lines.push(
      `This job's usual run: ${money(typical.costUsd)} and ${minutes(typical.durationMs)} (median of the last ${typical.runs} runs).`,
    );
  }
  const ratio = typical && cost !== undefined && typical.costUsd >= 0.05 ? cost / typical.costUsd : undefined;
  lines.push(
    ratio !== undefined && ratio >= EXPENSIVE_RUN
      ? `This run cost ${ratio.toFixed(1)}× the usual. Find what made it expensive${step ? ' in this step' : ''} (reading more than the task needed, one file or screenshot per turn where several fit in one, retries, a detour) and write down the cheaper way.`
      : "If you see how to get the same result with fewer turns, tool calls or tokens (several reads in one turn, a step that wasn't needed, a script for repetitive work), write that down too.",
  );
  lines.push('Never save cost by checking less: coverage and correctness come first.');
  return lines.join(' ');
}

/** A SKILL.md over this many characters is too long: every run reads all of it (Health warns past it). */
export const SKILL_MAX_CHARS = 25_000;

/**
 * How a learning turn edits a skill, so it stays a clear procedure instead of a growing log of
 * incidents (git keeps the history: who, when and why).
 */
export const SKILL_EDIT_RULES = `How to edit, so the skill stays short and clear:
- Change the instruction where it belongs, in place: fix the step, replace the line that was wrong, add the trap to the step it happens in. Never append a note, a "lesson" or an incident section at the end.
- Write it as a timeless instruction ("Workday: Next stays disabled until the phone field is filled; fill it first"). No dates, no who said it, no story of the run: git keeps that.
- One rule once: if the skill already says it, sharpen that line instead of adding another.
- Detail only some runs need (one portal's or site's quirks, long examples, templates) goes in the skill's \`references/<topic>.md\`, with SKILL.md saying when to read it.
- Keep SKILL.md under ${SKILL_MAX_CHARS.toLocaleString('en-US')} characters. If your change would pass that, make room first: merge repeated rules or move detail to \`references/\`.
- Leave the front matter alone except to correct the \`description\`. Don't add fields or a version.`;

export function learnPrompt(reasons: string[], opts: { step?: string; usage?: UsageNote } = {}): string {
  const { step, usage } = opts;
  const opening = reasons.length
    ? `This ${step ? 'step' : 'run'} had trouble: ${reasons.join('; ')}.

Before you stop: if a change to the instructions you followed would prevent this next time, make it now with the edit tools.`
    : `This ${step ? 'step' : 'run'} is done. Before you stop, look back at it once: did you hit a wrong selector, URL, command or assumption, retry something, find a workaround, take a slow path you would skip next time, or learn a fact about this project the instructions didn't give you?

Only if writing that down would make the next run faster, cheaper or more reliable, make the change now with the edit tools. Don't rewrite what already worked, and don't add general advice: only what this run actually discovered.`;
  const where = step
    ? `That means only this step's part of the skill (its "### Step: ${step}" part, or "### Every step" when it applies to every step), or a script in the skill's folder that this step runs.`
    : 'That means the skill this run used (its SKILL.md, or a script in its folder that the skill runs) or another instruction (.md) file it used.';
  // Steps only feed their job's main session, whose own turn keeps the memory.
  const memory = step ? '' : `\n\n${MEMORY_LEARN_NOTE}`;
  return `${opening}${usage ? `\n\n${usageParagraph(usage, step)}` : ''}

${where} Keep it small and specific: a corrected selector or URL, a missing step, a known trap and how to get past it, a fixed bug in a script, a cheaper way to do the same work. A new script goes in the skill's \`scripts/\` folder, with SKILL.md saying when and how to run it.

${SKILL_EDIT_RULES}${memory}

Do not repeat the task, open the browser or call other services. Do not create new skills.

Reply with exactly NONE if nothing should change. Otherwise reply with one line per file you changed: \`<path>: <what changed>\`.`;
}

/** True when the learning turn changed nothing. */
export const isNoLesson = (text: string | undefined) => !text?.trim() || /^\s*NONE\b/i.test(text);

/** First line of every run's system prompt, so Claude knows the name people call it by. */
export const identityPrompt = (agentName: string) => `Your name is ${agentName}.`;

/** Absolute paths of a run's folders (runner/workspace.ts). */
export interface RunFolders {
  scratch: string;
  jobData?: string;
}

/** Tells Claude where its folders are, since the Write tool needs absolute paths. */
export function foldersNote(folders: RunFolders): string {
  const lines = [
    `- Scratch folder (\`$TARA_SCRATCH\`): ${folders.scratch}. Temporary files only; deleted automatically a few days after this session's last use.`,
  ];
  if (folders.jobData)
    lines.push(
      `- Job data folder (\`$TARA_JOB_DATA\`): ${folders.jobData}. Kept between runs, for data this job needs next time.`,
    );
  return `Your folders:\n${lines.join('\n')}`;
}

/** The card a decision was made on, passed along so a session that never saw it (a handoff) knows it. */
export interface DecidedCard {
  title: string;
  body: string;
  /** Rejected, skipped or otherwise not approved. */
  declined: boolean;
  /** The run's handoff notes for whoever acts on the decision (`request_approval` `handoff`). */
  handoff?: string;
  /** The card's item id: a run acting on it that doesn't finish marks it failed (`unfinished`). */
  itemId?: string;
  kind?: string;
  /** The option the person chose, and their note: shown at the top of the new thread. */
  option?: string;
  note?: string;
}

/**
 * The first reply in a new thread that acts on a decision: the card's question and what the person
 * chose, so the thread reads on its own without opening the earlier one.
 */
export function decidedCardPost(card: DecidedCard, earlierUrl?: string): string {
  const head = `📝 *${card.title}*${earlierUrl ? ` · <${earlierUrl}|earlier session>` : ''}`;
  const chose = card.option
    ? `${card.declined ? '❌' : '✅'} You chose *${card.option}*${card.note?.trim() ? `\nNote: ${card.note.trim()}` : ''}`
    : '';
  return [head, card.body.trim(), chose].filter(Boolean).join('\n\n');
}

/**
 * The last line in the earlier thread once the new thread acting on its decision has finished: what
 * happened there (the reply's first line), so the earlier thread shows how it ended without opening the
 * new one.
 */
export function decisionResultPost(
  title: string,
  run: { status: string; output?: string; error?: string },
  newUrl?: string,
): string {
  const ok = run.status === 'ok' || run.status === 'silent';
  const said = (ok ? run.output : run.error || run.output)
    ?.split('\n')
    .map((l) => l.trim())
    .find((l) => l && l !== '---');
  const what = said ? said.slice(0, 300) : ok ? 'finished without a written reply' : `ended: ${run.status}`;
  const where = newUrl ? `<${newUrl}|the new session>` : 'the new session';
  return `🏁 "${title}" in ${where}: ${what}`;
}

const cardSection = (card: DecidedCard) =>
  `## The card\n### ${card.title}\n${card.body.trim() || '(no details)'}${
    card.handoff?.trim() ? `\n\n## Handoff notes from the run that raised it\n${card.handoff.trim()}` : ''
  }`;

/** The run that raised a card, for a session acting on its decision in a new thread. */
export interface EarlierRun {
  /** Its thread's page. */
  url?: string;
  sessionId?: string;
  harness?: Harness;
}

/**
 * The first prompt of the fresh session that acts on a decision in a new `Run` thread: the card, its
 * handoff notes and the decision, and where the earlier run is in case the notes leave something out.
 * For a job, also its instructions and folders; a chat gets its folders and memory from the manager.
 */
export function buildDecisionPrompt(
  card: DecidedCard,
  decision: string,
  opts: {
    job?: Pick<JobConfig, 'id' | 'name' | 'skills' | 'steps'>;
    earlier?: EarlierRun;
    folders?: RunFolders;
  } = {},
): string {
  const { job, earlier, folders } = opts;
  const what = job ? `the job "${job.name}"` : 'a conversation';
  const transcript =
    earlier?.sessionId &&
    (earlier.harness === 'agy'
      ? `Its session was the agy conversation \`${earlier.sessionId}\`.`
      : `Its session was \`${earlier.sessionId}\`: the Claude Code transcript \`${earlier.sessionId}.jsonl\` under \`~/.claude/projects/\` (the folder named after this project's path).`);
  const where = [earlier?.url ? `The earlier thread: ${earlier.url}.` : '', transcript ?? '']
    .filter(Boolean)
    .join(' ');
  const parts = [
    `A person decided on an approval card raised by ${what}. You act on that decision here, in a new session and a new thread: you don't have the earlier conversation. The card, its handoff notes and the project memory are what you have. Act on the decision only: everything else that run did is already done, so never redo it.${
      card.declined
        ? " The card was not approved: don't do what it proposed. Do only what the note asks, if anything, and say in one line what you did."
        : ''
    }`,
    cardSection(card),
    `## The decision\n${decision}`,
  ];
  if (where)
    parts.push(
      `## If something is missing\n${where} Read it only when the card and its notes leave out something you need (an id, a link, a file), and only the part you need.`,
    );
  if (job)
    parts.push(
      `## The job's instructions\nThe \`${job.skills[0]}\` skill says how ${what} works (the Skill tool, or its SKILL.md): load it for how to carry out the decision, not to run the whole job again.`,
    );
  if (folders) parts.push(foldersNote(folders));
  return parts.join('\n\n');
}

/**
 * The first prompt of a session a decision hands the run over to (job `handoff`): it has none of the
 * run's history, so it gets the card, the decision and the job's own instructions.
 */
export function buildHandoffPrompt(
  job: JobConfig,
  from: Harness,
  card: DecidedCard,
  decision: string,
  folders: RunFolders,
): string {
  return [
    `This run of the job "${job.name}" ran on ${from} until now. It continues here, in a new session, after a decision on one of its approval cards. You don't have the earlier conversation: the card below and the job's instructions are what you have. Act on the decision only; the rest of the run is already done.`,
    cardSection(card),
    `## The decision\n${decision}`,
    `## The job's instructions\n${jobInstructions(job)}`,
    foldersNote(folders),
  ].join('\n\n');
}

/** A later decision in a handed-over session: that session never saw this card, so it comes along. */
export const decisionWithCard = (card: DecidedCard, decision: string) =>
  `${cardSection(card)}\n\n${decision}`;

/** What the main session is told to do: the job's section in its first skill. */
export function jobInstructions(job: Pick<JobConfig, 'id' | 'name' | 'skills' | 'steps'>): string {
  const steps =
    job.steps.length > 0
      ? ' Its "### Step" parts were done by the sessions before you (their output is above): do the rest.'
      : '';
  return `Run the job "${job.name}" (\`${job.id}\`): do what the "## Job" section of the \`${job.skills[0]}\` skill says (in an older skill: "## Job: \`${job.id}\`"), with the rest of that skill.${steps}`;
}

/** What one step's session is told to do: its part of the job's section. */
export function stepInstructions(
  job: Pick<JobConfig, 'id' | 'name' | 'skills'>,
  step: Pick<JobConfig['steps'][number], 'name' | 'skill'>,
): string {
  const skill = step.skill ?? job.skills[0];
  return `This is the step "${step.name}" of the job "${job.name}" (\`${job.id}\`). Load the \`${skill}\` skill (the Skill tool, or its SKILL.md). In its "## Job" section (in an older skill: "## Job: \`${job.id}\`"), do only the "### Step: ${step.name}" part (and the "### Every step" part, if there is one); the rest of that section is for the session after the steps.`;
}

/** The user prompt for one run: approved items and step output, then what to do, its skills and folders. */
export function buildJobPrompt(
  job: JobConfig,
  folders?: RunFolders,
  items?: Item[],
  /** The `## Step Output` section from the job's steps. */
  stepOutput?: string,
  /** What the person who started the run asked for (`POST /jobs/<p>/<id>/run` `note`). */
  note?: string,
): string {
  const parts: string[] = [];
  if (items?.length) parts.push(approvedItemsBlock(items));
  if (stepOutput) parts.push(stepOutput);
  parts.push(jobInstructions(job));
  if (note) parts.push(`The person who started this run asked:\n\n${note}`);
  if (job.skills.length > 1) {
    parts.push(
      `Skills for this job: ${job.skills.map((s) => `\`${s}\``).join(', ')}. ` +
        'Load each one before you start (the Skill tool, or its SKILL.md) and follow it.',
    );
  }
  if (folders) parts.push(foldersNote(folders));
  return parts.join('\n\n');
}

/** What went wrong when the job says it could not be done (the reply starts with ❌), else undefined. */
export function failedReply(text: string): string | undefined {
  const trimmed = text.trim();
  return trimmed.startsWith('❌')
    ? trimmed.slice('❌'.length).trim() || 'The job reported a failure.'
    : undefined;
}

const HEADLINE_MAX = 600;

/** Splits a reply into the channel headline and the thread details (at a line containing only `---`). */
export function splitHeadline(text: string): { headline: string; details: string } {
  const { headline, details } = splitAtSeparator(text);
  if (!hasTable(headline)) return { headline, details };
  // The status line can't show a table: it moves to the details, with what follows it.
  const lines = headline.split('\n');
  const at = lines.findIndex((l) => l.trim().startsWith('|'));
  return {
    headline: lines.slice(0, at).join('\n').trim(),
    details: [lines.slice(at).join('\n').trim(), details].filter(Boolean).join('\n\n'),
  };
}

export function splitAtSeparator(text: string): { headline: string; details: string } {
  const trimmed = text.trim();
  const match = /^\s*-{3,}\s*$/m.exec(trimmed);
  if (match) {
    return {
      headline: trimmed.slice(0, match.index).trim(),
      details: trimmed.slice(match.index + match[0].length).trim(),
    };
  }
  if (trimmed.length <= HEADLINE_MAX) return { headline: trimmed, details: '' };
  const firstBreak = trimmed.indexOf('\n\n');
  const cut =
    firstBreak > 0 && firstBreak <= HEADLINE_MAX ? firstBreak : trimmed.lastIndexOf('\n', HEADLINE_MAX);
  const at = cut > 0 ? cut : HEADLINE_MAX;
  return { headline: trimmed.slice(0, at).trim(), details: trimmed.slice(at).trim() };
}

/** What a queue hands its executor job: exactly these approved items, as a person approved them. */
export function approvedItemsBlock(items: Item[]): string {
  const list = items.map((i) => ({
    id: i.id,
    kind: i.kind,
    key: i.key,
    title: i.title,
    window: i.window,
    fields: Object.fromEntries(i.fields.map((f) => [f.key, f.value])),
    // What each field is, when its key doesn't say (e.g. a form question behind `q3`).
    labels: Object.fromEntries(i.fields.filter((f) => f.label !== f.key).map((f) => [f.key, f.label])),
    note: i.reply,
  }));
  return `## Approved items
A person approved exactly these ${items.length === 1 ? 'item' : `${items.length} items`} (with any edits). Handle them in order and nothing else. Report each one with \`finish_item\` as soon as it is done (done with the result, or failed with why); an item you don't report is marked failed and never runs again.

\`\`\`json
${JSON.stringify(list, null, 2)}
\`\`\``;
}
