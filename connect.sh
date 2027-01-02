#!/usr/bin/env bash
#
# connect.sh — super-lite MCP client for an agent-integrations relay session.
#
# Connects to a session-based MCP relay (the protocol shipped by
# @particle-academy/agent-integrations): you POST JSON-RPC to /inbox and read
# the host's responses from a server-sent-events /events stream. Drives any app
# that mounts the relay + a MicroMcpServer (e.g. the Fancy UI Agent Playground).
#
# Deps: bash + curl only. (jq / node / python used for pretty output if present.)
#
# Usage:
#   ./connect.sh <url> tools                 # list the tools the host exposes
#   ./connect.sh <url> call <name> ['<json>'] # call a tool (args default {})
#   ./connect.sh <url> send '<jsonrpc>'      # send a raw JSON-RPC frame
#   ./connect.sh <url> watch                 # stream every frame from the host
#
# <url> is whatever connection URL you were handed. The token (the "inline key")
# may be in the URL (#token=…, ?token=… or ?key=…) or supplied via MCP_TOKEN. Forms:
#   https://host/agent-playground#session=ABC&token=XYZ
#   https://host/agent-playground?session=ABC&token=XYZ
#   https://host/agent-relay/ABC?token=XYZ
#   https://host/agent-relay/ABC/inbox?token=XYZ
#
# Env: MCP_TOKEN (token), MCP_RELAY_PATH (relay mount, default agent-relay),
# MCP_INSECURE (skip TLS), MCP_WAIT_TICKS (reply wait, x 0.2s, default 75).
# MCP_ALLOW_QUERY_FALLBACK=1 explicitly enables old-relay compatibility (default off).
# MCP_CLIENT_LABEL is a manual routing label or auto; it defaults to no label.
# A strict relay prints the MCP_CLIENT_LABEL=auto instruction; it is not retried.
#
# Sending: a frame is sent again ONLY after HTTP 503 {"error":"relay_busy"}, the
# one answer that means it was not accepted. Any other failure is reported and
# never resent, because a tool call must not run twice.
#   MCP_SEND_ATTEMPTS=5      tries per frame, the first included
#   MCP_RETRY_BASE_MS=500    first wait, doubling; a longer Retry-After wins
#   MCP_RETRY_MAX_MS=10000   longest wait; a Retry-After above it ends the tries
#   MCP_SEND_TIMEOUT_MS=30000  how long one POST may take
#   MCP_OPEN_TIMEOUT_MS=10000  how long to wait for the receive stream to open
set -euo pipefail

URL="${1:-}"; CMD="${2:-}"
[ -z "$URL" ] || [ -z "$CMD" ] && {
  sed -n '3,${/^#/!q;s/^# \{0,1\}//;p;}' "$0"; exit 2;
}
shift 2

RELAY_PATH="${MCP_RELAY_PATH:-agent-relay}"
ORIGIN=$(printf '%s' "$URL" | sed -E 's#^(https?://[^/]+).*#\1#')
PATHQ=$(printf '%s' "${URL%%#*}" | sed -E 's#^https?://[^/]+##')

# The fragment first: share links put the session and token there because a
# fragment is never sent to a server. Each value falls back to the query.
QUERY=""; case "$PATHQ" in *"?"*) QUERY="${PATHQ#*[?]}";; esac
FRAG=""; case "$URL" in *"#"*) FRAG="${URL#*#}";; esac
param() { # param <name> <query-or-fragment>
  local pair; local IFS="&"; set -f
  for pair in $2; do case "$pair" in "$1="?*) printf '%s' "${pair#*=}"; break;; esac; done
  set +f
}

# token: MCP_TOKEN, then token= or key= in the fragment, then in the query
TOKEN="${MCP_TOKEN:-}"
for from in "$FRAG" "$QUERY"; do
  [ -z "$TOKEN" ] && TOKEN="$(param token "$from")"
  [ -z "$TOKEN" ] && TOKEN="$(param key "$from")"
