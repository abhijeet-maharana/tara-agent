#!/usr/bin/env bash
# Moves a dedicated-user install (tara-agent and Claude both running as RUN_USER) to split users:
# tara-agent runs as AGENT_USER with its database, config and keys out of RUN_USER's reach, and
# starts Claude and pre-run scripts as RUN_USER through sudo. Run as root. Safe to run again.
#   sudo deploy/split-users.sh            set up (stops and restarts tara-agent)
#   sudo deploy/split-users.sh --rollback back to the single-user unit (the old state is kept; Linux only)
# macOS (launchd): the agent user is the hidden role account _tara-agent (deploy/add-service-user.sh), the run
# user a hidden standard user (made when missing), and tara-agent the LaunchDaemon deploy/launchd/tara-agent.plist,
# which runs the release in RELEASE (default /opt/tara-agent/current, made by tara-deploy; docs/deploy.md).
# Write /etc/tara-agent/config.yaml and /etc/tara-agent.env first on a fresh Mac (nothing to move there). The
# job is loaded once a release exists; before that, the first `tara-deploy tara-agent` loads it.
set -euo pipefail

DARWIN=false
[[ $(uname -s) == Darwin ]] && DARWIN=true
if $DARWIN; then AGENT_USER=${AGENT_USER:-_tara-agent}; else AGENT_USER=${AGENT_USER:-tara-agent}; fi
RUN_USER=${RUN_USER:-tara}
CHECKOUT=${CHECKOUT:-$(cd "$(dirname "$0")/.." && pwd)}
RELEASE=${RELEASE:-/opt/tara-agent/current}
STATE=/var/lib/tara-agent/state
CONFIG=/etc/tara-agent/config.yaml
ENV_FILE=/etc/tara-agent.env
UNIT=/etc/systemd/system/tara-agent.service
PLIST=/Library/LaunchDaemons/tara-agent.plist
LOG=/Library/Logs/tara-agent/tara-agent.log

[[ $EUID -eq 0 ]] || { echo "run as root" >&2; exit 1; }

home_of() {
  if $DARWIN; then dscl . -read "/Users/$1" NFSHomeDirectory | awk '{print $2}'; else getent passwd "$1" | cut -d: -f6; fi
}

# Lets a user through a folder (no listing), and read a whole tree, also what is created in it later.
allow_through() {
  if $DARWIN; then chmod +a "user:$1 allow search" "${@:2}"; else setfacl -m "u:$1:x" "${@:2}"; fi
}
allow_read_tree() {
  if $DARWIN; then
    chmod -R +a "user:$1 allow list,search,read,readattr,readextattr,readsecurity,file_inherit,directory_inherit" "$2"
  else
    setfacl -R -m "u:$1:rX" "$2"
    setfacl -R -d -m "u:$1:rX" "$2"
  fi
}

service_stop() {
  if $DARWIN; then launchctl bootout system/tara-agent 2>/dev/null || true; else systemctl stop tara-agent; fi
}
service_running() {
  if $DARWIN; then launchctl print system/tara-agent 2>/dev/null | grep -q 'state = running'; else systemctl is-active --quiet tara-agent; fi
}

if [[ ${1:-} == --rollback ]]; then
  $DARWIN && { echo "--rollback is Linux only: on macOS tara-agent always runs split" >&2; exit 1; }
  RUN_HOME=$(home_of "$RUN_USER")
  systemctl stop tara-agent
  cp "$CHECKOUT/deploy/systemd/tara-agent-dedicated-user.service" "$UNIT"
  systemctl daemon-reload && systemctl start tara-agent
  echo "Back on the single-user unit (state in ${OLD_STATE:-$RUN_HOME/.local/state/tara-agent}; anything recorded since the split stays in $STATE)."
  exit 0
fi

