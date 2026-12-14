import { parseOffice, type SupportedFileType } from 'officeparser'

// Formats we keep verbatim (already plain text) rather than routing through the
// parser, which would reflow them.
const PLAIN_TEXT = new Set(['txt', 'text', 'log', 'json', 'md', 'markdown', 'csv'])

// Binary/structured formats -> officeparser, keyed by file extension. Values
// are officeparser's SupportedFileType hint (required when parsing a Buffer).
const OFFICE: Record<string, SupportedFileType> = {
  pdf: 'pdf',
  docx: 'docx',
  pptx: 'pptx',
  xlsx: 'xlsx',
  odt: 'odt',
  odp: 'odp',
  ods: 'ods',
  rtf: 'rtf',
  html: 'html',
  htm: 'html',
  epub: 'epub'
}

export const SUPPORTED_EXTENSIONS = [...PLAIN_TEXT, ...Object.keys(OFFICE)].sort()

export function extensionOf(filename: string): string {
  const match = /\.([a-z0-9]+)$/i.exec(filename.trim())
  return match ? match[1].toLowerCase() : ''
}

/**
 * Extracts plain text from an uploaded document buffer. PDFs and Office/OpenDocument
 * files go through officeparser (pure JS, no external binaries; OCR left off);
 * already-textual formats are decoded as UTF-8 verbatim. Legacy binary formats
 * (.doc/.ppt/.xls) are intentionally unsupported -- they'd need LibreOffice.
 */
export async function extractText(buffer: Buffer, filename: string): Promise<string> {
  const ext = extensionOf(filename)

  if (ext === '' || PLAIN_TEXT.has(ext)) {
    return buffer.toString('utf-8').trim()
  }

  const fileType = OFFICE[ext]
  if (!fileType) {
    throw new Error(
      `Unsupported file type ".${ext}". Supported: ${SUPPORTED_EXTENSIONS.join(', ')}.`
    )
  }

  const ast = await parseOffice(buffer, { fileType })
  const rendered = await ast.to('text')
  return (rendered.value ?? '').trim()
}
