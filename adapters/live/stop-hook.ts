// A launched Claude Code pane reports the moment its agent stops at the prompt. The Stop hook
// writes the run carried by ARISTOTELES_SESSION into <WORK_DIR>/.work/hooks/stopped/: the page
// folds that file into the session's own observations (Paused), so it is evidence beside the
// journal, not a project record.
const stoppedCommand = [
  's="${ARISTOTELES_SESSION:-$ARISTOTELES_BOOTSTRAP_SESSION}"',
  'k="${s#session:}"',
  `case "$k" in *[!0-9a-f]*|'') exit 0;; esac`,
  '[ "${#k}" -eq 32 ] || exit 0',
  '[ -n "$WORK_DIR" ] || exit 0',
  'd="$WORK_DIR/.work/hooks/stopped"',
  'mkdir -p "$d"',
  `printf '%s\\n' "$s" > "$d/$k"`,
].join('; ')

export const stopHookSettings = (): string =>
  JSON.stringify({
    hooks: {
      Stop: [{ hooks: [{ type: 'command', command: stoppedCommand }] }],
    },
  })

const shellWord = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"

// Only a Claude Code launch takes the flag; a launch for another CLI, or one that already
// carries its own settings, is left exactly as the owner wrote it. The flag goes before the
// prompt placeholder so the prompt stays the CLI's last word.
export const withStopHook = (launch: string): string => {
  if (!/claude/iu.test(launch) || launch.includes('--settings')) return launch
  const settings = '--settings ' + shellWord(stopHookSettings())
  const prompt = launch.indexOf('{prompt}')
  if (prompt !== -1) return launch.slice(0, prompt) + settings + ' ' + launch.slice(prompt)
  const first = /^\s*\S+/u.exec(launch)?.[0]
  return first !== undefined && /claude/iu.test(first)
    ? first + ' ' + settings + launch.slice(first.length)
    : launch + ' ' + settings
}
