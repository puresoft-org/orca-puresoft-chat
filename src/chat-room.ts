import type { ConversationSummary, Message, MessagePage, ReplyPreview, UserEvents } from './sdk/types.ts'
import { action, confirmAction, copyText, element, get, icon, markdown, mentionButton } from './chat-view.ts'
import { attachment, forgetImages, localPreview } from './chat-media.ts'
import { attachmentName, bindMediaMode, cardItems, mediaState } from './chat-media-mode.ts'
import { bindDisclosure, groupTurns, isNotice, receipt } from './chat-turns.ts'
import { renderMessageText } from './chat-stream.ts'
import { shouldCollapseBotMessage } from './chat-collapse.ts'
import { createComposer, disposeDraft } from './chat-composer.ts'
import { createOutbox, type Outgoing } from './chat-outbox.ts'
import { isVideo } from './chat-attachments.ts'
import { formatMentionsPlainText, mentionResolver, quoteText, type MentionContext } from './chat-mentions.ts'
import { updateMessageProfile } from './chat-profiles.ts'

const { plugin } = window.orca
const history = get('#history')
const flow = get('#flow')
const older = get('#older')
const latest = get('#latest')

export function time(date: string, includeClock = false) {
  const stamp = new Date(date)
  const today = stamp.toDateString() === new Date().toDateString()
  const day = stamp.getMonth() + 1 + '/' + stamp.getDate()
  if (!today && !includeClock) return day
  const clock = stamp.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  return today ? clock : day + ' ' + clock
}

