# Deploying with undo

`deploy/release/` deploys tara-agent and your projects' own services to the host, with automatic rollback.

```
<base>/releases/20261124-103122/   one folder per deploy (the newest 5 are kept)
<base>/releases/20261124-110405/
<base>/current -> releases/20261124-110405     what the unit runs (WorkingDirectory)
<base>/releases.log                            every deploy and its result
```

## What a deploy does

1. **New release folder.** Dependencies are carried over from the live release as hard links, so nothing is downloaded unless the lockfile changed.
2. **Copy** the files listed in the repo's `.tara/deploy.json` from your machine straight into it (rsync). Deploying on the host itself (host `local`, or the machine's own name) runs without ssh, but only committed files ship: the host's checkout may be writable by other users (the run user), so a copied path with uncommitted changes stops the deploy before a release is made. `--allow-dirty` deploys them anyway and lists each file; use it only after reading `git diff` and knowing who made every change. For tara-agent itself, the drain waits for running jobs before the restart either way.
3. **Install, build, check.** `npm ci` only when the lockfile changed (otherwise the package's `prepare` script, as `npm ci` would). Then the `build` and `check` npm scripts. A failure stops here: nothing switched, the folder is deleted.
4. **Wait until it is safe to restart:** `waitFor` (e.g. no job of the project running) and, for tara-agent, a drain (no new runs start; wait until nothing runs).
5. **Switch** `current` to the new folder (one rename) and restart the unit (systemd or launchd, [below](#linux-and-macos)).
6. **Health check.** When the health URL doesn't answer OK in time, `current` goes back to the release before, the unit restarts, and the deploy reports the rollback.
7. **Report back to the chat (tara-agent only).** A deploy started from a tara-agent chat (`TARA_THREAD` set) can't be watched by that chat: its turn must end before the drain finishes, and the restart ends its process. So `tara-release` continues that thread with the outcome (`POST /threads/message`, admin token), and the session checks it and replies. Start such a deploy detached (its own session, so the end of the turn doesn't stop it) as the turn's last step.

The release folders are read-only for everyone but the deploying user, so a service's own user and the Claude run user can read the code but never change what runs next.

## Commands

On your machine, in the project repo:

```sh
tara-deploy <service>                       # link deploy/release/tara-deploy.mjs into your PATH as tara-deploy
tara-deploy <service> --no-activate         # copy only
tara-deploy <service> --allow-dirty         # on the host: ship uncommitted changes too (read the diff first)
node deploy/release/tara-deploy.mjs tara-agent --config deploy/release/tara-agent.json --host <host>   # tara-agent itself
```

On the host:

```sh
tara-release list                  # releases per service, * = live
tara-release rollback <service>    # back to the last healthy release before the live one
```

A rollback only moves `current`: a unit file the newer release changed stays installed. The old one is kept in `/var/backups/<unit file>.<release id>`; put it back by hand for a unit or user change.

## Linux and macOS

`tara-release` picks the service manager by platform. The contract other repos rely on:

| | Linux (systemd) | macOS (launchd) |
|---|---|---|
| `unit` in `services.json` | unit name, `shop-api.service` | label, `shop-api` |
| Unit file (`unitFile` in `.tara/deploy.json`) | `/etc/systemd/system/<unit>` | `/Library/LaunchDaemons/<label>.plist` |
| Install a changed one | backup, `install -o root -g root -m 644`, `daemon-reload` | backup, `install -o root -g wheel -m 644`; at the restart `launchctl bootout system/<label>` (not loaded is fine), `bootstrap system <plist>`, `kickstart` |
| Restart | `sudo -n systemctl restart <unit>` | `sudo -n launchctl kickstart -k system/<label>` |
| State (`tara-release list`) | `systemctl is-active` | `launchctl print system/<label>` |

On macOS, loading a changed plist stops the job, so it happens at the restart, after the drain. A job that isn't loaded (a first install) is loaded instead of restarted, and a service that doesn't answer at all has nothing to drain, so the first deploy of tara-agent itself brings it up. Homes are `/Users/<user>`, Node is Homebrew's (from `PATH`; `tara-deploy` adds `/opt/homebrew/bin` and `/usr/local/bin` to the remote command's `PATH`). A service plist follows the rules in the [README's macOS section](../README.md#on-macos-launchd): `PATH` with `/opt/homebrew/bin`, secrets through `tara-env-exec`, `NumberOfFiles` 65536, `KeepAlive` `SuccessfulExit: false` with `ThrottleInterval` 10, logs in `/Library/Logs/tara-agent/<label>.log`.

## Set up

On the host:

```sh
sudo install -o root -g root -m 755 deploy/release/tara-release.mjs /usr/local/bin/tara-release   # macOS: -g wheel
sudo cp examples/services.json /etc/tara-agent/services.json     # then edit
```

`examples/services.json` has Linux services (`shop-api.service`) and a macOS one (`notes-app`, a launchd label). Make each service's own OS user with `sudo deploy/add-service-user.sh <user> <home> [<log label>...]` (macOS: a hidden role account plus its log files in `/Library/Logs/tara-agent/`; Linux: a system user). Then point each unit's `WorkingDirectory` (plist key of the same name) at `<base>/current/...` and deploy once (the first `new` makes `<base>` itself with `sudo -n install -d`, owned by the deploying user, so `/opt` can stay root's). A `unitFile` must fit the host: a `.plist` on macOS, a systemd unit on Linux; anything else is refused before a release is made. `seedFrom` lets the first release reuse the dependencies of an older single copy.

In each project repo, `.tara/deploy.json`:

```json
{
  "host": "myhost",
  "services": {
    "shop-api": {
      "copy": [{ "from": "api/", "to": "shop/api/", "exclude": ["node_modules", ".env*"] }],
      "install": ["shop/api"],
      "build": ["build"],
      "check": ["typecheck"],
      "unitFile": "shop/api/shop-api.service"
    }
  }
}
```

`install` and `unitFile` are paths inside the release (on a macOS host `unitFile` is a `.plist`); `build` and `check` are npm script names. Nothing else from the repo is run.

## Database changes

A rollback switches the code back, not the data. When a release migrates a database and is then rolled back, the older code refuses the newer schema (tara-agent says so at start, with the path of the copy). Right before it migrates, tara-agent copies its database to `<stateDir>/pre-migration/tara-v<old version>-<time>.db` (`VACUUM INTO`, the newest three kept). To go back: stop tara-agent, put that copy in place of `tara.db` (and remove `tara.db-wal` and `tara.db-shm`), then start the older release. Or deploy a fix forward.