done
[ -z "$TOKEN" ] && { echo "error: no token in URL and MCP_TOKEN unset" >&2; exit 2; }
decode_token() {
  local source="${1//+/ }" result="" byte
  while [ -n "$source" ]; do
    if [[ "$source" =~ ^%([A-Fa-f0-9]{2}) ]]; then
      [ "${BASH_REMATCH[1]}" != 00 ] || return 1
      printf -v byte '%b' "\\x${BASH_REMATCH[1]}"
      result+="$byte"; source="${source:3}"
    else
      result+="${source:0:1}"; source="${source:1}"
    fi
  done
  printf '%s' "$result"
}
if [ -z "${MCP_TOKEN:-}" ]; then
  TOKEN=$(decode_token "$TOKEN") || { echo "error: invalid relay token" >&2; exit 2; }
fi
[[ "$TOKEN" =~ ^[A-Za-z0-9._~+/-]+=*$ ]] || { echo "error: invalid relay token for a Bearer header" >&2; exit 2; }

# session + base relay URL
SESSION="$(param session "$FRAG")"
[ -z "$SESSION" ] && SESSION="$(param session "$QUERY")"
if [ -n "$SESSION" ]; then
  BASE="$ORIGIN/$RELAY_PATH"
else
  P="${PATHQ%%\?*}"; P="${P#/}"; P="${P%/}"
  case "$P" in */inbox|*/events|*/outbox) P="${P%/*}";; esac
  SESSION="${P##*/}"
  BASEP="${P%/*}"
  BASE="$ORIGIN/$BASEP"
fi
[ -z "$SESSION" ] && { echo "error: could not determine session from URL" >&2; exit 2; }

INBOX="$BASE/$SESSION/inbox"
EVENTS="$BASE/$SESSION/events?direction=outbound"
# The CDN-safe receive leg. Cloudflare's HTTP/3 edge resets SSE, so a client
# that only knows about $EVENTS silently receives nothing from behind it.
POLL="$BASE/$SESSION/poll?direction=outbound"

# Default remains unlabelled for compatibility with older relays. A label is
# process-local routing only; it says nothing about who holds the token.
CLIENT_LABEL="${MCP_CLIENT_LABEL:-}"
if [ "$CLIENT_LABEL" = auto ]; then
  LABEL_RANDOM=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \r\n')
  [[ "$LABEL_RANDOM" =~ ^[a-f0-9]{32}$ ]] || { echo "error: could not create a client label" >&2; exit 2; }
  CLIENT_LABEL="client-$LABEL_RANDOM"
fi
[[ ! "$CLIENT_LABEL" =~ ^[[:space:]]+$ ]] || { echo "error: client label must not be blank" >&2; exit 2; }
ENC_CLIENT=""
encode_client() {
  local LC_ALL=C char i
  for ((i=0; i<${#CLIENT_LABEL}; i++)); do
    char="${CLIENT_LABEL:i:1}"
    case "$char" in
      [a-zA-Z0-9.~_-]) ENC_CLIENT+="$char" ;;
      *) printf -v ENC_CLIENT '%s%%%02X' "$ENC_CLIENT" "'$char" ;;
    esac
  done
}
encode_client
label_address() {
  REQUEST_URL="$1"
  if [ -n "$ENC_CLIENT" ]; then
    case "$REQUEST_URL" in *\?*) REQUEST_URL+="&client=$ENC_CLIENT";; *) REQUEST_URL+="?client=$ENC_CLIENT";; esac
  fi
}

# Conformance hook: print the resolved endpoints and exit, so this script can be
# asserted against conformance/endpoints.json in CI like every other
# implementation of this contract. Without it the shell client is never executed
# by any test and drifts freely, which is what happened.
if [ "$CMD" = "--print-endpoints" ]; then
  label_address "$INBOX"; VIEW_INBOX="$REQUEST_URL"
  label_address "$EVENTS"; VIEW_EVENTS="$REQUEST_URL"
  label_address "$POLL"; VIEW_POLL="$REQUEST_URL"
  printf '{"session":"%s","inbox":"%s","events":"%s","poll":"%s","headers":{"authorization":"Bearer %s"}}\n' "$SESSION" "$VIEW_INBOX" "$VIEW_EVENTS" "$VIEW_POLL" "$TOKEN"
  exit 0