export function createRoom(receive: (message: Message) => void, changed: () => void,
  people: () => MentionContext | undefined = () => undefined) {
  const outbox = createOutbox(plugin, receive, localChanged, disposeDraft)
  const composer = createComposer(outbox.enqueue, context)
  const localRows = new Map<string, ReturnType<typeof localRow>>()
  const rows = new Map<number, { message: Message; node: HTMLElement; confirmed?: boolean; turn?: ReturnType<typeof createTurn> }>()
  const folded = new Set<string>()
  const expanded = new Set<string>()
  const typing = new Map<string, { name: string; bot: boolean; timer: number }>()
  let botCollapseEnabled = true
  let inline = false
  let room: ConversationSummary | undefined
  let me = ''
  let generation = 0
  let windowId = 0
  let loading = false
  let readPending = 0
  let cursor = 0
  let pinned = true
  const recalled = new Set<string>()

  function context(): MentionContext {
    const data = people()
    return { members: room?.members, friends: data?.friends, me: data?.me ?? { id: me } }
  }

  function quoteLabel(ref: Message | ReplyPreview) {
    if (recalled.has(ref.id) || rows.get(ref.seq)?.message.status === 'recalled' || ref.status === 'recalled') return '消息已撤回'
    const sender = 'sender_name' in ref ? ref.sender_name : ref.sender.display_name
    return sender + ' · ' + quoteText(ref, context())
  }

  function renderText(target: HTMLElement, message: Message) {
    renderMessageText(target, message, botCollapseEnabled, expanded, onBodyResize, mentionResolver(context(), message.mentions))
  }

  function header() {
    if (!room) return
    get('#roomTitle').textContent = room.title
    const peer = room.members.find(user => user.user_id !== me)
    const online = room.members.filter(user => user.online).length
    const info = room.type === 'group' ? (online ? online + ' 位成员在线' : room.members.length + ' 位成员')
      : (peer?.type === 'bot' ? 'Bot · ' : '') + (peer?.online ? '在线' : '离线')
    get('#roomInfo').textContent = info
    get('#add').hidden = room.type !== 'group'
    composer.refresh(room)
  }

  function renderTyping() {
    const humans: string[] = []
    const bots: string[] = []
    for (const { name, bot } of typing.values()) (bot ? bots : humans).push(name)
    const parts = []
    if (humans.length) parts.push(humans.join('、') + ' 正在输入…')
    if (bots.length) parts.push(bots.join('、') + ' 响应中')
    const text = parts.join(' · ')
    const status = get('#typing')
    if (status.textContent !== text) status.textContent = text
  }

  function read() {
    if (!room || !document.hasFocus() || !pinned || cursor <= Math.max(readPending, room.last_read_seq)) return
    const seq = readPending = cursor
    const current = generation
    void plugin.request('chat.markRead', { convId: room.id, seq }).then(result => {
      if (!room || current !== generation || result.last_read_seq < room.last_read_seq) return
      room.last_read_seq = result.last_read_seq
      if (room.last_seq <= result.last_read_seq) room.unread_count = 0
      changed()
    }).catch(() => { if (current === generation && readPending === seq) readPending = 0 })
  }

  function bottom() {
    history.scrollTop = history.scrollHeight
    latest.hidden = true
    pinned = true
    read()
  }

  window.addEventListener('focus', read)
  latest.onclick = bottom
  const resize = new ResizeObserver(() => { if (room && pinned) bottom() })
  resize.observe(flow)
  resize.observe(history)
  history.onscroll = () => {
    pinned = history.scrollHeight - history.scrollTop - history.clientHeight < 40
    if (pinned) { latest.hidden = true; read() }
    if (history.scrollTop < 24 && !older.hidden && history.scrollHeight > history.clientHeight) void load()
  }

  function receipts() {
    if (!room) return
    for (const row of rows.values()) {
      const turn = row.turn
      if (!turn?.indicator) continue
      const text = receipt(room, me, turn.lastSeq) + ' ·'
      if (turn.indicator.textContent !== text) turn.indicator.textContent = text
    }
  }

  function createTurn(message: Message) {
    const mine = message.sender_id === me
    const node = element('section', mine ? 'turn mine' : 'turn')
    node.dataset.seq = String(message.seq)
    const meta = element('button', 'meta')
    meta.type = 'button'
    const indicator = mine ? element('span', 'receipt') : undefined
    if (indicator) meta.append(indicator)
    else {
      meta.append(element('span', 'sender', message.sender.display_name || message.sender.username))
      if (message.sender.type === 'bot') meta.append(element('b', 'tag', 'BOT'))
    }
    const hint = element('span', 'foldHint')
    const timestamp = element('time', '', time(message.created_at, true))
    timestamp.dateTime = message.created_at
    meta.append(timestamp, icon('chevron'), hint)
    const items = element('div', 'turnItems')
    items.id = 'messages-' + message.seq
    meta.setAttribute('aria-controls', items.id)
    const member = !mine && room?.type === 'group'
      ? mentionButton(message.sender.display_name, message.sender.username, message.sender.type === 'bot',
        () => composer.mention(message.sender_id))
      : undefined
    if (member) {
      member.hidden = !room?.members.some(m => m.user_id === message.sender_id)
      const header = element('div', 'turnHeader')
      header.append(member, meta)
      node.append(header, items)
    } else node.append(meta, items)
    return { node, meta, member, indicator, hint, items, lastSeq: message.seq }
  }

  // Rows already in the right group never change relative order. Leave those
  // nodes mounted to preserve keyboard focus, loaded media and table scrolling.
  function reconcile(parent: HTMLElement, children: HTMLElement[]) {
    if (parent.childElementCount === children.length && children.every((c, i) => c === parent.children[i])) return
    const keep = new Set<Element>(children)
    for (const child of Array.from(parent.children)) if (!keep.has(child)) child.remove()
    children.forEach((child, i) => {
      if (child !== parent.children[i]) parent.insertBefore(child, parent.children.item(i))
    })
  }

  function localRow(entry: Outgoing) {
    const { draft, sticker } = entry
    const node = element('section', 'turn mine outgoing')
    node.dataset.clientId = entry.id
    const item = element('article')
    const content = element('div', 'messageContent')
    const status = element('div', 'delivery')
    status.setAttribute('role', 'status')
    const quote = draft.reply && element('div', 'blockquote')
    if (quote) content.append(quote)
    const gallery = element('div', 'gallery')
    if (sticker) gallery.append(localPreview(sticker))
    content.append(gallery)
    const body = entry.content && element('div', 'body')
    if (body) content.append(body)
    function refresh() {
      if (quote && draft.reply) quote.textContent = quoteLabel(draft.reply)
      if (body) body.replaceChildren(markdown(entry.content, mentionResolver(context(), entry.mentions)))
    }
    refresh()
    item.append(content)
    node.append(status, item)
    return { node, status, gallery, refresh, preparing: false }
  }

  function localChanged(entry: Outgoing, added = false) {
    if (entry.convId !== room?.id) return
    const current = localRows.get(entry.id)
    if (entry.controller.signal.aborted) {
      current?.node.remove()
      localRows.delete(entry.id)
      return
    }
    const row = current ?? localRow(entry)
    if (!current) {
      localRows.set(entry.id, row)
      flow.append(row.node)
    }
    const { gallery, status } = row
    const { attachments, reading, preparing } = entry.draft
    if (!entry.sticker && (!current || row.preparing !== !!preparing || gallery.childElementCount !== attachments.length)) {
      row.preparing = !!preparing
      const items = reading?.length ? [...attachments, ...reading] : attachments
      gallery.replaceChildren(...items.map(item => localPreview(item, isVideo(item))))
    }
    gallery.hidden = !gallery.childElementCount
    status.classList.toggle('failed', !!entry.error)
    if (entry.error) {
      const retry = action('重试', () => outbox.retry(entry), '')
      const remove = action('删除', () => outbox.remove(entry), '')
      retry.onmousedown = remove.onmousedown = event => event.preventDefault()
      const label = element('span', '', '发送失败')
      label.title = entry.error
      status.replaceChildren(label, retry, remove)
    } else status.textContent = entry.progress
    if (added) bottom()
  }

  function regroup() {
    const turns = groupTurns(rows.values()).map(group => {
      const head = group[0]
      if (isNotice(head.message)) return head.node
      const lastSeq = group.at(-1)!.message.seq
      if (!head.turn || head.turn.lastSeq !== lastSeq) {
        const turn = head.turn ??= createTurn(head.message)
        turn.lastSeq = lastSeq
        // A new confirmation must stay visible even beside a folded older turn.
        if (group.some(row => row.confirmed)) {
          for (const row of group) { folded.delete(row.message.id); row.confirmed = false }
        }
        bindDisclosure(turn.meta, turn.items, turn.hint, group.map(row => row.message.id), folded)
      }
      for (const row of group) if (row !== head) row.turn = undefined
      reconcile(head.turn.items, group.map(row => row.node))
      return head.turn.node
    })
    for (const row of localRows.values()) turns.push(row.node)
    reconcile(flow, turns)
    receipts()
  }

  function renderMedia(gallery: HTMLElement, message: Message, local?: Outgoing) {
    forgetImages(gallery)
    gallery.replaceChildren(...message.media.map((media, index) => {
      const save = () => composer.saveSticker(media)
      const preview = local?.sticker?.preview ?? local?.draft.attachments[index]?.preview
      const photo = attachment(media, inline, save, preview)
      if (message.media.length === 1 || media.kind === 'video') return photo
      const wrap = element('div', 'photoWrap')
      wrap.append(photo, action('存为表情包', save, 'savePhoto', 'saveSticker'))
      return wrap
    }))
  }

  function renderCards(content: HTMLElement, message: Message) {
    for (const old of Array.from(content.querySelectorAll<HTMLElement>('.extendCard'))) {
      forgetImages(old)
      old.remove()
    }
    for (const card of message.extend?.cards ?? []) {
      const section = element('section', 'extendCard')
      const platform = card.platform === 'douyin' ? '抖音' : '小红书'
      const state = card.status === 'pending' ? '解析中…' : card.status === 'failed' ? '解析失败' : card.author
      section.append(element('small', '', [platform, state].filter(Boolean).join(' · ')))
      if (card.title) section.append(element('strong', '', card.title))
      if (card.status === 'ready') {
        const gallery = element('div', 'gallery')
        for (const { source, media } of cardItems(card)) {
          const save = source && (() => composer.saveSticker(source))
          gallery.append(attachment(media, true, save))
        }
        if (gallery.childElementCount) section.append(gallery)
      }
      content.append(section)
    }
  }

  void bindMediaMode(get('#mediaMode'), window.orca.storage, next => {
    inline = next
    for (const { node, message } of rows.values()) {
      const gallery = node.querySelector<HTMLElement>('.messageContent > .gallery')
      if (gallery) renderMedia(gallery, message)
    }
  })

  function onBodyResize(entry: HTMLElement) {
    const offset = entry.getBoundingClientRect().top - history.getBoundingClientRect().top
    if (offset < 0) history.scrollTop += offset
    // Do not let the bottom-pinning ResizeObserver skip past the newly exposed text.
    pinned = history.scrollHeight - history.scrollTop - history.clientHeight < 40
  }

  function refreshMentions() {
    composer.refreshMentions()
    for (const { node, message, turn } of rows.values()) {
      if (turn?.member) turn.member.hidden = !room?.members.some(m => m.user_id === message.sender_id)
      const quote = message.reply_to && node.querySelector('.blockquote')
      if (quote && message.reply_to) quote.textContent = quoteLabel(message.reply_to)
      if (message.content.includes('@') || message.summary?.includes('@')) {
        const text = node.querySelector<HTMLElement>('.messageText')
        if (text) renderText(text, message)
      }
    }
    for (const row of localRows.values()) row.refresh()
  }

  function setBotCollapse(enabled: boolean) {
    botCollapseEnabled = enabled
    expanded.clear()
    for (const { message, node } of rows.values()) {
      if (!shouldCollapseBotMessage(message, true)) continue
      renderText(node.querySelector('.messageText')!, message)
    }
  }

  function render(message: Message, local?: Outgoing) {
    const mine = message.sender_id === me
    const name = message.sender.display_name || message.sender.username
    if (isNotice(message)) {
      return element('div', 'system', message.status === 'recalled'
        ? (mine ? '你' : name) + '撤回了一条消息' : message.content)
    }
    const sticker = message.type === 'sticker'
    const item = element('article', sticker ? 'stickerMessage' : '')
    const content = element('div', 'messageContent')
    if (message.reply_to) {
      content.append(element('div', 'blockquote', quoteLabel(message.reply_to)))
    }
    const tools = element('div', 'messageTools')
    if (message.media?.length) {
      const gallery = element('div', 'gallery')
      renderMedia(gallery, message, local)
      content.append(gallery)
      if (message.media.length === 1 && message.media[0].kind !== 'video') {
        tools.append(action('存为表情包', () => composer.saveSticker(message.media[0]), ''))
      }
    }
    if (!sticker && (message.content || message.type === 'text')) {
      const text = element('div', 'messageText')
      renderText(text, message)
      content.append(text)
    }
    renderCards(content, message)
    // A streaming row keeps its controls while the message object is replaced.
    const current = () => rows.get(message.seq)!.message
    tools.append(action('回复', () => composer.reply(current()), ''))
    tools.append(action('复制', () => {
      const msg = current()
      return copyText(formatMentionsPlainText(msg.content, mentionResolver(context(), msg.mentions)) ||
        msg.media.map(attachmentName).join('\n'))
    }, ''))
    const canRecall = mine || (room?.type === 'group' && room.members.some(u => u.user_id === me && u.role !== 'member'))
    if (canRecall) tools.append(action('撤回', () => confirmAction('撤回消息？', '所有成员都将无法再看到这条消息。', '撤回', async () => {
      receive(await plugin.request('chat.recallMessage', { convId: message.conversation_id, msgId: message.id }))
    }), ''))
    const slot = element('div', 'toolSlot')
    slot.append(tools)
    item.append(content, slot)
    return item
  }

  function upsert(message: Message, local = outbox.acknowledge(message)) {
    if (local) localRows.delete(local.id)
    // History and a live recall can arrive in either order.
    if (recalled.has(message.id)) message = { ...message, status: 'recalled', content: '', summary: undefined, mentions: undefined, media: [], extend: undefined }
    const old = rows.get(message.seq)
    if (old) {
      if (old.message.status === 'recalled' || Date.parse(old.message.updated_at) > Date.parse(message.updated_at)) return
      const changedMedia = mediaState(old.message) !== mediaState(message)
      const sameText = old.message.status === message.status && old.message.type === message.type &&
        old.message.content === message.content && old.message.summary === message.summary &&
        JSON.stringify(old.message.mentions) === JSON.stringify(message.mentions) &&
        JSON.stringify(old.message.reply_to) === JSON.stringify(message.reply_to) &&
        old.message.sender.display_name === message.sender.display_name
      if (sameText && !changedMedia) { old.message = message; return }
      if (sameText && !isNotice(message) && old.message.media.length === message.media.length &&
          message.media.every((item, i) => item.id === old.message.media[i].id)) {
        const content = old.node.querySelector<HTMLElement>('.messageContent')!
        const gallery = content.querySelector<HTMLElement>(':scope > .gallery')
        if (gallery) renderMedia(gallery, message)
        renderCards(content, message)
        old.message = message
        return
      }
      if (!changedMedia && old.message.status === 'streaming' && message.status !== 'recalled' && message.type === 'text') {
        renderText(old.node.querySelector('.messageText')!, message)
        const quote = old.node.querySelector('.blockquote')
        if (quote && message.reply_to) quote.textContent = quoteLabel(message.reply_to)
        old.message = message
        return
      }
      if (old.message.status === 'normal' && message.status === 'streaming') return
    }
    const node = render(message, local)
    node.dataset.seq = String(message.seq)
    if (old) forgetImages(old.node)
    rows.set(message.seq, { message, node, confirmed: !!local })
    if (message.status === 'recalled') {
      composer.recall(message.id)
      for (const row of localRows.values()) row.refresh()
      for (const row of rows.values()) {
        if (row.message.reply_to?.id !== message.id) continue
        const quote = row.node.querySelector('.blockquote')
        if (quote) quote.textContent = '消息已撤回'
      }
    }
    return true
  }

  function incoming(message: Message) {
    // Settle inactive rooms too. A slower POST may confirm a sequence below
    // the cursor after a later send already arrived via the socket.
    const local = outbox.acknowledge(message)
    if (message.conversation_id !== room?.id) return
    if (!local && message.seq < cursor && !rows.has(message.seq)) return
    const fresh = message.seq > cursor
    if (upsert(message, local) || local) regroup()
    cursor = Math.max(cursor, message.seq)
    if (pinned || (fresh && message.sender_id === me)) bottom()
    else if (fresh) latest.hidden = false
  }

  async function load() {
    if (loading || !room) return
    const current = generation
    const revision = windowId
    loading = true
    const beforeSeq = Number((flow.firstElementChild as HTMLElement)?.dataset.seq) || undefined
    older.textContent = '加载中…'
    older.hidden = false
    try {
      const page = await plugin.request('chat.listMessages', { convId: room.id, ...(beforeSeq && { beforeSeq }), limit: 50 })
      if (current !== generation || revision !== windowId) return
      const top = history.scrollHeight
      for (const message of page.messages) upsert(message)
      older.hidden = !page.has_more
      older.textContent = '查看更早消息'
      regroup()
      if (beforeSeq) history.scrollTop += history.scrollHeight - top
      else {
        cursor = Math.max(cursor, page.messages.at(-1)?.seq ?? 0)
        bottom()
      }
    } catch {
      if (current === generation && revision === windowId) older.textContent = '加载失败，点击重试'
    } finally { if (current === generation && revision === windowId) loading = false }
  }
  older.onclick = load

  async function catchUp(afterSeq = cursor) {
    const current = generation
    if (!room) return
    const previous = cursor
    const convId = room.id
    const page = await plugin.request('chat.syncRoom', { convId, cursor: afterSeq })
    if (current !== generation) return
    const first = page.messages[0]?.seq
    if (first && first > afterSeq + 1) {
      // Large gap or a page trimmed to the RPC budget. Start scrollback at
      // the new window, without leaving an invisible hole between pages.
      windowId++
      loading = false
      for (const [seq, row] of rows) {
        if (seq >= first) continue
        forgetImages(row.node)
        row.node.remove()
        rows.delete(seq)
      }
      older.hidden = !page.has_more
      older.textContent = '查看更早消息'
    }
    for (const message of page.messages) upsert(message)
    cursor = Math.max(cursor, page.messages.at(-1)?.seq ?? 0)
    regroup()
    if (pinned) bottom()
    else if (cursor > previous) latest.hidden = false
  }

  async function hydrate(convId: string, refresh: boolean, cached?: MessagePage) {
    const current = generation
    const page = cached ?? await plugin.request('chat.cachedMessages', { convId }).catch(() => null)
    if (current !== generation) return
    if (!page?.messages.length) {
      if (refresh) await load()
      return
    }
    for (const message of page.messages) upsert(message)
    cursor = Math.max(cursor, page.messages.at(-1)!.seq)
    older.textContent = '查看更早消息'
    older.hidden = false
    regroup()
    bottom()
    if (refresh) {
      try { await catchUp() } catch { /* Keep the cached window while offline. */ }
    }
  }

  function open(next?: ConversationSummary, self = '', refresh = true, cached?: MessagePage) {
    generation++
    for (const { timer } of typing.values()) clearTimeout(timer)
    typing.clear()
    renderTyping()
    loading = false
    pinned = true
    cursor = readPending = 0
    room = next
    me = self
    rows.clear()
    localRows.clear()
    recalled.clear()
    forgetImages(flow)
    flow.replaceChildren()
    get('main').classList.toggle('inside', !!room)
    get('#room').hidden = !room
    get('#emptyRoom').hidden = !!room
    latest.hidden = true
    older.hidden = true
    header()
    composer.open(room, self)
    if (room) for (const entry of outbox.forRoom(room.id)) localChanged(entry)
    changed()
    if (room) return hydrate(room.id, refresh, cached)
  }
  window.addEventListener('pagehide', event => {
    if (!event.persisted) { outbox.clear(); composer.clear() }
  })
  get('#back').onclick = () => {
    open()
    void plugin.request('chat.cachedMessages', { convId: '' }).catch(() => {})
  }

  return {
    get active() { return room },
    get cursor() { return cursor },
    open, header, incoming, catchUp, receipts, setBotCollapse, refreshMentions,
    userUpdated({ user }: UserEvents['user.updated']) {
      // Keep disclosure state, loaded media and scroll position intact.
      for (const { message, node, turn } of rows.values()) {
        if (!updateMessageProfile(message, user) || user.id === me) continue
        const name = message.sender.display_name || message.sender.username
        const sender = turn?.meta.querySelector('.sender')
        if (sender) sender.textContent = name
        if (turn?.member?.firstElementChild) turn.member.firstElementChild.textContent = Array.from(name)[0]?.toUpperCase() || '·'
        if (message.status === 'recalled') node.textContent = name + '撤回了一条消息'
      }
      refreshMentions()
    },
    refresh(next?: ConversationSummary) {
      if (!next) open()
      else {
        const replaced = room !== next
        room = next
        header()
        receipts()
        if (replaced) refreshMentions()
      }
    },
    recall(data: UserEvents['message.recall']) {
      composer.recall(data.message_id)
      if (data.conversation_id !== room?.id) return
      recalled.add(data.message_id)
      const old = rows.get(data.seq)?.message
      if (old && old.id === data.message_id) incoming({ ...old, status: 'recalled', content: '', summary: undefined, mentions: undefined, media: [], extend: undefined })
    },
    typing({ conversation_id, user_id, display_name, is_typing }: UserEvents['typing']) {
      if (room?.id !== conversation_id || user_id === me) return
      clearTimeout(typing.get(user_id)?.timer)
      if (is_typing) {
        const bot = room.members.some(member => member.user_id === user_id && member.type === 'bot')
        const timer = window.setTimeout(() => { typing.delete(user_id); renderTyping() }, 5000)
        typing.set(user_id, { name: display_name, bot, timer })
      } else typing.delete(user_id)
      renderTyping()
    },
    reset() { open(); outbox.clear(); folded.clear(); expanded.clear(); composer.clear() },
  }
}
