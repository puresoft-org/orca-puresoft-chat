import type { ConversationMember, ConversationSummary, Message } from './sdk/types.ts'
import { bindImages, discardAttachments, showAttachments } from './chat-media.ts'
import { isVideo, isVideoFile, prepareAttachments, videoAttachment } from './chat-attachments.ts'
import { attachmentLimit } from './chat-protocol.ts'
import type { createOutbox, Draft } from './chat-outbox.ts'
import { createStickerPanel } from './chat-stickers.ts'
import { action, element, get, toast } from './chat-view.ts'

const { plugin } = window.orca
const input = get<HTMLTextAreaElement>('#input')
const send = get<HTMLButtonElement>('#send')
const mentions = get('#mentions')
const quote = get('#quote')

const emptyDraft = (): Draft => ({ text: '', attachments: [] })

export function disposeDraft(draft: Draft) {
  draft.disposed = true
  discardAttachments(draft.attachments)
  if (draft.reading) discardAttachments(draft.reading)
}

export function createComposer(enqueue: ReturnType<typeof createOutbox>['enqueue']) {
  let room: ConversationSummary | undefined
  let me = ''
  const drafts = new Map<string, Draft>()
  let draft = emptyDraft()
  let selected = 0
  let matches: ConversationMember[] = []
  let start = 0
  let typingTimer = 0
  let lastTyped = 0
  let composing = false
  const resetImages = bindImages(() => !!room, addAttachments)
  const stickers = createStickerPanel(() => room?.id, insert, sendSticker)

  function displayAttachments() {
    get('#uploadStatus').textContent = draft.preparing ? '读取中…' : ''
    showAttachments(draft.attachments, index => {
      discardAttachments(draft.attachments.splice(index, 1))
      displayAttachments()
      input.focus()
    })
    resize()
  }

  function addAttachments(files: File[], fallback: boolean) {
    if (!room || (!files.length && !fallback)) return
    const target = draft
    const id = room.id
    hide()
    input.focus()
    if (target.attachments.some(isVideo) || files.some(isVideoFile)) {
      if (target.attachments.length || target.preparing || files.length !== 1) {
        toast('视频请单独发送，每条限一个，可添加配文')
        return
      }
      try { target.attachments.push(videoAttachment(files[0])) }
      catch (error) { toast(error instanceof Error ? error.message : '无法读取视频') }
      displayAttachments()
      return
    }

    // Enter can transfer this draft to the outbox even before decoding finishes.
    // Any late result belongs solely to that draft, including across room changes.
    const remaining = attachmentLimit - target.attachments.length - (target.reading?.length ?? 0)
    const previews = files.slice(0, Math.max(0, remaining)).map(file => ({
      file, preview: URL.createObjectURL(file),
    }))
    target.reading ??= []
    target.reading.push(...previews)
    const warn = (message: string) => { if (draft === target) toast(message) }
    const read = async (allowFallback: boolean) => {
      if (target.disposed) return
      const items = await prepareAttachments(files, allowFallback, attachmentLimit - target.attachments.length,
        limit => target.disposed ? Promise.resolve([])
          : plugin.request('chat.readClipboardImages', { limit }, { timeoutMs: 20000 }), warn)
      if (target.disposed) discardAttachments(items)
      else {
        target.attachments.push(...items)
        if (items.length) target.retryRead = undefined
      }
    }
    const job = (target.preparing ?? Promise.resolve()).then(() => read(fallback)).catch(() => {
      warn('读取图片失败，请重试或选择图片文件')
    }).finally(() => {
      if (target.disposed) return
      discardAttachments(previews)
      target.reading?.splice(0, previews.length)
      if (target.preparing === job) {
        target.preparing = undefined
        // Never submit a bare caption on retry, or read a different clipboard.
        if (!target.attachments.length && drafts.get(id) !== target) target.retryRead = () => read(false)
      }
      if (draft === target) displayAttachments()
    })
    target.preparing = job
    displayAttachments()
  }

  function typing(on: boolean) {
    if (!room) return
    clearTimeout(typingTimer)
    if (on) typingTimer = window.setTimeout(() => typing(false), 3400)
    if (on ? Date.now() - lastTyped < 2100 : !lastTyped) return
    lastTyped = on ? Date.now() : 0
    void plugin.request('chat.sendTyping', { convId: room.id, isTyping: on }).catch(() => {})
  }

  function hide() {
    matches = []
    mentions.hidden = true
    mentions.replaceChildren()
  }

  function resize() {
    input.style.height = 'auto'
    input.style.height = Math.min(160, input.scrollHeight) + 'px'
    send.disabled = !input.value.trim() && !draft.attachments.length && !draft.preparing
  }
  // Toggling the list can rewrap a draft without an input event.
  new ResizeObserver(resize).observe(get('#room'))

  function edit() {
    draft.text = input.value
    typing(!!input.value)
    resize()
  }

  function insert(text: string, from = input.selectionStart) {
    if (input.value.length - (input.selectionEnd - from) + text.length > input.maxLength) {
      toast('消息过长')
      return
    }
    input.setRangeText(text, from, input.selectionEnd, 'end')
    input.focus()
    edit()
    hide()
  }

  function choose(member: ConversationMember) {
    insert('@' + member.username + ' ', start)
  }

  function suggest() {
    hide()
    if (room?.type !== 'group' || input.selectionStart !== input.selectionEnd) return
    const found = /@([^@\s]{0,64})$/.exec(input.value.slice(0, input.selectionStart))
    if (!found) return
    start = found.index
    const term = found[1].toLowerCase()
    matches = room.members.filter(member => member.user_id !== me &&
      (member.username.toLowerCase().includes(term) || member.display_name.toLowerCase().includes(term)))
      .sort((a, b) => Number(b.type === 'bot') - Number(a.type === 'bot'))
    if (!matches.length) return
    selected = 0
    for (const member of matches) {
      const row = action('', () => choose(member), 'candidate')
      row.append(element('span', 'grow', member.display_name), element('small', '', '@' + member.username))
      if (member.type === 'bot') row.append(element('b', 'tag', 'Bot'))
      row.onmousedown = event => event.preventDefault()
      row.setAttribute('role', 'option')
      mentions.append(row)
    }
    mentions.hidden = false
    highlight()
  }

  function highlight() {
    Array.from(mentions.children).forEach((item, i) => item.setAttribute('aria-selected', String(i === selected)))
    mentions.children[selected]?.scrollIntoView({ block: 'nearest' })
  }

  function reply(message?: Message) {
    draft.reply = message
    quote.hidden = !message
    get('#quote span').textContent = message
      ? message.sender.display_name + ' · ' + (message.type === 'sticker' ? '[表情]' : message.content || '附件') : ''
    if (message) input.focus()
  }

  function sendSticker(mediaId: string, preview: string) {
    if (!room) return
    // A sticker consumes the reply, but unrelated unsent text/files stay editable.
    const pending = { ...emptyDraft(), reply: draft.reply }
    reply()
    input.focus()
    enqueue(room.id, me, pending, { mediaId, preview })
  }

  function submit() {
    if (!room || composing || (!input.value.trim() && !draft.attachments.length && !draft.preparing)) return
    if ((draft.attachments.length || draft.preparing) && Array.from(input.value).length > 4000) {
      toast('附件配文不能超过 4000 个字')
      return
    }
    const pending = draft
    pending.text = input.value
    typing(false)
    hide()
    draft = emptyDraft()
    drafts.set(room.id, draft)
    input.value = ''
    reply()
    displayAttachments()
    input.focus()
    enqueue(room.id, me, pending)
  }

  get('#quote button').onclick = () => reply()
  get('#workspace').onclick = async () => {
    const target = draft
    try {
      const text = await plugin.request('chat.getWorkspaceContext')
      if (draft !== target || composing) return
      if (text) insert(text + ' ')
      else toast('当前没有活跃工作区')
    } catch { toast('读取工作区失败') }
  }
  get('#mention').onclick = () => { insert('@'); suggest() }
  input.oninput = event => { edit(); if (!composing && !(event as InputEvent).isComposing) suggest() }
  input.addEventListener('compositionstart', () => { composing = true; hide() })
  input.addEventListener('compositionend', () => { composing = false; suggest() })
  input.onclick = suggest
  input.onblur = hide
  input.onkeydown = e => {
    if (composing || e.isComposing || e.keyCode === 229) return
    if (matches.length) {
      if (e.key === 'Escape') { e.preventDefault(); hide(); return }
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        e.preventDefault()
        selected = (selected + matches.length + (e.key === 'ArrowUp' ? -1 : 1)) % matches.length
        highlight()
        return
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
        e.preventDefault()
        choose(matches[selected])
        return
      }
      if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) hide()
    }
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit() }
  }
  send.onmousedown = event => event.preventDefault()
  send.onclick = submit

  function open(next?: ConversationSummary, self = '') {
    stickers.close()
    typing(false)
    hide()
    composing = false
    room = next
    me = self
    draft = (next && drafts.get(next.id)) || emptyDraft()
    if (next) drafts.set(next.id, draft)
    input.value = draft.text
    reply(draft.reply)
    get('#mention').hidden = next?.type !== 'group'
    displayAttachments()
    if (next) input.focus()
  }

  return {
    open, saveSticker: stickers.saveSticker, reply,
    refresh(next: ConversationSummary) { if (room?.id === next.id) room = next },
    recall(id: string) {
      for (const saved of drafts.values()) if (saved.reply?.id === id) saved.reply = undefined
      if (!draft.reply) reply()
    },
    clear() {
      stickers.clear()
      for (const saved of drafts.values()) disposeDraft(saved)
      open()
      drafts.clear()
      resetImages()
    },
  }
}
