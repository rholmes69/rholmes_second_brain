#!/usr/bin/env node
// Deterministic daily-briefing generator. No LLM involved anywhere in this
// file, on purpose: the Ollama fallback model proved unreliable at the
// original "read several files and synthesize a report" task -- verified
// live on 2026-08-07, it repeatedly fabricated a generic "Project X /
// Project Y / Project Z" placeholder briefing instead of doing the work,
// even after retries, even while confidently claiming success. This script
// replaces that whole approach: it only ever extracts and lists what's
// literally written in each project note (a status/owner field if present,
// the most recent dated subsection if present), so nothing here can be
// invented. Less polished prose, zero hallucination risk -- the tradeoff
// the user explicitly asked for.
import { readFile, readdir, appendFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'

const VAULT_ROOT = '/home/rholmes/second-brain-vault/Second_Brain'

// Project notes outside Projects/ that should still appear in the briefing.
// Everything under Projects/ is picked up automatically; add stragglers here.
const EXTRA_PATHS = ['1_Doing/Company/Beta Release Project Notes.md']

async function findProjectFiles() {
  const projectsDir = path.join(VAULT_ROOT, 'Projects')
  const files = []
  if (existsSync(projectsDir)) {
    const entries = await readdir(projectsDir, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        files.push(path.join('Projects', entry.name))
      }
    }
  }
  for (const extra of EXTRA_PATHS) {
    if (existsSync(path.join(VAULT_ROOT, extra))) files.push(extra)
  }
  return files
}

function extractField(text, pattern) {
  const match = text.match(pattern)
  return match ? match[1].trim() : null
}

function extractTitle(text, fallback) {
  const h1 = text.match(/^#\s+(.+)$/m)
  if (h1) return h1[1].trim()
  const frontmatterTitle = text.match(/^---[\s\S]*?^title:\s*(.+)$[\s\S]*?^---/m)
  if (frontmatterTitle) return frontmatterTitle[1].trim()
  return fallback
}

// Finds the most recent "### YYYY-MM-DD" / "## YYYY-MM-DD" heading and
// returns the text under it (up to the next heading), trimmed to a
// reasonable excerpt length. Real quoted content, not a summary.
function extractLatestDatedSection(text) {
  const headingRe = /^#{2,3}\s+(\d{4}-\d{2}-\d{2})\s*$/gm
  const matches = [...text.matchAll(headingRe)]
  if (matches.length === 0) return null
  const last = matches[matches.length - 1]
  const startOfBody = last.index + last[0].length
  const rest = text.slice(startOfBody)
  const nextHeadingOffset = rest.search(/^#{1,3}\s/m)
  const body = nextHeadingOffset === -1 ? rest : rest.slice(0, nextHeadingOffset)
  const trimmed = body.trim().replace(/\s+/g, ' ')
  return { date: last[1], text: trimmed.length > 400 ? trimmed.slice(0, 400) + '…' : trimmed }
}

async function summarizeFile(relPath) {
  const text = await readFile(path.join(VAULT_ROOT, relPath), 'utf-8')
  const title = extractTitle(text, path.basename(relPath, '.md'))
  const status = extractField(text, /\*\*Status:\*\*\s*(.+)/) || extractField(text, /^status:\s*(.+)$/m)
  const owner = extractField(text, /\*\*Owner(?:\/Lead)?:\*\*\s*(.+)/)
  const latest = extractLatestDatedSection(text)

  const parts = []
  if (status) parts.push(`Status: ${status}`)
  if (owner) parts.push(`Owner: ${owner}`)
  if (latest) parts.push(`Latest update (${latest.date}): ${latest.text}`)
  const detail = parts.length > 0 ? parts.join(' | ') : '(no status/owner/dated update found in this note -- worth checking manually)'

  return `- **${title}** (\`${relPath}\`) — ${detail}`
}

async function main() {
  const files = await findProjectFiles()
  if (files.length === 0) {
    console.log('No project files found -- nothing to write.')
    return
  }

  const lines = []
  for (const relPath of files) {
    try {
      lines.push(await summarizeFile(relPath))
    } catch (error) {
      lines.push(`- \`${relPath}\` — (failed to read: ${error instanceof Error ? error.message : String(error)})`)
    }
  }

  const today = new Date().toISOString().slice(0, 10)
  const notePath = path.join(VAULT_ROOT, 'Daily Briefing.md')

  // Idempotent: skip instead of duplicating if today's section is already
  // there (a reboot, a manual re-run, or a second cron fire shouldn't pile
  // up repeats).
  if (existsSync(notePath)) {
    const existing = await readFile(notePath, 'utf-8')
    if (existing.includes(`# ${today}`)) {
      console.log(`Today's section (# ${today}) already exists -- skipping to avoid a duplicate.`)
      return
    }
  }

  const section =
    `# ${today}\n\n` +
    `Daily Briefing — ${today} (generated deterministically from your project notes; no LLM involved, so nothing here is invented)\n\n` +
    lines.join('\n') +
    '\n'

  if (existsSync(notePath)) {
    await appendFile(notePath, `\n---\n\n${section}`, 'utf-8')
  } else {
    await writeFile(notePath, section, 'utf-8')
  }
  console.log(`Wrote ${files.length} project section(s) to Daily Briefing.md for ${today}.`)
}

main().catch((error) => {
  console.error('generate-daily-briefing failed:', error)
  process.exit(1)
})
