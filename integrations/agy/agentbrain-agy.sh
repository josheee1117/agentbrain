# Run from the AGY plugin directory. $1 is the event and $2 is the Node entry.
node=$(command -v node) || node=
if [ ! -x "$node" ]; then
  for candidate in /opt/homebrew/bin/node /usr/local/bin/node; do
    if [ -x "$candidate" ]; then
      node=$candidate
      break
    fi
  done
fi

record_startup_failure() (
  umask 077
  root=${AB_HOME:-${AGENTBRAIN_HOME:-$HOME/.agentbrain}}
  /bin/mkdir -p "$root" || exit
  log=$root/hook-errors.jsonl
  if [ -f "$log" ] && [ "$(/usr/bin/stat -f %z "$log")" -gt 262144 ]; then
    temp=$(/usr/bin/mktemp "$log.XXXXXX") || exit
    /usr/bin/tail -c 131072 "$log" | /usr/bin/sed '1d' > "$temp"
    /bin/mv -f "$temp" "$log" || /bin/rm -f "$temp"
  fi
  /usr/bin/printf '{"ts":"%s","host":"agy","event":"%s","session_id":null,"reason":"%s","detail":"%s"}\n' \
    "$(/bin/date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$2" "$3" >> "$log"
)

if [ ! -x "$node" ]; then
  /bin/cat >/dev/null
  record_startup_failure "$1" missing_node '找不到 Node' 2>/dev/null
else
  case "$node" in /*) ;; *) node=$PWD/$node ;; esac
  if "$node" "$2" "$1" 2>/dev/null; then exit 0; fi
  record_startup_failure "$1" exit 'AGY 钩子进程退出' 2>/dev/null
fi
printf '{}'
