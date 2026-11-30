// Cheap host-tool checks. The host runs the commands that need tmux or git.
export type HostTool = 'git' | 'tmux'
export const missingTools = (names: ReadonlyArray<HostTool>): ReadonlyArray<HostTool> =>
  names.filter((name) => Bun.which(name) === null)
export const missingToolsLine = (names: ReadonlyArray<HostTool>): string =>
  `Install ${names.join(', ')} and run the command again.`
