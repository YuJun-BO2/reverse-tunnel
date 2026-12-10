#!/usr/bin/env bash
# Run on a Linux observer with curl and local read access to the relay's JSON log.
# Pass only a public HTTPS health URL and its expected, non-secret response marker.
set -eu
if [[ $# -ne 3 || $1 != https://* || -z $2 || ! -f $3 || ! -r $3 ]]; then
  echo 'Usage: live-soak.sh https://relay.example.net/healthz expected-text relay.log' >&2
  exit 2
fi
url=$1
marker=$2
logfile=$3
start_bytes=$(stat -c %s -- "$logfile")
inode=$(stat -c %i -- "$logfile")
tmpfile=$(mktemp)
trap 'rm -f -- "$tmpfile"' EXIT
# Reject a log from an offline relay, or one which has not accepted a tunnel yet.
awk '
  /"event":"tunnel_online"/ {online=1}
  /"event":"(relay_listening|tunnel_offline)"/ {online=0}
  END {exit !online}
' "$logfile" || { echo 'Relay log has no current online session' >&2; exit 1; }
start=$SECONDS
checks=0
while :; do
  code=$(curl --silent --show-error --http1.1 --proto '=https' --max-time 15 \
      --max-filesize 65536 -H 'Cache-Control: no-cache' -o "$tmpfile" -w '%{http_code}' -- "$url")
  if [[ $code != 200 ]] || ! grep -Fq -- "$marker" "$tmpfile"; then
    echo "Probe failed (HTTP $code)" >&2; exit 1
  fi
  checks=$((checks+1))
  # Replaced or truncated logs make the continuity evidence incomplete.
  if [[ $(stat -c %i -- "$logfile") != "$inode" || $(stat -c %s -- "$logfile") -lt $start_bytes ]]; then
    echo 'Relay log rotated or truncated, repeat the observation' >&2; exit 1
  fi
  if tail -c "+$((start_bytes+1))" -- "$logfile" | grep -Eq '"event":"(tunnel_online|tunnel_offline|relay_listening)"'; then
    echo 'Relay session changed during the observation' >&2; exit 1
  fi
  elapsed=$((SECONDS-start))
  printf 'elapsed_s=%d checks=%d http=%s\n' "$elapsed" "$checks" "$code"
  remaining=$((1860-elapsed))
  if (( remaining <= 0 )); then break; fi
  if (( remaining < 30 )); then sleep "$remaining"; else sleep 30; fi
done