# 1. The agent user: no login, member of the run user's group (repos, transcripts, scratch).
if $DARWIN; then
  # The run user's own group, so repos can be shared with it (macOS users otherwise share `staff`).
  dscl . -read "/Groups/$RUN_USER" &>/dev/null || dseditgroup -o create -r "$RUN_USER" "$RUN_USER"
  if ! id "$RUN_USER" &>/dev/null; then
    # A standard user that never logs in: hidden, with a random password nobody keeps.
    sysadminctl -addUser "$RUN_USER" -fullName "$RUN_USER (Claude runs)" \
      -GID "$(dscl . -read "/Groups/$RUN_USER" PrimaryGroupID | awk '{print $2}')" \
      -home "/Users/$RUN_USER" -shell /bin/zsh -password "$(openssl rand -base64 24)"
    install -d -o "$RUN_USER" -g "$RUN_USER" -m 750 "/Users/$RUN_USER"
  fi
  dscl . -create "/Users/$RUN_USER" IsHidden 1
  "$CHECKOUT/deploy/add-service-user.sh" "$AGENT_USER" /var/lib/tara-agent
  dseditgroup -o edit -a "$AGENT_USER" -t user "$RUN_USER"
  # The agent's TMPDIR (tara-agent.plist): each run's prompt, MCP config and work folders go there, and
  # the run user must read them. The twin of systemd's PrivateTmp: shared with the run user's group only.
  install -d -o "$AGENT_USER" -g "$RUN_USER" -m 1770 /var/tmp/tara-agent
else
  id "$AGENT_USER" &>/dev/null || useradd --system --home /var/lib/tara-agent --create-home --shell /usr/sbin/nologin "$AGENT_USER"
  usermod -aG "$RUN_USER" "$AGENT_USER"
fi
install -d -o "$AGENT_USER" -g "$AGENT_USER" -m 700 /var/lib/tara-agent "$STATE"
RUN_HOME=$(home_of "$RUN_USER")
OLD_STATE=${OLD_STATE:-$RUN_HOME/.local/state/tara-agent}
OLD_CONFIG=${OLD_CONFIG:-$RUN_HOME/.config/tara-agent/config.yaml}

# 2. sudo to the run user only, without a pty so stopping a run's process group stops Claude too;
#    closefrom_override lets the Claude token file through on fd 3 (sudo -C 4, src/runner/run.ts).
cat >/etc/sudoers.d/tara-agent <<EOF
Defaults:$AGENT_USER !use_pty, closefrom_override
$AGENT_USER ALL=($RUN_USER) NOPASSWD: ALL
EOF
chmod 440 /etc/sudoers.d/tara-agent
visudo -cf /etc/sudoers.d/tara-agent

# 3. The agent must reach its checkout (repos are shared with the run user's group, which it joins).
d=$CHECKOUT
while [[ $d != / ]]; do
  sudo -u "$AGENT_USER" test -x "$d" 2>/dev/null || allow_through "$AGENT_USER" "$d"
  d=$(dirname "$d")
done
# The run user's transcripts stay readable for the dashboard; its login (.credentials.json) does not.
[[ -d $RUN_HOME/.claude/projects ]] || sudo -u "$RUN_USER" mkdir -p "$RUN_HOME/.claude/projects"
allow_through "$AGENT_USER" "$RUN_HOME" "$RUN_HOME/.claude"
allow_read_tree "$AGENT_USER" "$RUN_HOME/.claude/projects"

# 4. Config and keys.
install -d -o root -g "$AGENT_USER" -m 750 /etc/tara-agent
if [[ ! -f $CONFIG ]]; then
  [[ -f $OLD_CONFIG ]] || { echo "no $CONFIG and no $OLD_CONFIG to move: write $CONFIG first (examples/config.yaml)" >&2; exit 1; }
  cp "$OLD_CONFIG" "$CONFIG"
  grep -q '^stateDir:' "$CONFIG" || printf '\nstateDir: %s\n' "$STATE" >>"$CONFIG"
  # runAs under the existing `claude:` block.
  if ! grep -q 'runAs:' "$CONFIG"; then
    awk -v u="$RUN_USER" '{ print } /^claude:[[:space:]]*$/ { print "  runAs: " u }' "$CONFIG" >"$CONFIG.new"
    mv "$CONFIG.new" "$CONFIG"
  fi
