#!/usr/bin/env -S node --no-warnings
/**
 * tara-deploy: deploys one service of a project repo to its host, with automatic rollback.
 *
 *   node deploy/release/tara-deploy.mjs <service> [--repo <dir>] [--config <file>] [--host <ssh host>] [--no-activate] [--allow-dirty]
 *
 * Reads <repo>/.tara/deploy.json (default repo: the current folder; --config for another file, e.g.
 * deploy/release/tara-agent.json, which deploys tara-agent itself):
 *
 *   { "host": "myhost",
 *     "services": {
 *       "shop-api": {
 *         "copy": [ { "from": "api/", "to": "shop/api/", "exclude": ["node_modules", ".env*"] } ],
 *         "install": ["shop/api"],          folders to `npm ci` (only when the lockfile changed)
 *         "build": ["build"],               npm scripts run in the app folder before the switch
 *         "check": ["typecheck"],           same, after the build; a failure stops the deploy
 *         "app": "shop/api",                the app folder (default: the first install folder)
 *         "unitFile": "shop/api/shop-api.service"   installed when it changed (optional; on a macOS
 *                                                     host a launchd .plist) } } }
 *
 * Then, on the host (tara-release, see deploy/release/tara-release.mjs): makes a release folder, copies
 * the files into it with rsync, installs, builds, checks, switches, restarts and checks health, and
 * rolls back by itself when the new release isn't healthy. The code goes from this machine straight to
 * the release folder.
 *
 * On the host itself (host "local", or this machine's name) nothing goes over ssh, and by default only
 * committed files are deployed: the host's checkout may be writable by other users (the run user), so a
 * copied path with uncommitted changes stops the deploy. `--allow-dirty` deploys them anyway and lists
 * each one: use it only after reading `git diff` and knowing who made every change.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';

function fail(message, code = 2) {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const repo = path.resolve(opt('--repo') ?? '.');
const hostArg = opt('--host');
const configFile = path.resolve(repo, opt('--config') ?? path.join('.tara', 'deploy.json'));
const noActivate = args.includes('--no-activate');
const allowDirty = args.includes('--allow-dirty');
const name = args.find((a) => !a.startsWith('--'));
if (!name) fail('usage: tara-deploy.mjs <service> [--repo <dir>] [--config <file>] [--host <ssh host>] [--no-activate] [--allow-dirty]');

let config;
try {
  config = JSON.parse(readFileSync(configFile, 'utf8'));
} catch (err) {
  fail(`Cannot read ${configFile}: ${err.message}`);
}
const svc = config.services?.[name];
if (!svc) fail(`No service "${name}" in ${configFile} (have: ${Object.keys(config.services ?? {}).join(', ')})`);
const host = hostArg ?? config.host;
if (!host) fail(`No host: set "host" in ${configFile} or pass --host`);
const spec = JSON.stringify({
  install: svc.install ?? [],
  build: svc.build ?? [],
  check: svc.check ?? [],
  app: svc.app,
  unitFile: svc.unitFile,
});

const local = host === 'local' || host === hostname().split('.')[0];

if (local) {
  const dirty = (svc.copy ?? []).flatMap((c) => {
    const src = path.join(repo, c.from);
    const cwd = c.from.endsWith('/') ? src : path.dirname(src);
    const st = spawnSync('git', ['-C', cwd, 'status', '--porcelain', '--', src], { encoding: 'utf8' });
    if (st.status !== 0) fail(`${c.from} is not in a git checkout: on the host itself only committed files are deployed`);
    return st.stdout.split('\n').filter(Boolean).map((line) => `  ${cwd}: ${line}`);
  });
  if (dirty.length && !allowDirty)
    fail(
      `Uncommitted changes in what would be deployed; commit them, or read the diff and pass --allow-dirty:\n${dirty.join('\n')}`,
    );
  if (dirty.length) console.log(`→ deploying uncommitted changes (--allow-dirty):\n${dirty.join('\n')}`);
}

// A command over ssh gets a bare PATH; on macOS that misses Homebrew's node and npm, and /usr/local/bin.
const onHost = (command, input, inherit = false) => {
  const line = `PATH="/opt/homebrew/bin:/usr/local/bin:$PATH" ${command}`;
  return spawnSync(local ? 'sh' : 'ssh', local ? ['-c', line] : ['-o', 'BatchMode=yes', host, line], {
    input,
    encoding: 'utf8',
    stdio: ['pipe', inherit ? 'inherit' : 'pipe', 'inherit'],
  });
};

const made = onHost(`tara-release new ${name}`, spec);
if (made.status !== 0) fail(`tara-release new failed on ${host}`, 1);
const dir = made.stdout.trim().split('\n').at(-1);
const id = path.basename(dir);
console.log(`→ ${name}: release ${id} on ${host}`);

for (const c of svc.copy ?? []) {
  if (!c.from || !c.to || c.to.split('/').includes('..')) fail(`Bad copy entry: ${JSON.stringify(c)}`);
  const src = path.join(repo, c.from) + (c.from.endsWith('/') ? '/' : '');
  const dest = path.posix.join(dir, c.to);
  const parent = c.to.endsWith('/') ? dest : path.posix.dirname(dest);
  if (onHost(`mkdir -p '${parent}'`).status !== 0) fail(`mkdir failed on ${host}`, 1);
  const excludes = (c.exclude ?? []).flatMap((e) => ['--exclude', e]);
  const target = `${local ? '' : `${host}:`}${dest}${c.to.endsWith('/') ? '/' : ''}`;
  const r = spawnSync('rsync', ['-rlt', '--delete', ...excludes, src, target], {
    stdio: 'inherit',
  });
  if (r.status !== 0) fail(`rsync of ${c.from} failed`, 1);
}
console.log(`→ copied ${svc.copy?.length ?? 0} part(s)`);

if (noActivate) {
  console.log(`Not activated. Later: ${local ? '' : `ssh ${host} `}tara-release activate ${name} ${id}  (with the spec on stdin)`);
  process.exit(0);
}
// From a tara-agent chat: tara-release reports the outcome back to its thread (ssh doesn't pass the env).
const thread = /^[A-Za-z0-9._-]+:[0-9.]+$/.test(process.env.TARA_THREAD ?? '') ? `TARA_THREAD='${process.env.TARA_THREAD}' ` : '';
const act = onHost(`${thread}tara-release activate ${name} ${id}`, spec, true);
process.exit(act.status ?? 1);
