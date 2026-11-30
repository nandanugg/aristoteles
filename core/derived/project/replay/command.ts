import { integer, record, type readTrace } from './driver.ts'
import { picked, type Plain } from './itf.probe.ts'

type Kind = 'success' | 'fault' | 'mutant'
type Trace = ReturnType<typeof readTrace>

type Receipt = { readonly rule: number; readonly captured: boolean; readonly running: boolean }
type Snapshot = {
  readonly phase: 'ReadyToReview' | 'Reviewing'
  readonly receipts: readonly Receipt[]
  readonly effects: readonly number[]
  readonly overlap: boolean
}

export interface CommandRecoveryPort {
  // Acquires the receipt's execution guard. A live guard answers Busy and runs nothing.
  readonly start: (rule: number) => Promise<'Started' | 'Busy'>
  // Runs the guard-held command, saves its capture and releases the guard.
  readonly capture: (rule: number) => Promise<void>
  // Runs the command, drops its uncaptured reply and releases the guard.
  readonly loseReply: (rule: number) => Promise<void>
  readonly restore: () => Promise<void>
  readonly startReview: () => Promise<void>
  readonly observe: () => Promise<Snapshot>
}

const model = (state: Readonly<Record<string, Plain>>): Snapshot => {
  const phase = state.phase
  if (phase !== 'ReadyToReview' && phase !== 'Reviewing') throw new Error('Unexpected command phase: ' + String(phase))
  const receipts = Array.isArray(state.receipts) ? state.receipts.map((item) => {
    const entry = record(item)
    return { rule: integer(entry.rule), captured: entry.captured === true, running: entry.running === true }
  }).sort((a, b) => a.rule - b.rule) : []
  if (!Array.isArray(state.effects)) throw new Error('The trace is missing its start sequence')
  return {
    phase,
    receipts,
    effects: state.effects.map(integer),
    overlap: state.overlap === true,
  }
}

const compare = (actual: Snapshot, expected: Snapshot): void => {
  if (actual.phase !== expected.phase || actual.overlap !== expected.overlap ||
      actual.effects.length !== expected.effects.length ||
      actual.effects.some((rule, index) => rule !== expected.effects[index]) ||
      JSON.stringify(actual.receipts) !== JSON.stringify(expected.receipts))
    throw new Error('Command recovery replay differs: ' + JSON.stringify({ expected, actual }))
}

// The trace starts and captures one receipt at a time. The runtime's store primitives are
// the same seam: a guard is held from reservation to capture, and a receipt without a
// capture may only be run again when no live guard holds it.
export const replayCommandRecovery = async (trace: Trace, kind: Kind, port: CommandRecoveryPort): Promise<void> => {
  let previous = model(trace.states[0]!.state)
  compare(await port.observe(), previous)
  for (const step of trace.states.slice(1)) {
    const expected = model(step.state)
    switch (step.action) {
      case '': break
      case 'start': {
        const rule = integer(picked(step.picks.rule))
        const status = await port.start(rule)
        // The mutant starts a second run while the first guard is live. The runtime
        // refuses it, so the replay stops at the point the model would have overlapped.
        if (kind === 'mutant' && expected.overlap && !previous.overlap) {
          if (status !== 'Busy') throw new Error('Production started a command under a live guard')
          return
        }
        if (status !== 'Started') throw new Error('Production refused a permitted command start')
        break
      }
      case 'capture': await port.capture(integer(picked(step.picks.rule))); break
      case 'loseReply': await port.loseReply(integer(picked(step.picks.rule))); break
      case 'restore': await port.restore(); break
      case 'startReview': await port.startReview(); break
      default: throw new Error('Unknown command recovery action: ' + step.action)
    }
    compare(await port.observe(), expected)
    previous = expected
  }
  if (kind === 'mutant') throw new Error('The command recovery mutant did not start a second run')
  if (kind === 'success' && (previous.phase !== 'Reviewing' || previous.effects.length !== 2))
    throw new Error('The success trace did not capture both commands')
  if (kind === 'fault' && (previous.phase !== 'Reviewing' || previous.effects.length !== 3))
    throw new Error('The fault trace did not run a lost reply again')
}
