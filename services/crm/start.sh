#!/bin/sh
set -eu
umask 077
if [ ! -e "$SERVER_KEYS_FILE" ] && [ ! -e "$FIELD_KEY_FILE" ]; then
  node --experimental-transform-types src/cli.ts keys:generate "$SERVER_KEYS_FILE"
  node --experimental-transform-types src/cli.ts fieldkey:generate "$FIELD_KEY_FILE"
fi
exec node --experimental-transform-types src/index.ts