fi

pretty() { # pretty-print JSON from stdin, falling back to raw
  if command -v jq >/dev/null 2>&1; then jq . 2>/dev/null || cat
  elif command -v node >/dev/null 2>&1; then node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.stringify(JSON.parse(s),null,2))}catch{process.stdout.write(s)}})'
  else cat; fi
}

setting() { # $1=env var $2=default $3=smallest allowed
  local v="${!1:-$2}"
  if [[ "$v" =~ ^[0-9]{1,9}$ ]] && [ "$((10#$v))" -ge "$3" ]; then echo "$((10#$v))"; return 0; fi
  echo "error: $1 must be a whole number from $3 to 999999999, not '$v'" >&2
  return 1
}
SEND_ATTEMPTS=$(setting MCP_SEND_ATTEMPTS 5 1) || exit 2
RETRY_BASE_MS=$(setting MCP_RETRY_BASE_MS 500 0) || exit 2
RETRY_MAX_MS=$(setting MCP_RETRY_MAX_MS 10000 0) || exit 2
SEND_TIMEOUT_MS=$(setting MCP_SEND_TIMEOUT_MS 30000 1) || exit 2
OPEN_TIMEOUT_MS=$(setting MCP_OPEN_TIMEOUT_MS 10000 0) || exit 2

seconds() { printf '%d.%03d' "$(($1 / 1000))" "$(($1 % 1000))"; } # from ms

WORK=$(mktemp -d)
SSE_FILE="$WORK/events"
# `${SSE_PID:-}` because an early exit (a usage error, a bad URL) fires this trap
# before the stream is started, and under `set -u` a bare $SSE_PID turns a clean
# "usage:" message into an unbound-variable error on the way out.
cleanup() { [ -n "${SSE_PID:-}" ] && kill "$SSE_PID" 2>/dev/null; [ -n "${WORK:-}" ] && rm -rf "$WORK"; return 0; }
trap cleanup EXIT
# Keep the credential out of curl's process arguments. mktemp's directory is
# private; the header file is private as well and is removed by the same trap.
(umask 077; printf 'Authorization: Bearer %s\n' "$TOKEN" > "$WORK/authorization")
# MCP_INSECURE=1 skips TLS verification (self-signed certs / local dev only).
# The rest overrides a ~/.curlrc: curl must never resend a frame on its own.
CURL_OPTS=(-sS --retry 0 --no-location)
insecure_value="${MCP_INSECURE:-}"
# Trim the same six ASCII whitespace characters in every implementation.
insecure_value="${insecure_value#"${insecure_value%%[!$' \t\r\n\v\f']*}"}"
insecure_value="${insecure_value%"${insecure_value##*[!$' \t\r\n\v\f']}"}"
insecure_value=$(printf '%s' "$insecure_value" | LC_ALL=C tr '[:upper:]' '[:lower:]')
case "$insecure_value" in
  1|true|yes|on) CURL_OPTS+=(-k) ;;
  ''|0|false|no|off) ;;
  *) echo 'MCP_INSECURE accepts 1, true, yes, or on to skip TLS verification; unknown value ignored.' >&2 ;;
