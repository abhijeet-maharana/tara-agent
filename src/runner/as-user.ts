import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, chownSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * Running Claude (and pre-run scripts) as another OS user than tara-agent itself (host
 * `claude.runAs`). tara-agent keeps its database and secrets (the approvals key and seal key) where
 * that user can't read them, so a run can never approve its own drafts. It needs one sudoers rule:
 *   Defaults:tara-agent !use_pty, closefrom_override
 *   tara-agent ALL=(<runAs>) NOPASSWD: ALL
 * (`closefrom_override` lets the Claude token through on fd 3, see runner/run.ts.)
 * See docs/security.md.
 */

export interface RunAs {
  user: string;
  home: string;
  gid: number;
}

/** Looks the user up once at startup (home and primary group): getent on Linux, the directory service on macOS. */
export function resolveRunAs(user: string): RunAs {
  let home: string | undefined;
  let gid: string | undefined;
  if (process.platform === 'darwin') {
    // "NFSHomeDirectory: /Users/tara\nPrimaryGroupID: 20"; it fails for an unknown user.
    let out = '';
    try {
      out = execFileSync(
        '/usr/bin/dscl',
        ['.', '-read', `/Users/${user}`, 'NFSHomeDirectory', 'PrimaryGroupID'],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      );
    } catch {}
    home = /^NFSHomeDirectory:\s*(\S.*)$/m.exec(out)?.[1]?.trim();
    gid = /^PrimaryGroupID:\s*(-?\d+)/m.exec(out)?.[1];
  } else {
    const line = execFileSync('getent', ['passwd', user], { encoding: 'utf8' }).trim();
    [, , , gid, , home] = line.split(':');
  }
  if (!home || gid === undefined) throw new Error(`claude.runAs: no user "${user}"`);
  return { user, home, gid: Number(gid) };
}

/**
 * Lets `runAs` (and tara-agent, the owner) read a run file, or list and enter a run folder, and nobody
 * else: mode 600 / 700 plus an ACL entry for that one user. Run files hold the run's token (its MCP
 * config) and prompt; through the shared group instead, a job running as one user could read the files
 * of a chat running as another and act in that chat with its token. Where ACLs don't work (no `setfacl`,
 * a filesystem without them) it falls back to the run user's group.
 */
export function readableBy(target: string, runAs: RunAs, folder = false): void {
  chmodSync(target, folder ? 0o700 : 0o600);
  try {
    if (process.platform === 'darwin')
      execFileSync(
        '/bin/chmod',
        ['+a', `user:${runAs.user} allow ${folder ? 'list,search' : 'read'}`, target],
        {
          stdio: 'ignore',
        },
      );
    else
      execFileSync('setfacl', ['-m', `u:${runAs.user}:${folder ? 'rx' : 'r'}`, target], { stdio: 'ignore' });
  } catch {
    chownSync(target, process.getuid?.() ?? -1, runAs.gid);
    chmodSync(target, folder ? 0o750 : 0o640);
  }
}

/**
 * A second run user (host `claude.chatRunAs`). Run files (system prompt, MCP config) are shared
 * through one group, `claude.runAs`'s, so this user must be in it: tara-agent can only give files to a
 * group it is in.
 */
export function resolveChatRunAs(user: string, main: RunAs | undefined): RunAs {
  const own = resolveRunAs(user);
  if (!main) return own;
  const groups = execFileSync('/usr/bin/id', ['-G', user], { encoding: 'utf8' })
    .trim()
    .split(/\s+/)
    .map(Number);
  if (!groups.includes(main.gid))
    throw new Error(`"${user}" is not in ${main.user}'s group (${main.gid}), which shares the run files`);
  return { ...own, gid: main.gid };
}

/**
 * The command that runs `bin args` as the other user with exactly `env` (sudo resets the
 * environment, so it is passed through `env -i`). The child stays in sudo's process group, so
 * stopping the group stops it. `keepFd3`: sudo closes every descriptor above stderr by default;
 * `-C 4` keeps fd 3 open (the Claude token, see runner/run.ts).
 */
export function asUser(
  bin: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  runAs: RunAs,
  keepFd3 = false,
): { bin: string; args: string[]; env: NodeJS.ProcessEnv } {
  const childEnv = { ...env, HOME: runAs.home, USER: runAs.user, LOGNAME: runAs.user };
  const pairs = Object.entries(childEnv)
    .filter((e): e is [string, string] => e[1] !== undefined)
    .map(([k, v]) => `${k}=${v}`);
  return {
    bin: 'sudo',
    args: [
      '-n',
      ...(keepFd3 ? ['-C', '4'] : []),
      '-u',
      runAs.user,
      '--',
      '/usr/bin/env',
      '-i',
      ...pairs,
      bin,
      ...args,
    ],
    env: { PATH: env.PATH ?? '/usr/local/bin:/usr/bin:/bin' },
  };
}

/**
 * Signals a process group. Members owned by the other user can't be signalled by tara-agent, so the
 * same signal is also sent as that user.
 */
export function signalGroup(pid: number, signal: NodeJS.Signals, runAs?: RunAs): void {
  try {
    process.kill(-pid, signal);
  } catch {}
  if (runAs) execFile('sudo', ['-n', '-u', runAs.user, '/bin/kill', `-${signal}`, '--', `-${pid}`], () => {});
}

/**
 * Copies a Claude session's transcript from one user's config folder to another's, so the other user
 * can resume it (`claude.chatRunAs` taking over a thread). Each side goes through sudo as its owner:
 * Claude keeps transcripts readable by their owner only.
 */
export async function copySession(
  from: { file: string; user?: RunAs },
  to: { file: string; user: RunAs },
): Promise<void> {
  // Already there (a session that ran as that user before, e.g. under an earlier setup): nothing to copy.
  const there = await execFileAsync('sudo', ['-n', '-u', to.user.user, '/bin/test', '-f', to.file]).then(
    () => true,
    () => false,
  );
  if (there) return;
  const data = from.user
    ? (
        await execFileAsync('sudo', ['-n', '-u', from.user.user, '/bin/cat', '--', from.file], {
          encoding: 'buffer',
          maxBuffer: 1 << 30,
        })
      ).stdout
    : await readFile(from.file);
  await new Promise<void>((resolve, reject) => {
    const child = execFile(
      'sudo',
      [
        '-n',
        '-u',
        to.user.user,
        '/bin/sh',
        '-c',
        'umask 077 && mkdir -p "$(dirname "$1")" && cat > "$1"',
        'sh',
        to.file,
      ],
      (err) => (err ? reject(err) : resolve()),
    );
    child.stdin?.end(data);
  });
}

/** For a session that runs as the chat user (`claude.chatRunAs`): it may do what needs rights itself. */
export const ownUserPrompt = (user: string) =>
  `This conversation runs as the OS user \`${user}\`, with that user's rights (sudo too, if it has it): do what needs them yourself instead of raising \`request_privileged\` or asking a person to run a command.`;
