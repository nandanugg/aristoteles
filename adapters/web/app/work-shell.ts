// The new work page shell: one lean top bar over the onboarding steps, the live work view
// (canvas, pipeline, staff, usage, liveness and alerts), the folder projects page, the left
// drawer and the task, stack and terminal modals. Browser-local reads are best effort: usage,
// liveness and thread names are polled and never stored, alerts ring once per new identity,
// and a lost connection turns the drawing stale behind a banner.
import { Result, Schema } from 'effect'
import { html } from 'htm/preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import type { ProjectCard } from '../../../core/derived/project/folder-projects.ts'
import { StaffLiveness } from '../../../core/derived/project/liveness.ts'
import { ownerWaits } from '../../../core/derived/project/owner-waits.ts'
import { Quota } from '../../../core/derived/project/quota.ts'
import { rootTasks } from '../../../core/derived/project/task-tree.ts'
import type { History } from '../../../core/state/history.ts'
import {
  Address, EventNumber, Name, Proposal, ProjectName, Question, QuestionOwner, StaffKey,
  StaffSessionKey, Task, runnerId, runRoot, taskMembership,
  type ApprovedFiles, type Of, type Project, type StoredEvent, type Submission, type Staff,
  type TaskKey,
} from '../../../core/schema/project.ts'
import {
  staffLivenessCardWords, taskStackListWords, taskStackModalTitleWords,
} from '../../words/project.ts'
import { connectionBanner, connectionStale, type PageConnection } from './connection.ts'
import { modal } from './modal.ts'
import { onboardingView } from './project-onboarding.ts'
import { projectProjects } from './project-projects.ts'
import type { ProposalReply } from './project-api.ts'
import { terminalDialog } from './project-terminal.ts'
import { taskView, taskViewModal } from './task-view.ts'
import { alertEnabled, playChime, useChime, useDisplayPreferences, type DisplayPreferences } from './theme.ts'
import { workCanvas } from './work-canvas.ts'
import { workPipeline } from './work-pipeline.ts'
import { workSidebar } from './work-sidebar.ts'
import { workStaff } from './work-staff.ts'
import { workTopbar } from './work-topbar.ts'
import { workUsage } from './work-usage.ts'

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

// The route the shell draws for the current project and location. The folder projects page
// wins by path or hash; onboarding wins by phase or hash; everything else is the work view.
export const shellRoute = (
  project: Project, pathname: string, hash: string,
): 'projects' | 'onboarding' | 'work' => {
  if (pathname === '/projects' || hash === '#projects') return 'projects'
  if (project.phase._tag === 'Onboarding' || hash === '#onboarding') return 'onboarding'
  return 'work'
}

// The ticket chips: current root tasks that have not ended, in root order, by key and name.
// Done and Dropped are closed; a split parent stays open while its parts run (P21).
export const openTicketChips = (
  project: Project,
): readonly { readonly key: Of<typeof TaskKey>; readonly name: Of<typeof Name> }[] =>
  rootTasks(project)
    .filter((task) => taskMembership(project, task) === 'Current' &&
      task.phase._tag !== 'Done' && task.phase._tag !== 'Dropped')
    .map((task) => ({ key: task.key, name: task.name }))

// The folder's projects wire shape: each card's W9 fields with its waits encoded through the
// existing domain schemas. Decoding is checked; a malformed response is unavailable.
const decodeProjectCards = (payload: unknown): readonly ProjectCard[] | undefined => {
  const waitFor = Schema.Literals([
    'Report', 'Answer', 'Choose', 'Assign', 'Split', 'Assess', 'TryAgain', 'DraftFix',
    'Contract', 'Stop', 'Interference',
  ])
  const wait = Schema.Struct({
    subject: Schema.Union([
      Schema.TaggedStruct('Project', {}),
      Schema.TaggedStruct('Task', { task: Task }),
      Schema.TaggedStruct('Proposal', { proposal: Proposal }),
      Schema.TaggedStruct('Question', { question: Question, owner: QuestionOwner }),
    ]),
    for: waitFor,
    changedIn: EventNumber,
  })
  const response = Schema.Struct({
    projects: Schema.Array(Schema.Struct({
      name: ProjectName,
      tickets: Schema.Array(Name),
      waits: Schema.Array(wait),
    })),
  })
  const decoded = Schema.decodeUnknownResult(response, { onExcessProperty: 'error' })(payload)
  return Result.isFailure(decoded) ? undefined : decoded.success.projects
}

