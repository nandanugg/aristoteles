#!/bin/sh
# Install aristoteles: its packages, the `work` command, and a doctor check.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
cd "$root"
bun install --frozen-lockfile
mkdir -p "$HOME/.local/bin"
ln -sf "$root/bin/work.js" "$HOME/.local/bin/work"
case ":$PATH:" in
  *":$HOME/.local/bin:"*) ;;
  *) printf 'Add %s to PATH to run `work` by name.\n' "$HOME/.local/bin" ;;
esac
PATH="$HOME/.local/bin:$PATH" work doctor