esac
ENC_TOKEN="${TOKEN//+/%2B}"; ENC_TOKEN="${ENC_TOKEN//\//%2F}"; ENC_TOKEN="${ENC_TOKEN//=/%3D}"
prepare_request() {
  label_address "$1"; REQUEST_HEADER=1; CURL_REQUEST_OPTS=("${CURL_OPTS[@]}")
  if [ -f "$WORK/legacy-query" ] && [ ! -f "$WORK/header-only" ]; then
    REQUEST_HEADER=0
    case "$REQUEST_URL" in *\?*) REQUEST_URL+="&token=$ENC_TOKEN";; *) REQUEST_URL+="?token=$ENC_TOKEN";; esac
  else
    CURL_REQUEST_OPTS+=(-H "@$WORK/authorization")
  fi
}
enable_legacy() { # A refusal's header file; called only for HTTP 401.
  if grep -aiE '^www-authenticate:([[:space:]]*Bearer([[:space:],]|$)|.*,[[:space:]]*Bearer([[:space:],]|$))' "$1" >/dev/null; then
    : > "$WORK/header-only"; return 1
  fi
  [ "${MCP_ALLOW_QUERY_FALLBACK:-}" = 1 ] && [ ! -f "$WORK/header-only" ] && [ ! -f "$WORK/legacy-query" ] || return 1
  : > "$WORK/legacy-query"
  echo "warning: the session token is now sent in the request address, where servers and proxies may log it." >&2
}
# -i puts the response headers in the file too, which is how wait_open knows the
# relay has answered before the first event arrives.
start_events() {
  prepare_request "$EVENTS"
  curl -q "${CURL_REQUEST_OPTS[@]}" --suppress-connect-headers -iN "$REQUEST_URL" > "$SSE_FILE" 2>"$WORK/events.err" & SSE_PID=$!
}
start_events

hint() { # $1=HTTP status — what it usually means
  case "$1" in
    401) echo "the relay rejected the token; the session link may have expired, or the relay may be too old. Legacy relays need MCP_ALLOW_QUERY_FALLBACK=1; it cannot override a Bearer challenge or prior header acceptance" ;;
    403) echo "the relay rejected the token; the session link may have expired" ;;
    404) echo "the relay answered not found; check the relay path and session id" ;;
  esac
}

# Without a JSON runtime, do not negotiate by guessing at a response body.
# Recognise the relay's top-level code only to give a fixed local instruction;
# never resend a frame or change the receive stream automatically here.
label_instruction() {
  local body whitespace=$'[ \t\r\n]*' pattern
  if [ "${2:-}" = headers ]; then body=$(sed '1,/^[[:space:]]*$/d' "$1" | head -c 16384)
  else body=$(head -c 16384 "$1"); fi
  pattern="^${whitespace}\\{${whitespace}\"error\"${whitespace}:${whitespace}\"client_label_required\"${whitespace}(,|\\})"
  [[ "$body" =~ $pattern ]] || return 1
  printf '%s' 'the relay requires a routing label; run again with MCP_CLIENT_LABEL=auto (or set a label yourself)'
}

# Send nothing until the receive stream is open: a relay that does not hold
# frames for a late subscriber would drop the reply.
wait_open() {
  local waited=1000 status why stream_rc=0
  sleep 1 # let the subscription register (also pings the host: peer_joined)
  until grep -aqE '^HTTP/[0-9.]+ 2' "$SSE_FILE"; do
    status=$(sed -nE 's#^HTTP/[0-9.]+ ([345][0-9][0-9]).*#\1#p' "$SSE_FILE" | tail -1)
    if [ -n "$status" ]; then
      if [ "$status" = 401 ] && enable_legacy "$SSE_FILE"; then
        kill "$SSE_PID" 2>/dev/null || true
        wait "$SSE_PID" 2>/dev/null || true
        start_events
        continue
      fi
      why=$(hint "$status")
      if [ "$status" = 400 ] && label_note=$(label_instruction "$SSE_FILE" headers); then why="$label_note"; fi
      echo "error: the relay refused the event stream (HTTP $status)${why:+: $why}. Nothing was sent." >&2
      return 1
    fi
    if ! kill -0 "$SSE_PID" 2>/dev/null; then
      wait "$SSE_PID" || stream_rc=$?
      echo "error: could not open the event stream (curl exit $stream_rc). Nothing was sent." >&2
      return 1
    fi
    if [ "$waited" -ge "$OPEN_TIMEOUT_MS" ]; then
      echo "warning: the event stream has not opened after $waited ms; sending anyway, but the reply may be missed." >&2
      return 0
    fi
    sleep 0.2; waited=$((waited + 200))
  done
  [ "$REQUEST_HEADER" = 0 ] || : > "$WORK/header-only"
}

