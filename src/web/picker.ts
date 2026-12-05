import { type JobRef, matchJob } from '../sessions/job-match.js';
import { type CompletionOptions, complete } from './completion.js';

/**
 * "Auto" on the Inbox's chat box: which project a new chat belongs to, so the owner need not choose.
 * A "run <job>" message that names one project's job goes there without a model; anything else asks a
 * small fast model (`picker` in the host config) with each project's title, `about` and job names.
 * The thread then says what was picked and offers the other projects (src/agent.ts, `tara:move`).
 */

export interface PickCandidate {
  name: string;
  title: string;
  /** What the project covers, from its `.tara/config.json`. */
  about?: string;
  jobs: JobRef[];
}

export interface Pick {
  project: string;
  /** only: one project; job: a "run <job>" match; model: the picker model; default: none answered. */
  how: 'only' | 'job' | 'model' | 'default';
}

/** The Inbox's "Auto" choice, sent as the project. */
export const AUTO_PROJECT = 'auto';

/** Job names shown to the model per project: enough to tell projects apart, short enough to be fast. */
const JOBS_SHOWN = 40;
const MESSAGE_MAX = 4_000;
const TIMEOUT_MS = 6_000;

export function pickerPrompt(text: string, candidates: PickCandidate[]): string {
  const list = candidates
    .map((c) => {
      const jobs = c.jobs
        .slice(0, JOBS_SHOWN)
        .map((j) => j.name)
        .join(', ');
      return `- ${c.name} (${c.title})${c.about ? `: ${c.about}` : ''}${jobs ? `\n  Jobs: ${jobs}` : ''}`;
    })
    .join('\n');
  return `Pick the project this message to an assistant belongs to.

Projects:
${list}

Message:
"""
${text.slice(0, MESSAGE_MAX)}
"""

Reply with the project name only, one of: ${candidates.map((c) => c.name).join(', ')}.`;
}

/** The project a model's answer names, if exactly one. */
export function answerProject(answer: string, candidates: PickCandidate[]): string | undefined {
  const plain = answer
    .toLowerCase()
    .replace(/[`*"'.]/g, '')
    .trim();
  const exact = candidates.find((c) => c.name === plain);
  if (exact) return exact.name;
  const named = candidates.filter((c) => new RegExp(`(^|[^a-z0-9-])${c.name}($|[^a-z0-9-])`).test(plain));
  return named.length === 1 ? named[0]?.name : undefined;
}

export async function pickProject(
  text: string,
  candidates: PickCandidate[],
  model?: CompletionOptions,
  fetchImpl: typeof fetch = fetch,
): Promise<Pick> {
  const [first] = candidates;
  if (!first) throw new Error('No projects to pick from');
  if (candidates.length === 1) return { project: first.name, how: 'only' };
  const byJob = candidates.filter((c) => matchJob(text, c.jobs));
  if (byJob.length === 1 && byJob[0]) return { project: byJob[0].name, how: 'job' };
  if (model) {
    const answer = await complete(model, pickerPrompt(text, candidates), TIMEOUT_MS, fetchImpl);
    const project = answer && answerProject(answer, candidates);
    if (project) return { project, how: 'model' };
  }
  return { project: first.name, how: 'default' };
}
