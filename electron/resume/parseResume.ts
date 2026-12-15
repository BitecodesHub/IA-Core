// Pure resume file text extraction (.txt, .md, .docx, .pdf) and deterministic
// compaction using only Node built-ins (no external packages, no OCR/vision).

import zlib from "node:zlib"

export const MAX_RESUME_FILE_BYTES = 5 * 1024 * 1024 // 5 MB
export const MAX_RESUME_TEXT_CHARS = 16_000
export const MAX_RESUME_PROFILE_CHARS = 2_800

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, h) => String.fromCodePoint(parseInt(h, 16)))
}

export function normalizeResumeText(raw: string): string {
  return String(raw ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\t ]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[^\S\n]{2,}/g, " ")
    .trim()
    .slice(0, MAX_RESUME_TEXT_CHARS)
}

/**
 * Deterministic fallback profile when an LLM summary has not run yet.
 * Preserves top sections/lines cleanly within the live-meeting token budget.
 */
export function compactResumeText(raw: string, maxChars = MAX_RESUME_PROFILE_CHARS): string {
  const normalized = normalizeResumeText(raw)
  if (normalized.length <= maxChars) return normalized
  const slice = normalized.slice(0, maxChars)
  const lastBreak = Math.max(slice.lastIndexOf("\n"), slice.lastIndexOf(". "))
  return `${(lastBreak > maxChars * 0.6 ? slice.slice(0, lastBreak) : slice).trim()}\n…`
}

/**
 * Extract a named entry from a ZIP buffer using the End-of-Central-Directory
 * and Central Directory headers (handles data-descriptor entries accurately).
 */
function readZipEntry(zip: Buffer, targetName: string): Buffer | null {
  // Locate End of Central Directory (PK\x05\x06)
  const minOffset = Math.max(0, zip.length - 65_557)
  let eocd = -1
  for (let i = zip.length - 22; i >= minOffset; i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) return null

  const totalEntries = zip.readUInt16LE(eocd + 10)
  let cdOffset = zip.readUInt32LE(eocd + 16)

  for (let i = 0; i < totalEntries && cdOffset + 46 <= zip.length; i++) {
    if (zip.readUInt32LE(cdOffset) !== 0x02014b50) break
    const method = zip.readUInt16LE(cdOffset + 10)
    const compSize = zip.readUInt32LE(cdOffset + 20)
    const nameLen = zip.readUInt16LE(cdOffset + 28)
    const extraLen = zip.readUInt16LE(cdOffset + 30)
    const commentLen = zip.readUInt16LE(cdOffset + 32)
    const localHeaderOffset = zip.readUInt32LE(cdOffset + 42)
    const name = zip.toString("utf-8", cdOffset + 46, cdOffset + 46 + nameLen)
    cdOffset += 46 + nameLen + extraLen + commentLen

    if (name !== targetName) continue
    if (localHeaderOffset + 30 > zip.length || zip.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      return null
    }
    const localNameLen = zip.readUInt16LE(localHeaderOffset + 26)
    const localExtraLen = zip.readUInt16LE(localHeaderOffset + 28)
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + compSize
    if (dataEnd > zip.length) return null
    const slice = zip.subarray(dataStart, dataEnd)
    if (method === 0) return slice
    if (method === 8) return zlib.inflateRawSync(slice)
    return null
  }
  return null
}

export function extractDocxText(buffer: Buffer): string {
  const xmlBuf = readZipEntry(buffer, "word/document.xml")
  if (!xmlBuf) {
    throw new Error("Could not read document contents from this .docx file.")
  }
  const xml = xmlBuf.toString("utf-8")
  const withBreaks = xml
    .replace(/<\/w:p>/gi, "\n")
    .replace(/<w:br\b[^>]*\/>/gi, "\n")
    .replace(/<w:tab\b[^>]*\/>/gi, "\t")
    .replace(/<\/w:tc>/gi, " ")
    .replace(/<[^>]+>/g, "")
  return normalizeResumeText(decodeXmlEntities(withBreaks))
}

function unescapePdfLiteral(raw: string): string {
  let out = ""
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (ch !== "\\") {
      out += ch
      continue
    }
    const next = raw[++i]
    if (next === undefined) break
    if (next === "n") out += "\n"
    else if (next === "r") out += "\r"
    else if (next === "t") out += "\t"
    else if (next === "b") out += "\b"
    else if (next === "f") out += "\f"
    else if (next === "(" || next === ")" || next === "\\") out += next
    else if (/[0-7]/.test(next)) {
      let oct = next
      for (let k = 0; k < 2 && i + 1 < raw.length && /[0-7]/.test(raw[i + 1]); k++) {
        oct += raw[++i]
      }
      out += String.fromCharCode(parseInt(oct, 8))
    } else if (next !== "\n" && next !== "\r") {
      out += next
    }
  }
  return out
}

