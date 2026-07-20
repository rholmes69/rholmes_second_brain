import { DatabaseSync } from 'node:sqlite'
import { mkdir, readFile, appendFile, access } from 'fs/promises'
import { join } from 'path'

const MEMORY_DIR = join(__dirname, '../../memory')
const SHORT_TERM_PATH = join(MEMORY_DIR, 'memory.md')
const LONG_TERM_DB_PATH = join(MEMORY_DIR, 'long_term.db')

// Quarto-flavored frontmatter/structure as requested, though note this file
// is only ever read/appended by JARVIS as plain text -- there's no Quarto
// render step (no code chunks, nothing rendered to HTML/PDF); the .qmd
// conventions here are just the document shape, not the toolchain.
const SHORT_TERM_HEADER = `---
title: JARVIS Short-Term Memory
format: gfm
---

# JARVIS Short-Term Memory

Session-scoped notes JARVIS has explicitly chosen to remember via the remember_short_term tool.
Not a durable record -- see long_term.db (recall_long_term) for that.
`

async function ensureMemoryDir(): Promise<void> {
  await mkdir(MEMORY_DIR, { recursive: true })
}

async function ensureShortTermFile(): Promise<void> {
  await ensureMemoryDir()
  try {
    await access(SHORT_TERM_PATH)
  } catch {
    await appendFile(SHORT_TERM_PATH, SHORT_TERM_HEADER)
  }
}

export async function rememberShortTerm(note: string): Promise<string> {
  await ensureShortTermFile()
  const timestamp = new Date().toISOString()
  await appendFile(SHORT_TERM_PATH, `\n- **${timestamp}** -- ${note}\n`)
  return 'Saved to short-term memory.'
}

export async function recallShortTerm(): Promise<string> {
  await ensureShortTermFile()
  return readFile(SHORT_TERM_PATH, 'utf-8')
}

let db: DatabaseSync | undefined

function getDb(): DatabaseSync {
  if (!db) {
    db = new DatabaseSync(LONG_TERM_DB_PATH)
    db.exec(`
      CREATE TABLE IF NOT EXISTS facts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        content TEXT NOT NULL,
        tags TEXT,
        created_at TEXT NOT NULL
      )
    `)
  }
  return db
}

export async function rememberLongTerm(content: string, tags?: string): Promise<string> {
  await ensureMemoryDir() // must exist before DatabaseSync opens the file
  getDb()
    .prepare('INSERT INTO facts (content, tags, created_at) VALUES (?, ?, ?)')
    .run(content, tags ?? null, new Date().toISOString())
  return 'Saved to long-term memory.'
}

interface FactRow {
  id: number
  content: string
  tags: string | null
  created_at: string
}

export async function recallLongTerm(query: string): Promise<string> {
  await ensureMemoryDir()
  const rows = getDb()
    .prepare('SELECT * FROM facts WHERE content LIKE ? OR tags LIKE ? ORDER BY created_at DESC LIMIT 20')
    .all(`%${query}%`, `%${query}%`) as unknown as FactRow[]

  if (rows.length === 0) return 'No matching long-term memories found.'
  return rows.map((row) => `[${row.created_at}] ${row.content}${row.tags ? ` (tags: ${row.tags})` : ''}`).join('\n')
}
