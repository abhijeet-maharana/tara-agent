import type { PermissionMode } from '../config/schema.js';

/** tara's own MCP tools; allowed without asking whatever the permission mode. */
export const TARA_TOOLS = [
  'mcp__tara__request_approval',
  'mcp__tara__send_file',
  'mcp__tara__ask_question',
  'mcp__tara__list_jobs',
  'mcp__tara__run_job',
  'mcp__tara__request_privileged',
];
export const TARA_PERMISSION_TOOL = 'mcp__tara__permission';

export interface ClaudeArgsInput {
  sessionId: string;
  /** true = continue an existing session (`--resume`), false = start it (`--session-id`). */
  resume: boolean;
  /**
   * With `resume`: continue from this assistant message, leaving out what came after it
   * (`--resume-session-at`). An edited message is sent this way.
   */
  resumeAt?: string;
  permissionMode: PermissionMode;
  model?: string;
  /** `--effort` level; omitted uses the model's default. */
  effort?: string;
  allowedTools?: string[];
  /** MCP config file with tara's server (added to the repo's own `.mcp.json` servers). */
  mcpConfig?: string;
  /** Route permission prompts to tara's Allow/Deny buttons. */
  permissionPrompts?: boolean;
  /** Emit text as it is written (`stream_event` deltas), for live streaming onto the dashboard. */
  partialMessages?: boolean;
  /** `--max-budget-usd`: the CLI stops the run once it has spent this much (job `budgetUsd`). */
  maxBudgetUsd?: number;
}

/** Arguments for one headless turn. The prompt goes to stdin and the system prompt in a file (runClaude). */
export function buildClaudeArgs(input: ClaudeArgsInput): string[] {
  const args = ['-p', '--output-format', 'stream-json', '--verbose'];
  if (input.partialMessages) args.push('--include-partial-messages');
  args.push('--permission-mode', input.permissionMode);
  if (input.model) args.push('--model', input.model);
  if (input.effort) args.push('--effort', input.effort);
  if (input.maxBudgetUsd) args.push('--max-budget-usd', String(input.maxBudgetUsd));
  args.push(input.resume ? '--resume' : '--session-id', input.sessionId);
  if (input.resume && input.resumeAt) args.push('--resume-session-at', input.resumeAt);
  if (input.mcpConfig) {
    args.push('--mcp-config', input.mcpConfig);
    if (input.permissionPrompts) args.push('--permission-prompt-tool', TARA_PERMISSION_TOOL);
  }
  const allowed = [...(input.allowedTools ?? []), ...(input.mcpConfig ? TARA_TOOLS : [])];
  // Variadic, so it goes last.
  if (allowed.length) args.push('--allowedTools', ...allowed);
  return args;
}

/**
 * Puts the files the session's edit tools changed back to how they were before one of its messages
 * (`--rewind-files`, a standalone operation: no prompt, no turn). Needs the checkpoints runs keep
 * (`CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING`, runClaude).
 */
export function rewindFilesArgs(sessionId: string, messageUuid: string): string[] {
  return ['-p', '--resume', sessionId, '--rewind-files', messageUuid];
}
