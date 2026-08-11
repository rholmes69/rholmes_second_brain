import Anthropic from '@anthropic-ai/sdk'
import { existsSync, readdirSync, readFileSync } from 'fs'
import { join } from 'path'

export interface Skill {
  name: string
  description: string
  // Absolute path to the skill's SKILL.md, so the body can be read lazily on
  // demand (read_skill) rather than held in memory for every skill at once.
  path: string
}

/**
 * Splits a SKILL.md into its `---`-fenced frontmatter block and the body that
 * follows. Returns null when the file doesn't open with a `---` fence. The
 * parser is intentionally tiny (no gray-matter dependency): frontmatter here is
 * only ever a handful of `key: value` lines.
 */
function splitFrontmatter(raw: string): { frontmatter: string; body: string } | null {
  // Tolerate a leading BOM/blank lines before the opening fence.
  const text = raw.replace(/^﻿/, '')
  const match = text.match(/^\s*---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n?([\s\S]*)$/)
  if (!match) return null
  return { frontmatter: match[1], body: match[2] }
}

/** Reads a single `key: value` line out of a frontmatter block (first match wins). */
function readFrontmatterField(frontmatter: string, key: string): string | undefined {
  for (const line of frontmatter.split(/\r?\n/)) {
    const match = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/)
    if (match && match[1] === key) {
      // Strip surrounding quotes if present; trim trailing whitespace.
      return match[2].trim().replace(/^["']|["']$/g, '')
    }
  }
  return undefined
}

/**
 * Loads skills from immediate subdirectories of `dir`, each containing a
 * SKILL.md with `name` + `description` frontmatter. Returns [] (feature off) if
 * `dir` is undefined or missing -- the same graceful-degradation posture the
 * app takes for the optional Teams integration. Folders without a SKILL.md or
 * without valid frontmatter are skipped with a warning rather than aborting the
 * whole load.
 */
export function loadSkills(dir: string | undefined): Skill[] {
  if (!dir) return []
  if (!existsSync(dir)) {
    console.warn(`SKILLS_PATH "${dir}" does not exist -- no skills loaded.`)
    return []
  }

  const skills: Skill[] = []
  let entries: import('fs').Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    console.warn(`Could not read SKILLS_PATH "${dir}": ${error instanceof Error ? error.message : String(error)}`)
    return []
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const skillFile = join(dir, entry.name, 'SKILL.md')
    if (!existsSync(skillFile)) continue

    let parsed: { frontmatter: string; body: string } | null
    try {
      parsed = splitFrontmatter(readFileSync(skillFile, 'utf8'))
    } catch (error) {
      console.warn(`Skipping skill "${entry.name}": ${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    if (!parsed) {
      console.warn(`Skipping skill "${entry.name}": SKILL.md has no --- frontmatter block.`)
      continue
    }

    const name = readFrontmatterField(parsed.frontmatter, 'name')
    const description = readFrontmatterField(parsed.frontmatter, 'description')
    if (!name || !description) {
      console.warn(`Skipping skill "${entry.name}": frontmatter must set both "name" and "description".`)
      continue
    }

    skills.push({ name, description, path: skillFile })
  }

  console.log(`Loaded ${skills.length} skill(s) from ${dir}`)
  return skills
}

/**
 * Reads a skill's instruction body (everything after the frontmatter). Read
 * lazily so only the skills JARVIS actually invokes cost any context.
 */
export function readSkillBody(skill: Skill): string {
  const parsed = splitFrontmatter(readFileSync(skill.path, 'utf8'))
  return parsed ? parsed.body.trim() : ''
}

/** Formats the loaded skills as a `- name: description` catalog for the system prompt. */
export function buildSkillsCatalog(skills: Skill[]): string {
  return skills.map((skill) => `- ${skill.name}: ${skill.description}`).join('\n')
}

/**
 * Builds the read_skill tool. Its `name` argument is constrained to an enum of
 * the loaded skill names so Claude can only request a skill that exists.
 */
export function buildReadSkillTool(skills: Skill[]): Anthropic.Tool {
  return {
    name: 'read_skill',
    description:
      'Load the full instructions for one of the available skills before acting on a request it covers. Returns the skill body as plain text for you to follow.',
    input_schema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'The name of the skill to load',
          enum: skills.map((skill) => skill.name)
        }
      },
      required: ['name']
    }
  }
}