# The wait the last answer asked for, in ms; 0 when it gave none we can read.
retry_after_ms() {
  local v at
  v=$(tr -d '\r' < "$WORK/head" | sed -nE 's/^[Rr][Ee][Tt][Rr][Yy]-[Aa][Ff][Tt][Ee][Rr]:[[:space:]]*(.*[^[:space:]])[[:space:]]*$/\1/p' | tail -1)
  if [[ "$v" =~ ^[0-9]+$ ]]; then
    [ "${#v}" -le 9 ] || v=999999999
    echo "$((10#$v * 1000))"
  elif [[ "$v" == *GMT ]]; then
    at=$(date -u -d "$v" +%s 2>/dev/null || date -j -u -f '%a, %d %b %Y %H:%M:%S GMT' "$v" +%s 2>/dev/null || echo 0)
    at=$(((at - $(date +%s)) * 1000))
    [ "$at" -gt 0 ] && echo "$at" || echo 0
  else
    echo 0
  fi
}

is_busy() { # is the last answer's body {"error":"relay_busy"}?
  case "$(tr -d '[:space:]' < "$WORK/body")" in
    '{"error":"relay_busy"}'|'{"error":"relay_busy",'*'}') return 0 ;;
  esac
  return 1
}

# A frame that did not get through, said twice: on stderr for a person, and on
# stdout as the JSON-RPC error of a request that has an id.
fail() { # $1=reason $2=HTTP status $3=attempts $4=outcome $5=method $6=id $7=message $8=detail
  echo "error: $7${8:+ ($8)}" >&2
  if [ -n "$6" ]; then
    printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32000,"message":"%s","data":{"reason":"%s","method":"%s",%s"attempts":%s,"outcome":"%s"}}}\n' \
      "$6" "$7" "$1" "$5" "${2:+\"status\":$2,}" "$3" "$4" | pretty
  fi
  return 1
}

# The relay accepts a POST and answers on the SSE stream, so a 2xx here means
# "queued", NOT "handled".
post() { # $1=frame $2=its id as JSON, empty for a notification
  local frame="$1" id="${2:-}" method="the frame" attempt=1 rc code wait asked i detail="" result elapsed whole fraction spent
  local auth_left_ms="$SEND_TIMEOUT_MS"
  local unknown="Whether it was accepted is unknown, so it was not sent again."
  [[ "$frame" =~ \"method\"[[:space:]]*:[[:space:]]*\"([A-Za-z0-9_./$-]+)\" ]] && method="${BASH_REMATCH[1]}"
  while :; do
    : > "$WORK/head"; : > "$WORK/body"; rc=0
    prepare_request "$INBOX"
    result=$(curl -q "${CURL_REQUEST_OPTS[@]}" --max-time "$(seconds "$auth_left_ms")" \
      -D "$WORK/head" -o "$WORK/body" -w '%{http_code} %{time_total}' \
      -X POST "$REQUEST_URL" -H 'content-type: application/json' -d "$frame" 2>"$WORK/err") || rc=$?
    read -r code elapsed <<< "$result"
    case "$code" in
      2*) [ "$REQUEST_HEADER" = 0 ] || : > "$WORK/header-only"; return 0 ;;
      [345]*) ;;
      *)
        if [ "$rc" -eq 28 ]; then
          fail timeout "" "$attempt" unknown "$method" "$id" "no answer to $method within $SEND_TIMEOUT_MS ms. $unknown"
        else
          fail network "" "$attempt" unknown "$method" "$id" "the connection failed while sending $method. $unknown" "curl exit $rc"
        fi
        return 1 ;;
    esac
    if [ "$code" = 401 ] && enable_legacy "$WORK/head"; then
      whole="${elapsed%%.*}"; fraction="${elapsed#*.}000"; fraction="${fraction:0:3}"
      spent=$((10#${whole:-0} * 1000 + 10#$fraction + 1))
      auth_left_ms=$((auth_left_ms - spent))
      if [ "$auth_left_ms" -le 0 ]; then
        fail timeout "" "$attempt" unknown "$method" "$id" "no answer to $method within $SEND_TIMEOUT_MS ms. $unknown"
        return 1
      fi
      continue
    fi
    if [ "$code" != 503 ] || ! is_busy; then
      case "$code" in
        408) ;;
        4*)
          detail=$(hint "$code")
          if [ "$code" = 400 ] && label_note=$(label_instruction "$WORK/body"); then detail="$label_note"; fi
          fail rejected "$code" "$attempt" not_accepted "$method" "$id" "the relay refused $method with HTTP $code. It was not accepted." "$detail"; return 1 ;;
      esac
      fail rejected "$code" "$attempt" unknown "$method" "$id" "the relay answered $method with HTTP $code. $unknown"
      return 1
    fi
    auth_left_ms="$SEND_TIMEOUT_MS"

    if [ "$attempt" -lt "$SEND_ATTEMPTS" ]; then
      asked=$(retry_after_ms)
      if [ "$asked" -le "$RETRY_MAX_MS" ]; then
        wait=$RETRY_BASE_MS
        for ((i = 1; i < attempt && wait < RETRY_MAX_MS; i++)); do wait=$((wait * 2)); done
        [ "$wait" -le "$RETRY_MAX_MS" ] || wait=$RETRY_MAX_MS
        [ "$wait" -ge "$asked" ] || wait=$asked
        echo "note: the relay is busy; sending $method again in $wait ms (attempt $((attempt + 1)) of $SEND_ATTEMPTS)." >&2
        sleep "$(seconds "$wait")"
        attempt=$((attempt + 1))
        continue
      fi
      detail="it asked for a wait of $asked ms, above MCP_RETRY_MAX_MS"
    fi
    fail relay_busy "$code" "$attempt" not_accepted "$method" "$id" \
      "the relay is busy and did not accept $method (attempts: $attempt). It is safe to send it again." "$detail"
    return 1
  done
}

