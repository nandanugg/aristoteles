#!/bin/sh
# Install aristoteles: its packages, the `work` command, and a doctor check.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
cd "$root"
bun install --frozen-lockfile
mkdir -p "$HOME/.local/bin"
target="$HOME/.local/bin/work"
if [ -e "$target" ] || [ -L "$target" ]; then
  if [ -L "$target" ] && [ "$(readlink "$target")" = "$root/bin/work.js" ]; then
    :
  else
    printf 'Leaving the existing %s; remove it to install aristoteles there.\n' "$target"
  fi
else
  ln -s "$root/bin/work.js" "$target"
fi
case ":$PATH:" in
  *":$HOME/.local/bin:"*) ;;
  *) printf 'Add %s to PATH to run `work` by name.\n' "$HOME/.local/bin" ;;
esac
"$root/bin/work.js" doctor