fi
chown root:"$AGENT_USER" "$CONFIG" && chmod 640 "$CONFIG"
for key in TARA_ADMIN_TOKEN APPROVAL_SEAL_KEY; do
  grep -q "^$key=" "$ENV_FILE" || echo "$key=$(openssl rand -hex 24)" >>"$ENV_FILE"
done
if $DARWIN; then
  # launchd has no EnvironmentFile: tara-env-exec reads it as the agent user (never as the run user).
  chown root:"$AGENT_USER" "$ENV_FILE" && chmod 640 "$ENV_FILE"
else
  chmod 600 "$ENV_FILE"
fi

# 5. Move the database (stopped, so nothing writes it meanwhile) and switch the unit.
service_stop
if [[ ! -f $STATE/tara.db && -f $OLD_STATE/tara.db ]]; then
  cp -a "$OLD_STATE/." "$STATE/"
  chown -R "$AGENT_USER:$AGENT_USER" "$STATE"
fi
if $DARWIN; then
  install -d -o root -g wheel -m 755 /usr/local/sbin /Library/Logs/tara-agent
  install -o root -g wheel -m 755 "$CHECKOUT/deploy/launchd/tara-env-exec" /usr/local/sbin/tara-env-exec
  [[ -f $LOG ]] || install -o "$AGENT_USER" -g "$AGENT_USER" -m 640 /dev/null "$LOG"
  sed "/<key>WorkingDirectory<\/key>/{n;s#<string>.*</string>#<string>$RELEASE</string>#;}" \
    "$CHECKOUT/deploy/launchd/tara-agent.plist" >"$PLIST"
  chown root:wheel "$PLIST" && chmod 644 "$PLIST"
  plutil -lint "$PLIST" >/dev/null
  if [[ -f $RELEASE/dist/index.js ]]; then
    # Right after a bootout launchd can refuse for a moment ("Bootstrap failed: 5"): retry, as tara-release does.
    for i in 1 2 3 4 5; do
      launchctl bootstrap system "$PLIST" && break
      [[ $i -lt 5 ]] || { echo "launchctl bootstrap failed 5 times: see $LOG" >&2; exit 1; }
      sleep 2
    done
  else
    NO_RELEASE=true
    echo "Installed $PLIST; no release in $RELEASE yet. Next, from your machine: tara-deploy tara-agent (it loads the job)."
  fi
else
  sed "s#^WorkingDirectory=.*#WorkingDirectory=$CHECKOUT#" "$CHECKOUT/deploy/systemd/tara-agent-split-users.service" >"$UNIT"
  systemctl daemon-reload && systemctl start tara-agent
fi
NO_RELEASE=${NO_RELEASE:-false}
$NO_RELEASE || for _ in $(seq 20); do service_running && break; sleep 1; done
if ! $NO_RELEASE && ! service_running; then
  if $DARWIN; then
    tail -n 20 "$LOG"
    echo "not running: see above" >&2
  else
    journalctl -u tara-agent -n 20 --no-pager
    echo "not running: see above, or --rollback" >&2
  fi
fi

# 6. The checks that matter: the run user can't read the agent's state, config or env.
for f in "$STATE/tara.db" "$CONFIG" "$ENV_FILE" /etc/tara-agent/claude-oauth-token; do
  [[ -e $f ]] || continue
  if sudo -u "$RUN_USER" test -r "$f"; then echo "WARNING: $RUN_USER can read $f" >&2; else echo "ok: $RUN_USER can't read $f"; fi
done
echo "TARA_ADMIN_TOKEN (unlock key for the Approvals page) is in $ENV_FILE"