# The id of a raw request, as JSON (5 or "abc"); nothing for a notification.
frame_id() {
  if command -v jq >/dev/null 2>&1; then
    printf '%s' "$1" | jq -c 'if type == "object" and (.method | type) == "string" and .id != null then .id else empty end' 2>/dev/null || true
  elif command -v node >/dev/null 2>&1; then
    printf '%s' "$1" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const f=JSON.parse(s);if(typeof f.method==="string"&&f.id!=null)console.log(JSON.stringify(f.id))}catch{}})'
  else
    printf '%s' "$1" | sed -nE 's/.*"id":([0-9]+).*/\1/p' | head -1
  fi
}

# WAIT_TICKS x 0.2s. Overridable: some tools (a big page_describe, a slow nav)
# legitimately take longer than the old fixed 15s.
WAIT_TICKS="${MCP_WAIT_TICKS:-75}"

await() { # $1=id ; echo the matching frame's JSON (data: stripped), or fail LOUDLY
  local id="$1" i=0 line pattern
  pattern=$(printf '%s' "$id" | sed 's/[][\.*^$]/\\&/g')
  while [ "$i" -lt "$WAIT_TICKS" ]; do
    line=$(grep -a "\"id\":$pattern[,}]" "$SSE_FILE" 2>/dev/null | head -1 || true)
    [ -n "$line" ] && { printf '%s\n' "${line#data: }"; return 0; }
    sleep 0.2; i=$((i+1))
  done
  diagnose "$id"
  return 1
}

# Why did the wait fail? Silence is the worst answer — an agent cannot tell
# "session dead" from "nobody is on the page" from "client bug", and every one of
# those needs a different response from whoever is driving.
diagnose() {
  local id="$1" frames
  frames=$(grep -ca '^data: ' "$SSE_FILE" 2>/dev/null || echo 0)
  echo "error: no reply to request id=$id after $(( WAIT_TICKS / 5 ))s." >&2
  if [ "$frames" -eq 0 ]; then
    echo "  The event stream delivered NOTHING. The relay is not sending —" >&2
    echo "  check the session id/token in the link, or the session has ended." >&2
  else
    echo "  The stream IS live ($frames frame(s) received), so the relay is fine." >&2
    echo "  The request reached it and nothing answered, which almost always means" >&2
    echo "  NO BROWSER IS ATTACHED to this session — the human needs the app open" >&2
    echo "  on the shared page. Tool calls are answered by that page, not by the relay," >&2
    echo "  which is why 'tools' can succeed while every 'call' times out." >&2
  fi
  echo "  Raise the wait with MCP_WAIT_TICKS=300 (60s) if the tool is just slow." >&2
}

