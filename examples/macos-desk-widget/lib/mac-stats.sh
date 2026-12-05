#!/bin/bash
# Mac panel data as one JSON object, printed once. Run by mac.jsx every few seconds.
# Cheap on purpose: reads a cached macmon sample, one ps, two sysctls (~0.03 s CPU).
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
DIR="$(cd "$(dirname "$0")/.." && pwd -P)"
VM_LABEL="${VM_LABEL:-VM}"
MAC_LABEL="${MAC_LABEL:-Mac}"
CONTAINERS="${CONTAINERS:-}"
[ -f "$DIR/config.local.sh" ] && . "$DIR/config.local.sh"

# STATS_SSH set: show another Mac instead. Run its copy of this widget over ssh; one shared
# connection (ControlPersist) keeps a refresh every 10 s cheap. Keepalives drop a dead connection
# within ~10 s instead of hanging. When that Mac can't be reached, print {"label", "error"} so the
# panel can say "offline" (never fail: stderr or a non-zero exit would turn into a bare error).
if [ -n "${STATS_SSH:-}" ]; then
  # The shared connection's socket lives in ~/.ssh: a path in Library/Caches is too long for a socket.
  mkdir -p -m 700 "$HOME/.ssh"
  out="$(ssh -o BatchMode=yes -o ConnectTimeout=4 -o ServerAliveInterval=3 -o ServerAliveCountMax=2 \
    -o ControlMaster=auto -o ControlPersist=10m -o ControlPath="$HOME/.ssh/tdw-%C" "$STATS_SSH" \
    "VM_LABEL=$(printf %q "$VM_LABEL") MAC_LABEL=$(printf %q "$MAC_LABEL") CONTAINERS=$(printf %q "${CONTAINERS:-}") bash ${STATS_SSH_DIR:-Applications/tara-desk-widget}/lib/mac-stats.sh" 2>/dev/null)"
  if [ "${out:0:1}" = "{" ]; then
    printf '%s\n' "$out"
  else
    printf '{"label":"%s","error":"%s not reachable"}\n' "$MAC_LABEL" "$STATS_SSH"
  fi
  exit 0
fi

# macmon: the latest sample from the feeder (lib/macmon-feed.sh), started here when it is not
# running. Until it has a fresh sample (first run, or the feeder just restarted), take one directly.
CACHE="$HOME/Library/Caches/tara-desk-widget"
mkdir -p "$CACHE"
now="$(date +%s)"
echo "$now" > "$CACHE/wanted"
macmon_json="null"
if command -v macmon >/dev/null 2>&1; then
  if ! { [ -f "$CACHE/feed.pid" ] && kill -0 "$(cat "$CACHE/feed.pid")" 2>/dev/null; }; then
    nohup "$DIR/lib/macmon-feed.sh" "$CACHE" 10000 >/dev/null 2>&1 </dev/null &
  fi
  if [ -f "$CACHE/macmon.json" ] && [ $((now - $(stat -f %m "$CACHE/macmon.json"))) -le 25 ]; then
    out="$(cat "$CACHE/macmon.json")"
  else
    out="$(macmon pipe -s 1 -i 1000 2>/dev/null | head -n 1)"
  fi
  [ -n "$out" ] && macmon_json="$out"
fi

thermal="null"
helper="$CACHE/thermal"
[ -x "$helper" ] && thermal="$("$helper" 2>/dev/null || echo null)"

pressure="$(sysctl -n kern.memorystatus_vm_pressure_level 2>/dev/null || echo null)"
ncpu="$(sysctl -n hw.ncpu)"
memsize="$(sysctl -n hw.memsize)"

# Processes grouped by app: a helper inside "Google Chrome.app" counts as Google Chrome,
# and every virtual machine process counts as the VM. Top 6 by CPU, plus the VM group.
groups="$(ps -Ao pcpu=,rss=,comm= | awk -v vm="$VM_LABEL" '
  {
    cpu = $1; rss = $2
    sub(/^[ \t]*[^ \t]+[ \t]+[^ \t]+[ \t]+/, "")
    path = $0
    if (path ~ /Virtualization\.VirtualMachine|qemu-system|\/UTM\.app\/|Parallels|VMware/) name = vm
    else if (match(path, /[^\/]*\.app\//)) name = substr(path, RSTART, RLENGTH - 5)
    else { n = split(path, parts, "/"); name = parts[n] }
    gsub(/[\\"]/, "", name)
    c[name] += cpu; r[name] += rss
  }
  END { for (k in c) printf "%.1f\t%d\t%s\n", c[k], r[k], k }' |
  sort -rn | awk -F'\t' -v vm="$VM_LABEL" '
    NR <= 6 || $3 == vm { printf "%s{\"name\":\"%s\",\"cpu\":%s,\"rssKb\":%s}", (n++ ? "," : ""), $3, $1, $2 }')"

# CONTAINERS set: each one's state from `docker ps` (cached 30 s, ~0.15 s a call), in the order given;
# "missing" when docker doesn't list it, and null when docker doesn't answer (e.g. Colima is down).
containers="null"
if [ -n "${CONTAINERS:-}" ]; then
  if [ ! -f "$CACHE/docker.txt" ] || [ $((now - $(stat -f %m "$CACHE/docker.txt"))) -ge 30 ]; then
    if ps_out="$(docker ps -a --format '{{.Names}}\t{{.State}}' 2>/dev/null)"; then
      printf '%s\n' "$ps_out" > "$CACHE/docker.txt"
    else
      printf 'DOWN\n' > "$CACHE/docker.txt"
    fi
  fi
  if [ "$(head -n 1 "$CACHE/docker.txt")" != "DOWN" ]; then
    containers="[$(awk -F'\t' -v want="$CONTAINERS" '
      { state[$1] = $2 }
      END {
        n = split(want, names, /[ ,]+/)
        for (i = 1; i <= n; i++) if (names[i] != "") {
          s = (names[i] in state) ? state[names[i]] : "missing"
          gsub(/[\\"]/, "", s)
          printf "%s{\"name\":\"%s\",\"state\":\"%s\"}", (k++ ? "," : ""), names[i], s
        }
      }' "$CACHE/docker.txt")]"
  fi
fi

printf '{"at":%s,"label":"%s","ncpu":%s,"memsize":%s,"pressure":%s,"thermal":%s,"vmLabel":"%s","groups":[%s],"containers":%s,"macmon":%s}\n' \
  "$now" "$MAC_LABEL" "$ncpu" "$memsize" "$pressure" "$thermal" "$VM_LABEL" "$groups" "$containers" "$macmon_json"
