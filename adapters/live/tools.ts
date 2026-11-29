// Cheap host-tool checks. The owner runs the commands that need tmux; the journal lock needs flock.
export type HostTool = 'git' | 'tmux' | 'flock'
export const missingTools = (names: ReadonlyArray<HostTool>): ReadonlyArray<HostTool> =>
  names.filter((name) => Bun.which(name) === null)
export const missingToolsLine = (names: ReadonlyArray<HostTool>): string =>
  `Install ${names.join(', ')} and run the command again.`