// A first reading is a silent baseline; a new identity rings once. Removed identities are
// not news, and a same-size replacement is still news.
const newIdentities = (
  seen: { current: readonly string[] | null },
  identities: readonly string[],
): boolean => {
  const prior = seen.current
  seen.current = identities
  if (prior === null) return false
  const known = new Set(prior)
  return identities.some((identity) => !known.has(identity))
}

// The three event alerts besides the owner waits: a task is raised, a ticket is finished, a
// staff member stops answering. Each event's toggle is checked when it rings.
const useEventChimes = (
  preferences: DisplayPreferences,
  raiseIds: readonly string[],
  ticketIds: readonly string[],
  downIds: readonly string[] | null,
): void => {
  const seenRaise = useRef<readonly string[] | null>(null)
  const seenTicket = useRef<readonly string[] | null>(null)
  const seenDown = useRef<readonly string[] | null>(null)
  const heard = useRef(preferences)
  heard.current = preferences
  const raiseSignature = raiseIds.join('\u0000')
  const ticketSignature = ticketIds.join('\u0000')
  const downSignature = downIds === null ? null : downIds.join('\u0000')
  useEffect(() => {
    const newRaise = newIdentities(seenRaise, raiseIds)
    const newTicket = newIdentities(seenTicket, ticketIds)
    const newDown = downIds === null ? false : newIdentities(seenDown, downIds)
    if ((newRaise && alertEnabled(heard.current, 'raise')) ||
        (newTicket && alertEnabled(heard.current, 'ticket')) ||
        (newDown && alertEnabled(heard.current, 'down'))) playChime()
  }, [raiseSignature, ticketSignature, downSignature])
}

