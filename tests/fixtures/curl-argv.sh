#!/usr/bin/env bash
set -eu
previous=""
for argument in "$@"; do
  printf '%s\n' "$argument" >> "$RELAY_CURL_ARGS"
  if [ "$previous" = '-H' ] && [[ "$argument" = @* ]]; then
    cat "${argument#@}" >> "$RELAY_CURL_HEADERS"
  fi
  previous="$argument"
done
exec "$REAL_CURL" "$@"