if [ "$CMD" = "watch" ]; then
  echo "# watching $BASE/$SESSION (Ctrl-C to stop)" >&2
  tail -n +1 -f "$SSE_FILE" | sed -u -n 's/^data: //p'
  exit 0
fi

# Validate usage BEFORE touching the network. A malformed command is the
# caller's mistake and must not need a live session to report — otherwise a typo
# in the arguments comes back as "the relay rejected the token", which sends
# whoever is debugging in entirely the wrong direction.
if [ "$CMD" = "call" ]; then
  [ -z "${1:-}" ] && { echo "usage: connect.sh <url> call <name> ['<json-args>']" >&2; exit 2; }
  CALL_ARGS="${2:-}"
  [ -z "$CALL_ARGS" ] && CALL_ARGS='{}'
  # jq OR node — gating this on jq alone silently skipped validation on every
  # machine without it, which is most of them. `pretty()` already assumes one of
  # the two, so this adds no new requirement.
  if command -v jq >/dev/null 2>&1; then
    printf '%s' "$CALL_ARGS" | jq -e . >/dev/null 2>&1 || BAD_ARGS=1
  elif command -v node >/dev/null 2>&1; then
    printf '%s' "$CALL_ARGS" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{JSON.parse(s)}catch{process.exit(1)}})' 2>/dev/null || BAD_ARGS=1
  fi
  if [ -n "${BAD_ARGS:-}" ]; then
    echo "error: arguments are not valid JSON: $CALL_ARGS" >&2
    echo "  Quote them for the shell, e.g.  call page_click '{\"handle\":\"link#2\"}'" >&2
    exit 2
  fi
fi

wait_open || exit 1
post '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"connect.sh","version":"1"}}}' 1 || exit 1
await 1 >/dev/null || { echo "error: no response — is the session live and the host connected?" >&2; exit 1; }
post '{"jsonrpc":"2.0","method":"notifications/initialized"}' || exit 1

# `await N | pretty` is WRONG and was the reason every failure was silent: in a
# pipeline the exit status is `pretty`'s, so an await that returned 1 printed
# nothing and still looked like success. Capture first, then pretty-print.
emit() { # $1=id — await it, print it, or exit non-zero having explained why
  local out
  out=$(await "$1") || exit 1
  printf '%s\n' "$out" | pretty
}

case "$CMD" in
  tools)
    post '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' 2 || exit 1
    emit 2 ;;
  call)
    # NAME/CALL_ARGS were validated above, before any network call.
    # NOTE: `${2:-{}}` is the trap here — bash ends the expansion at the first
    # `}`, so the trailing brace is appended literally and every call WITH
    # arguments posted `"arguments":{}}}}`, invalid JSON the host silently
    # dropped. CALL_ARGS is built with a plain test instead.
    post "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"tools/call\",\"params\":{\"name\":\"$1\",\"arguments\":$CALL_ARGS}}" 3 || exit 1
    emit 3 ;;
  send)
    FRAME="${1:-}"
    [ -z "$FRAME" ] && { echo "usage: connect.sh <url> send '<jsonrpc-frame>'" >&2; exit 2; }
    ID=$(frame_id "$FRAME")
    post "$FRAME" "$ID" || exit 1
    [ -n "$ID" ] && { emit "$ID"; } || { sleep 1; echo "(sent; no id to await)"; } ;;
  *)
    echo "unknown command (use tools|call|send|watch)" >&2; exit 2 ;;
esac
