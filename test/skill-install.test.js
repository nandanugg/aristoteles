import { describe, expect, test } from 'bun:test'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const ROOT = join(import.meta.dir, '..')
const SKILL = join(ROOT, 'skills', 'aristoteles', 'SKILL.md')
const LINKS = ['.claude/skills/aristoteles/SKILL.md', '.agents/skills/aristoteles/SKILL.md']
const excludeOf = (dir) => readFileSync(join(dir, '.git', 'info', 'exclude'), 'utf8')
const project = () => mkdtempSync(join(tmpdir(), 'skill-project-'))
const install = (dir) => {
  const installed = Bun.spawnSync(['bun', join(ROOT, 'bin/work.js'), 'skill', 'install'], {
    cwd: dir, env: { ...process.env, WORK_DIR: dir },
  })
  expect(installed.stderr.toString()).toBe('')
  expect(installed.exitCode).toBe(0)
  return installed.stdout.toString()
}
const inGit = () => {
  const dir = project()
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  return dir
}

describe('work skill install', () => {
  test('the aristoteles skill links to its SKILL.md; git excludes each once; a second run changes nothing', () => {
    const dir = inGit()
    const out = install(dir)
    expect(out).toContain(`linked the /aristoteles skill: .claude/skills/aristoteles/SKILL.md, .agents/skills/aristoteles/SKILL.md -> ${SKILL}`)
    for (const folder of ['.claude', '.agents'])
      expect(readlinkSync(join(dir, `${folder}/skills/aristoteles/SKILL.md`))).toBe(SKILL)
    const excluded = excludeOf(dir)
    for (const link of LINKS) expect(excluded.split('\n').filter((l) => l === `/${link}`)).toHaveLength(1)
    const again = install(dir)
    expect(again).toStartWith('the /aristoteles skill is linked already; nothing changed.')
    expect(excludeOf(dir)).toBe(excluded)
    const status = Bun.spawnSync(['git', '-C', dir, 'status', '--porcelain', '--untracked-files=all']).stdout.toString()
    expect(status).not.toContain('skills/aristoteles')
  })

  test('a link to the entire installed skill is replaced with a local SKILL.md link', () => {
    const dir = inGit()
    const before = readFileSync(SKILL, 'utf8')
    mkdirSync(join(dir, '.claude', 'skills'), { recursive: true })
    symlinkSync(join(ROOT, 'skills', 'aristoteles'), join(dir, '.claude', 'skills', 'aristoteles'))
    install(dir)
    expect(lstatSync(join(dir, '.claude/skills/aristoteles')).isDirectory()).toBe(true)
    expect(readlinkSync(join(dir, '.claude/skills/aristoteles/SKILL.md'))).toBe(SKILL)
    expect(lstatSync(SKILL).isSymbolicLink()).toBe(false)
    expect(readFileSync(SKILL, 'utf8')).toBe(before)
  })

  test("a skill of the project's own stays", () => {
    const dir = inGit()
    const own = join(dir, '.agents/skills/aristoteles/SKILL.md')
    mkdirSync(dirname(own), { recursive: true })
    writeFileSync(own, 'our own skill\n')
    const out = install(dir)
    expect(out).toContain("kept .agents/skills/aristoteles/SKILL.md (the project's own); the install does not change it")
    expect(readFileSync(own, 'utf8')).toBe('our own skill\n')
    expect(readlinkSync(join(dir, '.claude/skills/aristoteles/SKILL.md'))).toBe(SKILL)
    expect(excludeOf(dir)).not.toContain('.agents/skills/aristoteles')
  })

  test('a link to another Aristoteles checkout is replaced with this checkout', () => {
    const dir = inGit()
    const other = join(dir, 'old-aristoteles/skills/aristoteles/SKILL.md')
    mkdirSync(dirname(other), { recursive: true })
    writeFileSync(other, 'old skill\n')
    mkdirSync(join(dir, '.claude/skills/aristoteles'), { recursive: true })
    symlinkSync(other, join(dir, '.claude/skills/aristoteles/SKILL.md'))
    const out = install(dir)
    expect(out).toContain('updated .claude/skills/aristoteles/SKILL.md -> ' + SKILL)
    expect(readlinkSync(join(dir, '.claude/skills/aristoteles/SKILL.md'))).toBe(SKILL)
    expect(readFileSync(other, 'utf8')).toBe('old skill\n')
  })

  test('retired assess, work, and role-fitness links into an Aristoteles checkout are removed', () => {
    const dir = inGit()
    for (const skill of ['assess', 'work', 'role-fitness']) {
      mkdirSync(join(dir, '.claude/skills', skill), { recursive: true })
      symlinkSync(join(ROOT, 'skills', skill, 'SKILL.md'), join(dir, '.claude/skills', skill, 'SKILL.md'))
    }
    const own = join(dir, '.agents/skills/assess/SKILL.md')
    mkdirSync(dirname(own), { recursive: true })
    writeFileSync(own, 'our own assess skill\n')
    const out = install(dir)
    for (const skill of ['assess', 'work', 'role-fitness']) {
      expect(out).toContain(`removed .claude/skills/${skill}/SKILL.md (the CLI guides replaced the /${skill} skill)`)
      expect(() => lstatSync(join(dir, '.claude/skills', skill))).toThrow()
    }
    expect(readFileSync(own, 'utf8')).toBe('our own assess skill\n')
    expect(readlinkSync(join(dir, '.claude/skills/aristoteles/SKILL.md'))).toBe(SKILL)
  })

  test('a link to a skill outside Aristoteles is kept with where it points and a relink warning', () => {
    const dir = inGit()
    const other = join(dir, 'vendor/skills/aristoteles/SKILL.md')
    mkdirSync(dirname(other), { recursive: true })
    writeFileSync(other, 'vendor skill\n')
    mkdirSync(join(dir, '.claude/skills/aristoteles'), { recursive: true })
    symlinkSync(other, join(dir, '.claude/skills/aristoteles/SKILL.md'))
    const out = install(dir)
    expect(out).toContain(`warning .claude/skills/aristoteles/SKILL.md (it links to ${other}, not this checkout); remove it and run work skill install to relink`)
    expect(readlinkSync(join(dir, '.claude/skills/aristoteles/SKILL.md'))).toBe(other)
    expect(readFileSync(other, 'utf8')).toBe('vendor skill\n')
  })

  test('outside git the link is made, and nothing is excluded', () => {
    const dir = project()
    const out = install(dir)
    expect(out).not.toContain('git of the dir excludes')
    expect(readlinkSync(join(dir, '.claude/skills/aristoteles/SKILL.md'))).toBe(SKILL)
  })
})
