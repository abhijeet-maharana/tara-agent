import type { ProjectConfig } from '../config/schema.js';

/**
 * Variables never passed to the CLI. Credentials: the CLI must use its own login (or the API key when a
 * project opts into API billing), never a token tara-agent happens to have. The one exception is opt-in:
 * `TARA_CLAUDE_OAUTH_TOKEN_FILE`, a file holding a `claude setup-token` token (for a run user that can't
 * keep a login file, e.g. on macOS, where logins live in a keychain services can't open). Only its path
 * passes here; spawnCli (runner/run.ts) reads it and writes it to the CLI's fd 3 through a pipe, so the token is never in
 * a command line, sudo's log or the run's environment (where any shell command could print it).
 * CLAUDECODE: set when tara-agent itself runs inside a Claude Code session, which would make the child
 * think it is nested.
 */
const STRIPPED = [
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'SLACK_BOT_TOKEN',
  'SLACK_APP_TOKEN',
  'SLACK_USER_TOKEN',
  'TARA_HTTP_TOKEN',
  'TARA_ADMIN_TOKEN',
  'APPROVAL_SEAL_KEY',
  'TARA_VAULT_KEY',
  'TARA_VOICE_API_KEY',
  'TARA_LIVE_API_KEY',
  'TARA_ANTHROPIC_API_KEY',
  'TARA_GITHUB_TOKEN',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'CLAUDECODE',
];

export function buildChildEnv(
  parent: NodeJS.ProcessEnv,
  billing: ProjectConfig['billing'],
): NodeJS.ProcessEnv {
  const env = { ...parent };
  for (const key of STRIPPED) delete env[key];
  if (billing === 'api') {
    if (!parent.ANTHROPIC_API_KEY) throw new Error('billing is "api" but ANTHROPIC_API_KEY is not set');
    env.ANTHROPIC_API_KEY = parent.ANTHROPIC_API_KEY;
    delete env.TARA_CLAUDE_OAUTH_TOKEN_FILE;
  }
  return env;
}
