import { promises as fs } from 'fs'
import { resolve, relative, join, extname, basename, sep } from 'path'
import { marked } from 'marked'
import sanitizeHtml from 'sanitize-html'

/**
 * Read-only vault file browser for the web UI's "Files" panel -- direct
 * filesystem access, deliberately bypassing both the Obsidian MCP server
 * (its list_notes only finds .md files as a flat list, with no folder
 * hierarchy or other file types -- built for LLM note-search, not a file
 * manager) and the LLM entirely. Browsing/rendering a file for display is a
 * well-defined, deterministic operation with no need for AI judgment, so
 * this stays a plain synchronous-feeling filesystem read, same reasoning as
 * fast-paths.ts and appendTimestampedSection in web-server.ts.
 */

export interface VaultEntry {
  name: string
  path: string // relative to vault root, forward-slash separated
  type: 'dir' | 'file'
  size?: number
  mtime?: string
}

export interface VaultListing {
  path: string
  entries: VaultEntry[]
}

export type VaultFileKind = 'markdown' | 'text' | 'image' | 'other'

export interface VaultFileView {
  path: string
  name: string
  kind: VaultFileKind
  size: number
  mtime: string
  html?: string // kind === 'markdown' -- rendered, sanitized
  raw?: string // kind === 'markdown' -- the true original source, for editing (never the wiki-link-preprocessed version -- see readVaultFile)
  text?: string // kind === 'text'
  note?: string // shown instead of a preview, e.g. "too large to preview"
}

const MARKDOWN_EXTENSIONS = new Set(['.md', '.markdown'])
const TEXT_EXTENSIONS = new Set([
  '.txt', '.csv', '.json', '.yaml', '.yml', '.log',
  '.js', '.ts', '.py', '.html', '.css', '.xml', '.ini', '.conf', '.sh', '.ps1'
])
const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml'
}

// Anything text/markdown larger than this is treated as "too large to
// preview" rather than risking a multi-MB payload landing in the browser.
const MAX_PREVIEW_BYTES = 2 * 1024 * 1024 // 2MB

function classifyExtension(ext: string): VaultFileKind {
  const lower = ext.toLowerCase()
  if (MARKDOWN_EXTENSIONS.has(lower)) return 'markdown'
  if (TEXT_EXTENSIONS.has(lower)) return 'text'
  if (IMAGE_MIME[lower]) return 'image'
  return 'other'
}

// --- Obsidian wiki-link preprocessing ---------------------------------------
//
// marked is a standard CommonMark/GFM parser -- it has no idea what
// `![[image.png]]` (an embed) or `[[Note Name]]` (a wiki-link) mean, and
// would otherwise render the literal brackets as plain text. Real Obsidian
// vault notes are full of both, so skipping this would make most notes look
// broken rather than just "not 100% Obsidian-faithful."

const WIKI_EMBED_RE = /!\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g
const WIKI_LINK_RE = /\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g

/**
 * Walks the whole vault once to map filename -> relative path, so a wiki
 * embed/link (which references a file by name, not a full path -- Obsidian
 * resolves this via its own internal index) can be matched to a real file.
 * Run once per markdown file view, not cached -- vaults in practice here are
 * small enough (hundreds to low thousands of files) that a full walk costs
 * well under a second; worth revisiting if that stops being true.
 */
async function buildVaultFileIndex(vaultRoot: string): Promise<Map<string, string>> {
  const index = new Map<string, string>()
  async function walk(dir: string): Promise<void> {
    const dirents = await fs.readdir(dir, { withFileTypes: true })
    for (const dirent of dirents) {
      if (dirent.name.startsWith('.')) continue
      const fullPath = join(dir, dirent.name)
      if (dirent.isDirectory()) {
        await walk(fullPath)
      } else if (dirent.isFile()) {
        const key = dirent.name.toLowerCase()
        if (!index.has(key)) index.set(key, relative(vaultRoot, fullPath).split(sep).join('/'))
      }
    }
  }
  await walk(vaultRoot)
  return index
}

/**
 * Rewrites Obsidian wiki syntax into plain markdown marked can render:
 *   ![[image.png]]   -> a real markdown image, if the name resolves to an
 *                       image file in the vault (via /api/vault/raw)
 *   ![[some-note]]    -> a plain "embedded: X" note -- transclusion (actually
 *                       inlining another note's content) isn't implemented,
 *                       this just avoids showing broken-looking brackets
 *   [[Note Name]]     -> italicized plain text (not a live in-app link --
 *                       navigating between notes from here isn't implemented)
 */
function resolveObsidianSyntax(markdown: string, fileIndex: Map<string, string>): string {
  const withEmbeds = markdown.replace(WIKI_EMBED_RE, (_match, rawName: string) => {
    const name = rawName.trim()
    const resolved = fileIndex.get(name.toLowerCase())
    const ext = extname(name).toLowerCase()
    if (resolved && IMAGE_MIME[ext]) {
      return `![${name}](/api/vault/raw?path=${encodeURIComponent(resolved)})`
    }
    return `*[embedded: ${name}]*`
  })
  return withEmbeds.replace(WIKI_LINK_RE, (_match, rawName: string, display?: string) => `*${(display || rawName).trim()}*`)
}

/**
 * Resolves a vault-relative path safely, rejecting anything that would
 * escape vaultRoot -- same threat model and approach as
 * obsidian-mcp-server's safeResolve: a path string from an HTTP request must
 * never be trusted to stay inside the vault on its own, regardless of how
 * "well-behaved" the one caller (this app's own web UI) is expected to be.
 */
