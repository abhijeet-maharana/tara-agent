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
 * Besides this list, any name ending in _API_KEY, _TOKEN, _SECRET or _PASSWORD (SECRET_NAME) is dropped,
 * so a key tara-agent gains later can't reach runs by being left off the list. That matters twice: a
 * run's shell commands could print it, and with `claude.runAs` the whole environment is in sudo's
 * command line, which `ps` shows to every user of the machine (runner/as-user.ts).
 */
const STRIPPED = [
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'TARA_HTTP_TOKEN',
  'TARA_ADMIN_TOKEN',
  'APPROVAL_SEAL_KEY',
  'TARA_VAULT_KEY',
  'TARA_VOICE_API_KEY',
  'TARA_PICKER_API_KEY',
  'TARA_LIVE_API_KEY',
  'TARA_ANTHROPIC_API_KEY',
  'TARA_GITHUB_TOKEN',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'CLAUDECODE',
];
const SECRET_NAME = /_(API_KEY|TOKEN|SECRET|PASSWORD)$/;

export function buildChildEnv(
  parent: NodeJS.ProcessEnv,
  billing: ProjectConfig['billing'],
): NodeJS.ProcessEnv {
  const env = { ...parent };
  for (const key of STRIPPED) delete env[key];
  for (const key of Object.keys(env)) if (SECRET_NAME.test(key)) delete env[key];
  if (billing === 'api') {
    if (!parent.ANTHROPIC_API_KEY) throw new Error('billing is "api" but ANTHROPIC_API_KEY is not set');
    env.ANTHROPIC_API_KEY = parent.ANTHROPIC_API_KEY;
    delete env.TARA_CLAUDE_OAUTH_TOKEN_FILE;
  }
  return env;
}
