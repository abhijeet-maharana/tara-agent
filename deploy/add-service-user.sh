#!/bin/bash
# add-service-user.sh <user> <home> [<log label>...]: the OS user a project service runs as. Run as root; safe
# to run again.
#   sudo deploy/add-service-user.sh _svc-shop /var/lib/shop-api shop-api
#
# macOS: a hidden role account (UID and GID in 450-499, its own group of the same name, no login shell). Each
#   label gets /Library/Logs/tara-agent/<label>.log (owner the user, group _tara-agent when it exists, mode 640:
#   tara-agent's Logs view reads it, the Claude run user can't) and a rotation line in
#   /etc/newsyslog.d/<user>.conf. Point the plist's StandardOutPath/StandardErrorPath at that file.
# Linux: a system user with its own group; services log to the journal, so labels are ignored.
# Both: <home> and <home>/tmp, mode 700. Set the service's TMPDIR to <home>/tmp: tools such as tsx cache
#   compiled code in TMPDIR, and in the shared /tmp another user could plant some.
set -euo pipefail
[[ $EUID -eq 0 ]] || { echo "run as root" >&2; exit 1; }
[[ $# -ge 2 ]] || { echo "usage: add-service-user.sh <user> <home> [<log label>...]" >&2; exit 2; }
user=$1 home=$2
shift 2

if [[ $(uname -s) == Darwin ]]; then
  if ! id "$user" &>/dev/null; then
    rid=
    for n in $(seq 450 499); do
      if [[ -z $(dscl . -search /Users UniqueID "$n") && -z $(dscl . -search /Groups PrimaryGroupID "$n") ]]; then
        rid=$n
        break
      fi
    done
    [[ -n $rid ]] || { echo "no free id in 450-499" >&2; exit 1; }
    dscl . -read "/Groups/$user" &>/dev/null || dseditgroup -o create -i "$rid" -r "$user" "$user"
    gid=$(dscl . -read "/Groups/$user" PrimaryGroupID | awk '{print $2}')
    sysadminctl -addUser "$user" -fullName "$user" -UID "$rid" -GID "$gid" -home "$home" -shell /usr/bin/false -roleAccount
    echo "created $user (uid $rid)"
  fi
  dscl . -create "/Users/$user" IsHidden 1
else
  id "$user" &>/dev/null || useradd --system --user-group --home-dir "$home" --shell /usr/sbin/nologin "$user"
fi
group=$(id -gn "$user")
install -d -o "$user" -g "$group" -m 700 "$home" "$home/tmp"

if [[ $(uname -s) == Darwin && $# -gt 0 ]]; then
  logs=/Library/Logs/tara-agent
  log_group=wheel
  dscl . -read /Groups/_tara-agent &>/dev/null && log_group=_tara-agent
  install -d -o root -g wheel -m 755 "$logs"
  conf=/etc/newsyslog.d/$user.conf
  echo "# Written by tara-agent deploy/add-service-user.sh. logfile owner:group mode count size(KB) when flags" >"$conf"
  for label in "$@"; do
    [[ -f $logs/$label.log ]] || touch "$logs/$label.log"
    chown "$user:$log_group" "$logs/$label.log"
    chmod 640 "$logs/$label.log"
    # N: no signal (launchd keeps the file open; the service writes on into .log.0 until its next restart).
    echo "$logs/$label.log $user:$log_group 640 5 10240 * N" >>"$conf"
  done
  chmod 644 "$conf"
fi
echo "ok: $user ($home)"
