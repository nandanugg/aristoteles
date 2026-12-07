import { describe, expect, it } from 'bun:test'
import { Schema } from 'effect'
import { toChildArray, type VNode } from 'preact'
import { ProposalValue, type ProjectPhase } from '../../../core/schema/project.ts'
import { activationStep, valueDetail } from '../app/project-activation.ts'

// activationStep reads only the phase tag and the work tag; the other approved fields belong to
// the approval itself and are exercised by the engine's own activation checks.
const phase = (value: object) => value as ProjectPhase

const role = Schema.decodeUnknownSync(ProposalValue)({
  _tag: 'Role',
  name: 'writer',
  summary: 'Writes the release notes.',
  introduction: 'The writer keeps the release notes current.',
  duties: ['Draft the notes.', 'Check every link.'],
})

const text = (node: VNode | string | number | undefined): string =>
  typeof node === 'string' ? node
    : typeof node === 'number' ? String(node)
      : node === undefined ? '' : toChildArray(node.props.children).map(text).join('')

describe('activation step words', () => {
  it('names what the owner or the server does at each phase', () => {
    expect(activationStep(phase({ _tag: 'Onboarding' })))
      .toBe('Accept the onboarding proposals, then review the activation files and artifacts.')
    expect(activationStep(phase({ _tag: 'Activating' })))
      .toBe('The host marks the approved files and acknowledges activation.')
    expect(activationStep(phase({ _tag: 'RollingBack' })))
      .toBe('The server restores the approved files and returns the project to onboarding.')
    expect(activationStep(phase({ _tag: 'Active', work: { _tag: 'NotStarted' } })))
      .toBe('Setup is active; work has not started.')
    expect(activationStep(phase({ _tag: 'Started', work: { _tag: 'Started', startedIn: 1 } })))
      .toBe('Work is open.')
    expect(activationStep(phase({ _tag: 'Ended' }))).toBe('The project ended.')
  })
})

describe('accepted proposal detail', () => {
  it('shows an accepted role value’s summary and duties', () => {
    const [summary, duties] = toChildArray(valueDetail(role)) as Array<VNode | string>
    expect(summary && typeof summary !== 'string'
      ? (summary.props as { readonly text?: string }).text : summary)
      .toBe('Writes the release notes.')
    const items = toChildArray((duties as VNode).props.children) as VNode[]
    expect(items.map((item) => text(item))).toEqual(['Draft the notes.', 'Check every link.'])
  })
})
