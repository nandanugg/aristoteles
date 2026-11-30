// Link the project skills into the local Claude and agents folders.
import { lstatSync, mkdirSync, readlinkSync, rmdirSync, symlinkSync, unlinkSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { excludeFromGit } from './git-exclude.ts'
import { Rationale, type Of } from '../../core/schema/project.ts'

// The code root, as the bundle sees it too: bin/work.js writes each source file's own folder in
// place of import.meta.dir, so the link never points into .cache/.
const ROOT = resolve(import.meta.dir, '..', '..')
export const SKILLS = ['aristoteles'] as const
// The skills of earlier installs: the CLI guides replaced them. A link into an Aristoteles
// checkout is removed; a skill of the project's own is kept.
export const RETIRED_SKILLS = ['assess', 'work', 'role-fitness'] as const
export type Skill = typeof SKILLS[number]
export const SKILL_FILE = join(ROOT, 'skills', 'aristoteles', 'SKILL.md')
const FOLDERS = ['.claude/skills', '.agents/skills']
const skillFile = (skill: Skill) => join(ROOT, 'skills', skill, 'SKILL.md')
const skillFolder = (skill: Skill) => join(ROOT, 'skills', skill)

// What is at a path, without following a link: nothing, a link (to where), a folder, or a file.
type At =
  | { readonly _tag: 'None' }
  | { readonly _tag: 'Link'; readonly to: string }
  | { readonly _tag: 'Folder' }
  | { readonly _tag: 'File' }
const at = (path: string): At => {
  try {
    const stat = lstatSync(path)
    if (stat.isSymbolicLink()) return { _tag: 'Link', to: readlinkSync(path) }
    return stat.isDirectory() ? { _tag: 'Folder' } : { _tag: 'File' }
  } catch {
    return { _tag: 'None' }
  }
}
const absoluteTarget = (link: string, target: string) => resolve(dirname(link), target)
const slash = (path: string) => path.replaceAll('\\', '/')
// An Aristoteles skill may live in another checkout or in ~/.aristoteles/code. A link there is
// stale, not the project's own: the install can safely replace it with this checkout's skill.
const isAristotelesSkill = (target: string, skill: string): boolean => {
  const path = slash(target)
  return path.endsWith(`/skills/${skill}/SKILL.md`) &&
    (path.includes('aristoteles/skills/') || path.includes('.aristoteles/') ||
      resolve(target) === join(ROOT, 'skills', skill, 'SKILL.md'))
}
const isAristotelesFolder = (target: string, skill: string): boolean => {
  const path = slash(target)
  return path.endsWith(`/skills/${skill}`) &&
    (path.includes('aristoteles/skills/') || path.includes('.aristoteles/') ||
      resolve(target) === resolve(ROOT, 'skills', skill))
}

// The earlier installs linked the assessment, work, and role-fitness skills. Their text lives
// in the CLI guides now; a link into an Aristoteles checkout goes with them. The folder is
// relative to the project, so any configured skills folder takes the same rule.
export const removeRetiredSkills = (dir: string, folder: string): readonly Of<typeof Rationale>[] => {
  const removed: Of<typeof Rationale>[] = []
  for (const skill of RETIRED_SKILLS) {
    const skillPath = join(dir, folder, skill)
    const folderAt = at(skillPath)
    if (folderAt._tag === 'Link' && isAristotelesFolder(absoluteTarget(skillPath, folderAt.to), skill)) {
      unlinkSync(skillPath)
      removed.push(Rationale.make(`${join(folder, skill)} (the CLI guides replaced the /${skill} skill)`))
      continue
    }
    const file = join(folder, skill, 'SKILL.md')
    const fileAt = at(join(dir, file))
    if (fileAt._tag === 'Link' && isAristotelesSkill(absoluteTarget(join(dir, file), fileAt.to), skill)) {
      unlinkSync(join(dir, file))
      try { rmdirSync(join(dir, folder, skill)) } catch { /* the project keeps something else here */ }
      removed.push(Rationale.make(`${file} (the CLI guides replaced the /${skill} skill)`))
    }
  }
  return removed
}

export const installSkill = (dir: string): string => {
  const linked: Array<{ readonly skill: Skill; readonly files: Array<string> }> = []
  const updated: Array<string> = []
  const removed: Array<string> = []
  const ours: Array<string> = []
  const kept: Array<string> = []
  const stale: Array<string> = []
  for (const folder of FOLDERS) {
    for (const skill of SKILLS) {
      const skillPath = join(folder, skill)
      const file = join(skillPath, 'SKILL.md')
      const target = skillFile(skill)
      const folderAt = at(join(dir, skillPath))
      // An old link of the whole folder (work start linked folders before): a write of SKILL.md
      // through it would land in this code's own skill folder, so the link goes first.
      if (folderAt._tag === 'Link' && (absoluteTarget(join(dir, skillPath), folderAt.to) === skillFolder(skill) ||
          isAristotelesFolder(absoluteTarget(join(dir, skillPath), folderAt.to), skill))) {
        unlinkSync(join(dir, skillPath))
      }
      const current = at(join(dir, skillPath))
      if (current._tag === 'Link' || current._tag === 'File') {
        kept.push(`${skillPath} (the project's own)`)
        continue
      }
      const fileAt = at(join(dir, file))
      if (fileAt._tag === 'Link') {
        const to = absoluteTarget(join(dir, file), fileAt.to)
        if (to === target) {
          ours.push(file)
          continue
        }
        if (isAristotelesSkill(to, skill)) {
          unlinkSync(join(dir, file))
          symlinkSync(target, join(dir, file))
          updated.push(`${file} -> ${target} (was ${fileAt.to})`)
          ours.push(file)
          continue
        }
        stale.push(`${file} (it links to ${fileAt.to}, not this checkout); remove it and run work skill install to relink`)
        continue
      }
      if (fileAt._tag !== 'None') {
        kept.push(`${file} (the project's own)`)
        continue
      }
      mkdirSync(join(dir, skillPath), { recursive: true })
      symlinkSync(target, join(dir, file))
      const entry = linked.find((value) => value.skill === skill)
      if (entry) entry.files.push(file)
      else linked.push({ skill, files: [file] })
      ours.push(file)
    }
    // The earlier installs linked the assessment, work, and role-fitness skills; the CLI
    // guides replaced them.
    removed.push(...removeRetiredSkills(dir, folder))
  }
  const excluded = excludeFromGit(dir, ours)
  const lines = [
    ...linked.map(({ skill, files }) => `linked the /${skill} skill: ${files.join(', ')} -> ${skillFile(skill)}`),
    ...updated.map((line) => `updated ${line}`),
    ...removed.map((line) => `removed ${line}`),
    ...(excluded.length ? [`git of the dir excludes ${excluded.join(', ')}`] : []),
    ...kept.map((k) => `kept ${k}; the install does not change it`),
    ...stale.map((warning) => `warning ${warning}`),
  ]
  return lines.length ? lines.join('\n') : 'the /aristoteles skill is linked already; nothing changed.'
}
