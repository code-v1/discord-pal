#!/bin/bash
set -euo pipefail
umask 077
cd /home/sprite/discord-pal
config="$HOME/.config/discord-pal"
if [[ ! -s "$config/voice.env" ]]; then
  node scripts/discord-token-setup.js "$1" "$2"
fi
if [[ ! -f "$config/first-wake" ]]; then
  if curl -fsS --unix-socket /.sprite/api.sock -X PUT http://sprite/v1/tasks/pal-discord-standby \
    -H 'Content-Type: application/json' -d '{"expire":"30m"}' >/dev/null; then
    touch "$config/first-wake"
  fi
fi
PAL_DISCORD_WAKE_PORT=4192 exec node --env-file="$config/voice.env" src/discord.js
