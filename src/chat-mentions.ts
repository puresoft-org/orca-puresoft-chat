import { ESCAPABLE, findCodeSpanEnd, isFenceClose, isFenceOpen, parseLinkAt } from './chat-markdown-syntax.ts'
import type { ConversationSummary, Message, MessageMention, ReplyPreview } from './sdk/types.ts'

const identifier = /[a-zA-Z0-9_]/
export function needsMentionSpace(text: string, start: number) {
  return start > 0 && /[a-zA-Z0-9_@]/.test(text[start - 1])
}

// Keep offsets in the original text. The renderer, previews, unread fallback and
// outbox all use the same exclusions as the server's ExtractMentionUsernames.
export function scanMentions(text: string) {
  const tokens = new Map<number, string>()
  if (!text.includes('@')) return tokens
  let start = 0
  let offset = 0
  let fence: ReturnType<typeof isFenceOpen> = null
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '')
    if (fence) {
      if (isFenceClose(line, fence.char, fence.len)) fence = null
    } else {
      fence = isFenceOpen(line)
      if (!fence && /[^ \t]/.test(line)) {
        offset += raw.length + 1
        continue
      }
      scanParagraph(text.slice(start, offset), start, tokens)
    }
    offset += raw.length + 1
    start = offset
  }
  if (start < text.length) scanParagraph(text.slice(start), start, tokens)
  return tokens
}

