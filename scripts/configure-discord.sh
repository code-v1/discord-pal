#!/bin/bash
set -euo pipefail
umask 077
directory="$HOME/.config/discord-pal"
mkdir -p "$directory"
printf 'Paste the Discord bot token and press Enter. Input is hidden.\n'
IFS= read -rs token
printf '\n'
if [[ ! "$token" =~ ^[A-Za-z0-9_.-]{30,}$ ]]; then
  printf 'The token format looks wrong. Nothing was saved.\n' >&2
  exit 1
fi
temporary=$(mktemp "$directory/voice.env.XXXXXX")
trap 'rm -f -- "$temporary"' EXIT
printf 'DISCORD_TOKEN=%s\n' "$token" > "$temporary"
if [[ -f "$directory/voice.env" ]]; then
  # Preserve any optional settings on a later token rotation.
  sed '/^DISCORD_TOKEN=/d' "$directory/voice.env" >> "$temporary"
fi
unset token
mv -f -- "$temporary" "$directory/voice.env"
printf 'Discord token saved to the private Sprite configuration.\n'
