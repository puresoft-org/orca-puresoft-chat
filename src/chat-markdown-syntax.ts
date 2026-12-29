export const ESCAPABLE = new Set('\\`*_{}[]()#+-.!|~')

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/

export function isFenceOpen(line: string): { char: string; len: number; info: string } | null {
  const match = FENCE_OPEN.exec(line)
  if (!match) return null
  const marker = match[1]
  const info = match[2].trim()
  if (marker[0] === '`' && info.includes('`')) return null
  return { char: marker[0], len: marker.length, info }
}

export function isFenceClose(line: string, char: string, len: number): boolean {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
  return !!match && match[1][0] === char && match[1].length >= len
}

export function findCodeSpanEnd(text: string, start: number, ticks: number, limit = text.length): number {
  let i = start
  while (i < limit) {
    if (text[i] === '`') {
      let run = 0
      while (i + run < limit && text[i + run] === '`') run++
      if (run === ticks) return i
      i += run
      continue
    }
    i++
  }
  return -1
}

export function parseLinkAt(text: string, start: number): { label: string; url: string; end: number } | null {
  const limit = Math.min(text.length, start + 258)
  let i = start + 1
  let bracketDepth = 1
  while (i < limit && bracketDepth > 0) {
    const ch = text[i]
    if (ch === '\n') return null
    if (ch === '\\' && i + 1 < limit) { i += 2; continue }
    if (ch === '`') {
      let run = 0
      while (i + run < limit && text[i + run] === '`') run++
      const close = findCodeSpanEnd(text, i + run, run, limit)
      if (close !== -1) { i = close + run; continue }
      i += run
      continue
    }
    if (ch === '[') bracketDepth++
    else if (ch === ']') bracketDepth--
    if (bracketDepth > 0) i++
  }
  if (bracketDepth !== 0 || text[i] !== ']' || text[i + 1] !== '(') return null
  const label = text.slice(start + 1, i)
  if (!label || label.length > 256 || label.includes('\n')) return null

  let j = i + 2
  let parenDepth = 1
  while (j < text.length && parenDepth > 0) {
    const ch = text[j]
    if (/\s/.test(ch)) return null
    if (ch === '(') parenDepth++
    else if (ch === ')') parenDepth--
    if (parenDepth > 0) j++
  }
  if (parenDepth !== 0 || text[j] !== ')') return null
  const rawUrl = text.slice(i + 2, j)
  if (!rawUrl) return null
  return { label, url: rawUrl, end: j + 1 }
}