function scanParagraph(text: string, offset: number, tokens: Map<number, string>) {
  if (!text.includes('@')) return
  const unclosed = new Set<number>()
  for (let i = 0; i < text.length;) {
    const ch = text[i]
    if (ch === '\\' && ESCAPABLE.has(text[i + 1])) { i += 2; continue }
    if (ch === '`') {
      let ticks = 1
      while (text[i + ticks] === '`') ticks++
      const end = unclosed.has(ticks) ? -1 : findCodeSpanEnd(text, i + ticks, ticks)
      if (end < 0) unclosed.add(ticks)
      i = (end < 0 ? i : end) + ticks
      continue
    }
    if (ch === '[') {
      const link = parseLinkAt(text, i)
      if (link && /^https?:\/\//.test(link.url) && new TextEncoder().encode(link.label).length <= 256) {
        i = link.end
        continue
      }
    }
    if (ch === 'h' && (!i || /[ \t\r\n(<]/.test(text[i - 1])) &&
        (text.startsWith('https://', i) || text.startsWith('http://', i))) {
      while (i < text.length && !/[ \t\r\n<>"')]/.test(text[i])) i++
      continue
    }
    if (ch === '@' && !needsMentionSpace(text, i)) {
      let end = i + 1
      while (end < text.length && identifier.test(text[end])) end++
      if (end - i >= 4 && end - i <= 33) tokens.set(offset + i, text.slice(i + 1, end).toLowerCase())
      i = end
      continue
    }
    i++
  }
}

export interface MentionContext {
  members?: MessageMention[]
  me?: { id: string; display_name?: string }
  friends?: { user_id: string; remark?: string }[]
}
export type MentionResolver = (username: string) => { username: string; label: string; self: boolean } | undefined

export function resolveMentionName(person: MessageMention, { members, me, friends }: MentionContext) {
  const id = person.user_id
  const preferred = me?.id === id ? me.display_name : friends?.find(f => f.user_id === id)?.remark
  return preferred?.trim() || members?.find(m => m.user_id === id)?.display_name?.trim() ||
    person.display_name?.trim() || person.username
}

export function mentionResolver(context: MentionContext, snapshots?: MessageMention[]): MentionResolver {
  return username => {
    const lower = username.toLowerCase()
    const person = snapshots?.find(m => m.username.toLowerCase() === lower) ??
      context.members?.find(m => m.username.toLowerCase() === lower)
    if (!person) return
    return { username: person.username, label: resolveMentionName(person, context), self: context.me?.id === person.user_id }
  }
}

export function formatMentionsPlainText(text: string, resolve: MentionResolver) {
  let result = ''
  let pos = 0
  for (const [start, username] of scanMentions(text)) {
    const match = resolve(username)
    if (!match) continue
    result += text.slice(pos, start) + '@' + match.label
    pos = start + 1 + username.length
  }
  return result + text.slice(pos)
}

export function quoteText(ref: Message | ReplyPreview, context: MentionContext) {
  if (ref.status === 'recalled') return '消息已撤回'
  if (ref.type === 'sticker') return '[表情]'
  return formatMentionsPlainText(ref.content, mentionResolver(context, ref.mentions)) || '附件'
}

export function hasUnreadMention(room: ConversationSummary, me: { id: string; username: string }) {
  const last = room.last_message
  if (room.type !== 'group' || room.unread_count <= 0 || !last || last.sender_id === me.id || last.status === 'recalled') return false
  if (last.mentions) return last.mentions.some(m => m.user_id === me.id)
  return [...scanMentions(last.content).values()].includes(me.username.toLowerCase())
}

// Native textarea selections and JS slices both use UTF-16 code units.
// The space inserted after a mention is independently editable.
export interface ComposerMention {
  start: number
  end: number
  userId: string
  username: string
  label: string
  type?: MessageMention['type']
}
type ComposerText = { text: string; mentions: ComposerMention[] }

export function replaceComposerRange(draft: ComposerText, start: number, end: number, replacement: string) {
  if (!replacement && end > start) {
    for (const m of draft.mentions) {
      if (end <= m.start || start >= m.end) continue
      start = Math.min(start, m.start)
      end = Math.max(end, m.end)
    }
  }
  const caret = start + replacement.length
  const delta = caret - end
  const mentions: ComposerMention[] = []
  for (const m of draft.mentions) {
    if (start >= m.end) mentions.push(m)
    else if (end <= m.start) mentions.push({ ...m, start: m.start + delta, end: m.end + delta })
    // Typing inside a label detaches its identity without changing the typed text.
  }
  return { text: draft.text.slice(0, start) + replacement + draft.text.slice(end), mentions, caret }
}

export function reconcileComposerInput(draft: ComposerText, next: string, caret: number) {
  const prev = draft.text
  if (!draft.mentions.length || next === prev) return { text: next, mentions: draft.mentions, caret }
  // Prefer the actual caret for ambiguous edits such as deleting the first
  // of two identical labels. Fall back to the minimal changed range for IME.
  const previousCaret = caret + prev.length - next.length
  let start = Math.min(caret, previousCaret)
  if (start >= 0 && prev.slice(0, start) === next.slice(0, start) && prev.slice(previousCaret) === next.slice(caret)) {
    return replaceComposerRange(draft, start, previousCaret, next.slice(start, caret))
  }
  start = 0
  let oldEnd = prev.length
  let newEnd = next.length
  while (start < oldEnd && start < newEnd && prev[start] === next[start]) start++
  while (oldEnd > start && newEnd > start && prev[oldEnd - 1] === next[newEnd - 1]) { oldEnd--; newEnd-- }
  return replaceComposerRange(draft, start, oldEnd, next.slice(start, newEnd))
}

export function insertMention(draft: ComposerText, start: number, end: number, member: MessageMention, label: string) {
  const prefix = needsMentionSpace(draft.text, start) ? ' ' : ''
  label = label.replace(/\r\n?/g, '\n')
  const next = replaceComposerRange(draft, start, end, prefix + '@' + label + ' ')
  next.mentions.push({
    start: start + prefix.length, end: next.caret - 1,
    userId: member.user_id, username: member.username, type: member.type, label,
  })
  next.mentions.sort((a, b) => a.start - b.start)
  return next
}

export function serializeComposerContent(text: string, mentions: ComposerMention[]) {
  let result = ''
  let pos = 0
  for (const m of mentions) {
    if (m.start < pos || m.end > text.length || text.slice(m.start, m.end) !== '@' + m.label) continue
    result += text.slice(pos, m.start)
    // Two adjacent spans must also be separated after the first becomes ASCII.
    if ((pos > 0 && pos === m.start) || needsMentionSpace(text, m.start)) result += ' '
    result += '@' + m.username
    if (m.end < text.length && identifier.test(text[m.end])) result += ' '
    pos = m.end
  }
  return result + text.slice(pos)
}

export function prepareComposerMessage(draft: ComposerText, members: MessageMention[] = []) {
  const content = serializeComposerContent(draft.text, draft.mentions)
  const mentions: MessageMention[] = []
  for (const handle of new Set(scanMentions(content).values())) {
    const member = members.find(m => m.username.toLowerCase() === handle)
    if (member) {
      const { user_id, username, display_name, type } = member
      mentions.push({ user_id, username, display_name, type })
    } else {
      const span = draft.mentions.find(m => m.username.toLowerCase() === handle)
      if (span) mentions.push({ user_id: span.userId, username: span.username, display_name: span.label, type: span.type ?? 'human' })
    }
  }
  return { content, mentions }
}
