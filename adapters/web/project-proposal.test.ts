import { expect, test } from 'bun:test'
import { Schema } from 'effect'
import { type Project, ProposalValue } from '../../core/schema/project.ts'
import { proposalTitle } from './app/project-proposal.ts'

// 4a adds a Role proposal arm; its card title is the name the proposal carries.
test('a Role proposal is titled by the name it carries', () => {
  const value = Schema.decodeUnknownSync(ProposalValue)({
    _tag: 'Role',
    change: {
      _tag: 'Added', name: 'Writer', icon: 'https://example.test/icons/writer.svg',
      summary: { lead: 'Writes the project’s documentation', points: ['The handbook covers each project area.'] },
      introduction: 'Turn the project’s guidance into clear pages.',
      duties: ['Write the handbook'],
    },
  })
  expect(proposalTitle(null as unknown as Project, value)).toBe('Writer')
})