function decodePdfHex(hex: string): string {
  const clean = hex.replace(/\s+/g, "")
  if (!clean) return ""
  const bytes: number[] = []
  for (let i = 0; i < clean.length; i += 2) {
    bytes.push(parseInt(clean.slice(i, i + 2).padEnd(2, "0"), 16))
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let text = ""
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      text += String.fromCharCode((bytes[i] << 8) | bytes[i + 1])
    }
    return text
  }
  return Buffer.from(bytes).toString("latin1")
}

function extractPdfContentTexts(streamText: string): string[] {
  const chunks: string[] = []
  const btRegex = /BT\b([\s\S]*?)ET\b/g
  let bt: RegExpExecArray | null
  while ((bt = btRegex.exec(streamText)) !== null) {
    const block = bt[1]
    // Match literal strings (...) or hex strings <...> followed by Tj / TJ / ' / "
    const opRegex = /(\((?:\\.|[^\\()])*\)|<[0-9a-fA-F\s]+>|\[(?:[^[\]]|\((?:\\.|[^\\()])*\))*\])\s*(?:Tj|TJ|'|"|Td|TD|T\*)/g
    let line = ""
    let m: RegExpExecArray | null
    while ((m = opRegex.exec(block)) !== null) {
      const token = m[1]
      if (token.startsWith("(")) {
        line += unescapePdfLiteral(token.slice(1, -1))
      } else if (token.startsWith("<")) {
        line += decodePdfHex(token.slice(1, -1))
      } else if (token.startsWith("[")) {
        const inner = token.slice(1, -1)
        const parts = inner.match(/\((?:\\.|[^\\()])*\)|<[0-9a-fA-F\s]+>|-?\d+(?:\.\d+)?/g) ?? []
        for (const p of parts) {
          if (p.startsWith("(")) line += unescapePdfLiteral(p.slice(1, -1))
          else if (p.startsWith("<")) line += decodePdfHex(p.slice(1, -1))
          else if (Number(p) < -140) line += " "
        }
      }
      if (/\b(?:Td|TD|T\*)$/.test(m[0])) line += "\n"
    }
    if (line.trim()) chunks.push(line.trim())
  }
  return chunks
}

export function extractPdfText(buffer: Buffer): string {
  const latin = buffer.toString("latin1")
  const collected: string[] = []
  let pos = 0

  while (pos < latin.length) {
    const streamIdx = latin.indexOf("stream", pos)
    if (streamIdx < 0) break
    // Look backwards slightly for dictionary header
    const dictStart = Math.max(0, streamIdx - 300)
    const dict = latin.slice(dictStart, streamIdx)
    let dataStart = streamIdx + 6
    if (latin[dataStart] === "\r" && latin[dataStart + 1] === "\n") dataStart += 2
    else if (latin[dataStart] === "\n" || latin[dataStart] === "\r") dataStart += 1

    const endIdx = latin.indexOf("endstream", dataStart)
    if (endIdx < 0) break
    pos = endIdx + 9

    let rawStream = buffer.subarray(dataStart, endIdx)
    while (rawStream.length > 0 && (rawStream[rawStream.length - 1] === 0x0a || rawStream[rawStream.length - 1] === 0x0d)) {
      rawStream = rawStream.subarray(0, rawStream.length - 1)
    }

    let decoded = ""
    if (/\/FlateDecode\b/.test(dict)) {
      try {
        decoded = zlib.inflateSync(rawStream).toString("latin1")
      } catch {
        continue
      }
    } else {
      decoded = rawStream.toString("latin1")
    }

    if (decoded.includes("BT")) {
      collected.push(...extractPdfContentTexts(decoded))
    }
  }

  const text = normalizeResumeText(collected.join("\n"))
  if (text.replace(/\s+/g, "").length < 30) {
    throw new Error(
      "Could not extract readable text from this PDF (it may be scanned or use custom font encoding). Try exporting as .docx/.txt or paste your resume text below."
    )
  }
  return text
}

export function parseResumeFileBuffer(fileName: string, buffer: Buffer): string {
  if (buffer.length === 0) throw new Error("The selected resume file is empty.")
  if (buffer.length > MAX_RESUME_FILE_BYTES) {
    throw new Error("Resume file is too large (max 5 MB).")
  }
  const lower = fileName.toLowerCase()
  if (lower.endsWith(".docx")) return extractDocxText(buffer)
  if (lower.endsWith(".pdf")) return extractPdfText(buffer)
  if (lower.endsWith(".txt") || lower.endsWith(".md") || lower.endsWith(".text")) {
    const text = normalizeResumeText(buffer.toString("utf-8"))
    if (!text) throw new Error("The selected resume file is empty.")
    return text
  }
  throw new Error("Unsupported resume format. Upload a .pdf, .docx, .txt, or .md file, or paste your resume text.")
}