export function safeResolveVaultPath(vaultRoot: string, relPath: string): string {
  const root = resolve(vaultRoot)
  const resolved = resolve(root, relPath || '.')
  if (resolved !== root && !resolved.startsWith(root + sep)) {
    throw new Error('Security violation: path escapes the vault root.')
  }
  return resolved
}

/** Lists the immediate children of a vault-relative directory (default: vault root). Skips dotfiles/dot-directories (.obsidian etc). */
export async function listVaultDirectory(vaultRoot: string, relDir: string): Promise<VaultListing> {
  const fullDir = safeResolveVaultPath(vaultRoot, relDir)
  const dirents = await fs.readdir(fullDir, { withFileTypes: true })

  const entries: VaultEntry[] = []
  for (const dirent of dirents) {
    if (dirent.name.startsWith('.')) continue
    const entryFullPath = join(fullDir, dirent.name)
    const entryRelPath = relative(vaultRoot, entryFullPath).split(sep).join('/')
    if (dirent.isDirectory()) {
      entries.push({ name: dirent.name, path: entryRelPath, type: 'dir' })
    } else if (dirent.isFile()) {
      const stat = await fs.stat(entryFullPath)
      entries.push({ name: dirent.name, path: entryRelPath, type: 'file', size: stat.size, mtime: stat.mtime.toISOString() })
    }
  }

  // Directories first, then files, alphabetical (case-insensitive) within
  // each group -- standard file-manager ordering.
  entries.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
  })

  return { path: (relDir || '').split(sep).join('/'), entries }
}

/**
 * Reads a vault-relative file for display. Markdown is rendered to
 * sanitized HTML server-side (marked + sanitize-html) so the browser only
 * ever needs to set innerHTML on trusted output -- notes are self-authored,
 * not arbitrary internet content, but sanitizing costs nothing and closes
 * off the obvious script/event-handler/javascript: URI vectors regardless.
 * Plain text files are returned as raw text (safe via textContent on the
 * client, no HTML involved at all). Images return metadata only -- the
 * client fetches bytes separately via /api/vault/raw. Anything else (PDF,
 * Word, binary, or a text/markdown file over MAX_PREVIEW_BYTES) comes back
 * as kind: 'other' with an explanatory note instead of content.
 */
export async function readVaultFile(vaultRoot: string, relPath: string): Promise<VaultFileView> {
  const fullPath = safeResolveVaultPath(vaultRoot, relPath)
  const stat = await fs.stat(fullPath)
  if (!stat.isFile()) throw new Error('Not a file.')

  const kind = classifyExtension(extname(fullPath))
  const base = {
    path: relPath.split(sep).join('/'),
    name: basename(fullPath),
    size: stat.size,
    mtime: stat.mtime.toISOString()
  }

  if (kind === 'image') return { ...base, kind }

  if ((kind === 'markdown' || kind === 'text') && stat.size > MAX_PREVIEW_BYTES) {
    return { ...base, kind: 'other', note: 'File is too large to preview inline.' }
  }

  if (kind === 'markdown') {
    const raw = await fs.readFile(fullPath, 'utf-8')
    const fileIndex = await buildVaultFileIndex(vaultRoot)
    const preprocessed = resolveObsidianSyntax(raw, fileIndex)
    const rawHtml = await marked.parse(preprocessed)
    const html = sanitizeHtml(rawHtml, {
      allowedTags: sanitizeHtml.defaults.allowedTags.concat(['img', 'h1', 'h2']),
      allowedAttributes: {
        ...sanitizeHtml.defaults.allowedAttributes,
        img: ['src', 'alt', 'title'],
        a: ['href', 'name', 'target', 'rel']
      },
      // Vault content is self-authored, but a crafted/imported note could
      // still smuggle a javascript: or data: URI into a link/image -- only
      // ordinary web links are allowed through.
      allowedSchemes: ['http', 'https', 'mailto']
    })
    // `raw` is the true original file content (pre-wiki-link-preprocessing)
    // -- editing must round-trip real Obsidian syntax, not the ![[...]] ->
    // markdown-image rewrite that only exists to make marked render it.
    return { ...base, kind, html, raw }
  }

  if (kind === 'text') {
    const text = await fs.readFile(fullPath, 'utf-8')
    return { ...base, kind, text }
  }

  return { ...base, kind: 'other' }
}

/** Content-Type for a vault-relative image path, or null if it's not a recognized image extension (used to keep /api/vault/raw scoped to images only). */
export function vaultImageContentType(relPath: string): string | null {
  return IMAGE_MIME[extname(relPath).toLowerCase()] ?? null
}

/**
 * Lightweight stat-only lookup (no content read) -- backs the editor's
 * optimistic-concurrency check in web-server.ts's PUT /api/vault/file: read
 * this once before writing to detect whether the file changed since it was
 * opened for editing, and once after writing to hand back a fresh marker.
 */
export async function statVaultFile(vaultRoot: string, relPath: string): Promise<{ size: number; mtime: string }> {
  const fullPath = safeResolveVaultPath(vaultRoot, relPath)
  const stat = await fs.stat(fullPath)
  if (!stat.isFile()) throw new Error('Not a file.')
  return { size: stat.size, mtime: stat.mtime.toISOString() }
}

/** Raw bytes of a vault-relative file -- only ever called after vaultImageContentType confirms it's an image (see web-server.ts's /api/vault/raw route). */
export async function readVaultFileBytes(vaultRoot: string, relPath: string): Promise<Buffer> {
  const fullPath = safeResolveVaultPath(vaultRoot, relPath)
  const stat = await fs.stat(fullPath)
  if (!stat.isFile()) throw new Error('Not a file.')
  return fs.readFile(fullPath)
}