function WorkShell({
  folder, projectName, currentProject, project, history, events, submit, markerFiles, connection,
}: {
  readonly folder: string
  readonly projectName: string
  readonly currentProject: Of<typeof ProjectName>
  readonly project: Project
  readonly history: History
  readonly events: readonly StoredEvent[]
  readonly submit: (submission: Submission) => Promise<ProposalReply>
  readonly markerFiles: () => Promise<Of<typeof ApprovedFiles>>
  readonly connection: PageConnection
}) {
  const display = useDisplayPreferences()
  const preferences = display.preferences
  const [, setRouteTick] = useState(0)
  const route = shellRoute(project, location.pathname, location.hash)
  useEffect(() => {
    const sync = () => setRouteTick((tick) => tick + 1)
    window.addEventListener('popstate', sync)
    window.addEventListener('hashchange', sync)
    return () => {
      window.removeEventListener('popstate', sync)
      window.removeEventListener('hashchange', sync)
    }
  }, [])

  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [ticketFilter, setTicketFilter] = useState<Of<typeof TaskKey> | null>(null)
  const tickets = openTicketChips(project)
  const ticketSignature = tickets.map(({ key }) => String(key)).join('\u0000')
  useEffect(() => {
    if (ticketFilter !== null && !tickets.some(({ key }) => key === ticketFilter))
      setTicketFilter(null)
  }, [ticketFilter, ticketSignature])

  const [taskKey, setTaskKey] = useState<Of<typeof TaskKey> | null>(null)
  const [stackKeys, setStackKeys] = useState<readonly Of<typeof TaskKey>[] | null>(null)
  const [terminalKey, setTerminalKey] = useState<Of<typeof StaffSessionKey> | null>(null)
  const openTask = (key: Of<typeof TaskKey>) => {
    setSidebarOpen(false)
    setStackKeys(null)
    setTerminalKey(null)
    setTaskKey(key)
  }
  const openStack = (keys: readonly Of<typeof TaskKey>[]) => {
    setTaskKey(null)
    setTerminalKey(null)
    setStackKeys(keys)
  }
  const openTerminal = (key: Of<typeof StaffSessionKey>) => {
    setTaskKey(null)
    setStackKeys(null)
    setTerminalKey(key)
  }

  const [usageByStaff, setUsageByStaff] = useState<ReadonlyMap<Of<typeof StaffKey>, Quota>>(() => new Map())
  const [livenessByStaff, setLivenessByStaff] = useState<
    ReadonlyMap<Of<typeof StaffKey>, StaffLiveness> | null
  >(null)
  const [threadsBySession, setThreadsBySession] = useState<ReadonlyMap<
    Of<typeof StaffSessionKey>,
    Readonly<{ readonly name: Of<typeof Name> | null; readonly href: string }>
  >>(() => new Map())

  useEffect(() => {
    let stopped = false
    let busy = false
    const load = async () => {
      if (busy) return
      busy = true
      try {
        const response = await fetch(new URL('/api/project/usage', location.origin))
        if (!response.ok) return
        const payload: unknown = await response.json()
        if (!isRecord(payload) || !isRecord(payload.usage)) return
        const next = new Map<Of<typeof StaffKey>, Quota>()
        for (const [rawKey, rawQuota] of Object.entries(payload.usage)) {
          const key = Schema.decodeUnknownResult(StaffKey)(rawKey)
          const quota = Schema.decodeUnknownResult(Quota, { onExcessProperty: 'error' })(rawQuota)
          if (Result.isFailure(key) || Result.isFailure(quota)) return
          next.set(key.success, quota.success)
        }
        if (!stopped) setUsageByStaff(next)
      } catch {
        // Keep the last reading; the connection banner reports a failed read.
      } finally {
        busy = false
      }
    }
    void load()
    const timer = setInterval(() => { void load() }, 30_000)
    return () => {
      stopped = true
      clearInterval(timer)
    }
  }, [])

  useEffect(() => {
    let stopped = false
    let busy = false
    const load = async () => {
      if (busy) return
      busy = true
      try {
        const response = await fetch(new URL('/api/project/liveness', location.origin))
        if (!response.ok) return
        const payload: unknown = await response.json()
        if (!isRecord(payload) || !isRecord(payload.staff)) return
        const next = new Map<Of<typeof StaffKey>, StaffLiveness>()
        for (const [rawKey, rawState] of Object.entries(payload.staff)) {
          const key = Schema.decodeUnknownResult(StaffKey)(rawKey)
          const state = Schema.decodeUnknownResult(StaffLiveness, { onExcessProperty: 'error' })(rawState)
          if (Result.isFailure(key) || Result.isFailure(state)) return
          next.set(key.success, state.success)
        }
        if (!stopped) setLivenessByStaff(next)
      } catch {
        // Keep the last reading; a dropped liveness read is not proof of anything.
      } finally {
        busy = false
      }
    }
    void load()
    const timer = setInterval(() => { void load() }, 1_000)
    return () => {
      stopped = true
      clearInterval(timer)
    }
  }, [])

  const sessionSignature = [...project.sessions.values()].map((session) => {
    if (session._tag === 'Live' || session._tag === 'Paused')
      return `${String(session.key)}:${session._tag}:${session.address._tag}:${runnerId(session.address)}`
    return `${String(session.key)}:${session._tag}`
  }).sort().join('\u0000')

  useEffect(() => {
    let stopped = false
    let busy = false
    const load = async () => {
      if (busy) return
      busy = true
      try {
        const response = await fetch(new URL('/api/project/threads', location.origin))
        if (!response.ok) return
        const payload: unknown = await response.json()
        if (!isRecord(payload) || !isRecord(payload.threads)) return
        const next = new Map<Of<typeof StaffSessionKey>, Readonly<{
          readonly name: Of<typeof Name> | null
          readonly href: string
        }>>()
        for (const [rawKey, rawRead] of Object.entries(payload.threads)) {
          if (!isRecord(rawRead)) continue
          const key = Schema.decodeUnknownResult(StaffSessionKey)(rawKey)
          if (Result.isFailure(key)) continue
          let name: Of<typeof Name> | null = null
          if (rawRead.name !== null) {
            const decoded = Schema.decodeUnknownResult(Name)(rawRead.name)
            if (Result.isFailure(decoded)) continue
            name = decoded.success
          }
          const href = Schema.decodeUnknownResult(Address.Web)(rawRead.href)
          if (Result.isFailure(href)) continue
          next.set(key.success, { name, href: href.success })
        }
        if (!stopped) setThreadsBySession(next)
      } catch {
        // Thread names are best effort; the staff card falls back to the thread address.
      } finally {
        busy = false
      }
    }
    void load()
    const timer = setInterval(() => { void load() }, 5_000)
    return () => {
      stopped = true
      clearInterval(timer)
    }
  }, [sessionSignature])

  const [projects, setProjects] = useState<readonly ProjectCard[]>([])
  const [projectsState, setProjectsState] = useState<
    | Readonly<{ readonly _tag: 'Ready' }>
    | Readonly<{ readonly _tag: 'Loading' }>
    | Readonly<{ readonly _tag: 'Unavailable'; readonly problem: string }>
  >({ _tag: 'Loading' })
  useEffect(() => {
    if (route !== 'projects') return undefined
    let stopped = false
    setProjectsState({ _tag: 'Loading' })
    const load = async () => {
      try {
        const response = await fetch(new URL('/api/project/projects', location.origin))
        if (!response.ok) {
          if (!stopped) setProjectsState({ _tag: 'Unavailable', problem: '' })
          return
        }
        const cards = decodeProjectCards(await response.json())
        if (stopped) return
        if (cards === undefined) {
          setProjectsState({ _tag: 'Unavailable', problem: '' })
          return
        }
        setProjects(cards)
        setProjectsState({ _tag: 'Ready' })
      } catch (error) {
        if (!stopped) setProjectsState({
          _tag: 'Unavailable', problem: error instanceof Error ? error.message : '',
        })
      }
    }
    void load()
    return () => { stopped = true }
  }, [route])

  const waits = ownerWaits(project, project.owner, events, undefined, history)
  useChime(waits, preferences)
  const raiseIdentities = events
    .filter((event) => event.line === 'Task' && event.move === 'raise')
    .map((event) => `${String(event.key)}:${String(event.number)}`)
  const ticketIdentities = rootTasks(project)
    .filter((task) => taskMembership(project, task) === 'Current' && task.phase._tag === 'Done')
    .map((task) => `${String(task.key)}:${String(task.changedIn)}`)
  const downIdentities = livenessByStaff === null ? null
    : [...livenessByStaff.entries()].flatMap(([key, state]) =>
      state._tag === 'Gone' ? [`${String(key)}:${String(state.since.epochMilliseconds)}`] : [])
  useEventChimes(preferences, raiseIdentities, ticketIdentities, downIdentities)

  const showProjects = () => {
    window.history.pushState(null, '', '/projects')
    setRouteTick((tick) => tick + 1)
  }
  const stale = connectionStale(connection)
  const topbar = workTopbar({
    folder,
    project: projectName,
    screen: route === 'projects' ? 'projects' : route === 'onboarding' ? 'onboarding' : 'work',
    sidebarOpen,
    onToggleSidebar: () => setSidebarOpen((open) => !open),
    onShowProjects: showProjects,
    tickets,
    selectedTicket: ticketFilter,
    onSelectTicket: (key) => setTicketFilter(key),
  })

  const usageFor = (staff: Staff) => workUsage({ quota: usageByStaff.get(staff.key) })
  const downFor = (staff: Staff): string | undefined => {
    const state = livenessByStaff?.get(staff.key)
    return state === undefined ? undefined : staffLivenessCardWords(state)
  }

  const body = route === 'projects'
    ? projectProjects({ folder, projects, current: currentProject, state: projectsState })
    : route === 'onboarding'
      ? onboardingView({ project, history, events, submit, markerFiles })
      : html`<div class=${stale ? 'wk stale' : 'wk'} data-stale=${stale ? 'true' : undefined}>
          <div>
            <section class="panel">
              ${workCanvas({
                project, history, events, ticketFilter, openTask, openStack,
              })}
            </section>
            ${workPipeline({ project, guidance: history.guidance })}
          </div>
          <aside class="side">
            ${workStaff({
              project, history, events, threads: threadsBySession,
              openTerminal, openTask, downFor, usageFor,
            })}
          </aside>
        </div>`

  const drawer = sidebarOpen
    ? workSidebar({
      project, events, openTask, onClose: () => setSidebarOpen(false), display,
    })
    : null

  const taskModal = taskKey === null ? null : taskViewModal({
    project, history, events, taskKey, openTask, onClose: () => setTaskKey(null),
  })
  const stackModal = stackKeys === null || stackKeys.length === 0 ? null : modal({
    title: Name.make(taskStackModalTitleWords(stackKeys.length)),
    kind: Name.make('wide'),
    headingAside: null,
    onClose: () => setStackKeys(null),
    children: html`<ol class="qstack" aria-label=${taskStackListWords}>
      ${stackKeys.flatMap((key, index) => {
        const task = project.tasks.get(key)
        if (task === undefined) return []
        const root = runRoot(project, task)
        return [html`<li class="qitem" key=${key} style=${{ '--d': `${index * 60}ms` }}>
          <div class="qhead">
            <span class="qn">${index + 1}</span>
            <div><small>${root.name}</small><h3>${task.name}</h3></div>
          </div>
          ${taskView({ project, history, events, taskKey: key, openTask })}
        </li>`]
      })}
    </ol>`,
  })
  const terminalModal = terminalKey === null ? null : terminalDialog({
    project, sessionKey: terminalKey, onClose: () => setTerminalKey(null),
  })

  return html`<div class=${stale ? 'wp-shell stale' : 'wp-shell'} data-stale=${stale ? 'true' : undefined}>
    ${connectionBanner({ connection })}
    ${topbar}
    ${body}
    ${drawer}
    ${taskModal}
    ${stackModal}
    ${terminalModal}
  </div>`
}

export const workShell = (
  props: Parameters<typeof WorkShell>[0],
  key?: string | number,
): ReturnType<typeof html> =>
  html`<${WorkShell} ...${props} key=${key} />`
