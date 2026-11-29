// Link the project skills into the local Claude and agents folders.
import { lstatSync, mkdirSync, readlinkSync, symlinkSync, unlinkSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { excludeFromGit } from './git-exclude.ts'

// The code root, as the bundle sees it too: bin/work.js writes each source file's own folder in
// place of import.meta.dir, so the link never points into .cache/.
const ROOT = resolve(import.meta.dir, '..', '..')
export const SKILLS = ['aristoteles', 'assess', 'work', 'role-fitness'] as const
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
const isAristotelesSkill = (target: string, skill: Skill): boolean => {
  const path = slash(target)
  return path.endsWith(`/skills/${skill}/SKILL.md`) &&
    (path.includes('aristoteles/skills/') || path.includes('.aristoteles/'))
}
const isAristotelesFolder = (target: string, skill: Skill): boolean => {
  const path = slash(target)
  return path.endsWith(`/skills/${skill}`) &&
    (path.includes('aristoteles/skills/') || path.includes('.aristoteles/'))
}

export const installSkill = (dir: string): string => {
  const linked: Array<{ readonly skill: Skill; readonly files: Array<string> }> = []
  const updated: Array<string> = []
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
  }
  const excluded = excludeFromGit(dir, ours)
  const lines = [
    ...linked.map(({ skill, files }) => `linked the /${skill} skill: ${files.join(', ')} -> ${skillFile(skill)}`),
    ...updated.map((line) => `updated ${line}`),
    ...(excluded.length ? [`git of the dir excludes ${excluded.join(', ')}`] : []),
    ...kept.map((k) => `kept ${k}; the install does not change it`),
    ...stale.map((warning) => `warning ${warning}`),
  ]
  return lines.length ? lines.join('\n') : 'the /aristoteles, /assess, /work, and /role-fitness skills are linked already; nothing changed.'
}
