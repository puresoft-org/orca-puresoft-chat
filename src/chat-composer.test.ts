import assert from 'node:assert/strict'
import { after, beforeEach, mock } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { test } from 'orca/testing'
import { updateFriend, updateUser } from './chat-profiles.ts'
import type { ConversationMember, ConversationSummary, Friend, Message, UserMessage, UserProfileUpdate } from './sdk/types.ts'

// The HTML panel runs in a webview. Exercise its real handlers and row reconciliation
// with just the DOM operations they use, and control the order of bridge responses.
let focused: PanelElement | undefined
class PanelElement extends EventTarget {
  tag = ''
  selectionStart = 0
  selectionEnd = 0
  maxLength = 32768
  title = ''
  private content = ''
  get value() { return this.content }
  set value(value: string) { this.content = value; this.setSelectionRange(value.length, value.length) }
  setSelectionRange(start: number, end: number) { this.selectionStart = start; this.selectionEnd = end }
  scrollIntoView() {}
  className = ''
  readOnly = false
  disabled = false
  hidden = false
  files: File[] = []
  style = {}
  dataset: Record<string, string> = {}
  parent?: PanelElement
  children = Object.assign([] as PanelElement[], { item: (index: number) => this.children[index] })
  private label = ''
  get textContent(): string { return this.label + this.children.map(c => c.textContent).join('') }
  set textContent(value: string) { this.label = value; this.children.length = 0 }
  get childElementCount() { return this.children.length }
  classList = {
    add: (name: string) => { this.className += ' ' + name },
    toggle: (name: string, on: boolean) => {
      this.className = this.className.split(' ').filter(c => c !== name).join(' ')
      if (on) this.classList.add(name)
    },
  }
  setAttribute() {}
  focus() { focused = this }
  close() {}
  append(...nodes: PanelElement[]) { for (const node of nodes) this.insertBefore(node) }
  replaceChildren(...nodes: PanelElement[]) { this.textContent = ''; this.append(...nodes) }
  insertBefore(node: PanelElement, before?: PanelElement) {
    node.remove()
    this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, node)
    node.parent = this
  }
  remove() {
    const index = this.parent?.children.indexOf(this) ?? -1
    if (index >= 0) this.parent!.children.splice(index, 1)
    this.parent = undefined
  }
  querySelector(key: string) { return this.querySelectorAll(key)[0] }
  querySelectorAll(key: string): PanelElement[] {
    return this.children.flatMap(c => [
      ...(c.tag === key || c.className.split(' ').includes(key.slice(1)) ? [c] : []), ...c.querySelectorAll(key),
    ])
  }
  onclick?: () => void
  onchange?: () => void
  oninput?: (event: object) => void
  onkeydown?: (event: object) => void
}
const nodes = new Map<string, PanelElement>()
function get(key: string) {
  if (!nodes.has(key)) nodes.set(key, new PanelElement())
  return nodes.get(key)!
}
const element = (tag: string) => Object.assign(new PanelElement(), { tag })
const doc = Object.assign(new EventTarget(), {
  querySelector: get, querySelectorAll: () => [], hasFocus: () => false,
  createElement: element, createElementNS: () => element('svg'), createDocumentFragment: () => element('fragment'),
  createTextNode: (textContent: string) => Object.assign(element('text'), { textContent }),
})
type Post = { convId: string; payload: UserMessage; resolve: (m: Message) => void; reject: (e: Error) => void }
const posts: Post[] = []
let finishUpload: (id: string) => void
const plugin = {
  async request(name: string, input: Post) {
    if (name === 'chat.listStickers') return [{ id: 's', media_id: 'smile', label: '笑脸' }]
    if (name === 'chat.uploadAttachment') return new Promise<string>(resolve => { finishUpload = resolve })
    if (name === 'chat.sendMessage') return new Promise<Message>((resolve, reject) => posts.push({ ...input, resolve, reject }))
  },
}
class Observer {
  observe() {}
  unobserve() {}
}
const globals = {
  document: doc, window: Object.assign(new EventTarget(), { setTimeout, orca: { plugin, storage: { get: async () => null } } }),
  ResizeObserver: Observer, IntersectionObserver: Observer, createImageBitmap: async () => null,
}
Object.assign(globalThis, globals)
const { createRoom } = await import('./chat-room.ts')
const people = { friends: [] as Friend[] }
const room = createRoom(message => room.incoming(message), () => {}, () => people)
const input = get('#input')
const flow = get('#flow')
const open = (id: string, messages: Message[] = []) => room.open({
  id, type: 'dm', title: id, members: [], last_read_seq: 0,
} as unknown as ConversationSummary, 'me', false, { messages, has_more: false })
function type(value: string) { input.value = value; input.oninput!({}) }
function enter() { return press('Enter') }
function press(key: string) {
  let prevented = false
  input.onkeydown!({ key, preventDefault() { prevented = true } })
  return prevented
}
function reply(post: Post, seq: number) {
  return { id: 's' + seq, seq, conversation_id: post.convId, client_msg_id: post.payload.client_msg_id,
    reply_to: null, reply_to_id: null, sender_id: 'me', sender: { id: 'me', username: 'me', display_name: '我', avatar_url: null, type: 'human' },
    type: post.payload.type, status: 'normal', media: [],
    content: post.payload.content, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' } as Message
}
function pickVideo() {
  get('#picker').files = [new File(['0000ftypisom'], 'clip.mp4', { type: 'video/mp4' })]
  get('#picker').onchange!()
}
beforeEach(async () => {
  room.reset()
  people.friends.length = 0
  posts.length = 0
  await open('a')
})
after(() => {
  room.reset()
  for (const key of Object.keys(globals)) Reflect.deleteProperty(globalThis, key)
})

test('video upload leaves typing, IME, focus, and a second send intact, even when the upload finishes mid-composition', async () => {
  pickVideo()
  type('附文')
  get('#send').onclick!()
  assert.equal(input.value, '')
  assert.equal(focused, input)
  assert.equal(get('#attachments').hidden, true)
  assert.equal(flow.querySelectorAll('video').length, 1)
  assert.match(flow.textContent, /上传中附文/)
  assert.equal(room.cursor, 0)
  await setImmediate()
  for (const id of ['#input', '#picture', '#express', '#workspace', '#mention']) assert.equal(get(id).disabled, false)
  assert.equal(input.readOnly, false)
  type('下一条')
  assert.equal(enter(), true)
  assert.equal(posts[0].payload.content, '下一条')
  input.dispatchEvent(new Event('compositionstart'))
  type('拼音中')
  assert.equal(enter(), false)
  finishUpload('movie')
  await setImmediate()
  assert.equal(posts.length, 2)
  assert.equal(posts[1].payload.type, 'video')
  assert.deepEqual(posts[1].payload.media_ids, ['movie'])
  assert.equal(posts[1].payload.content, '附文')
  assert.equal(focused, input)
  assert.equal(input.value, '拼音中')
  input.dispatchEvent(new Event('compositionend'))
  type('拼音完成')
  enter()
  assert.equal(posts[2].payload.content, '拼音完成')
})

test('WS before HTTP, later duplicate WS and a lower sequence HTTP reply each leave a single confirmed row', async () => {
  type('第一条')
  enter()
  type('第二条')
  enter()
  assert.equal(flow.querySelectorAll('.outgoing').length, 2)
  const first = reply(posts[0], 1)
  const second = reply(posts[1], 2)
  room.incoming(second)
  assert.equal(flow.querySelectorAll('article').length, 2)
  posts[1].reject(Error('timeout'))
  posts[0].resolve(first)
  await setImmediate()
  room.incoming(first)
  room.incoming(second)
  assert.equal(flow.querySelectorAll('.outgoing').length, 0)
  assert.deepEqual(flow.querySelectorAll('article').map(n => n.dataset.seq), ['1', '2'])
  assert.equal(room.cursor, 2)
})

test('failed reply, retry and cache confirmation preserve new typing and stay in the original conversation', async () => {
  const original = reply({ convId: 'a', payload: { type: 'text', content: '引用' } } as Post, 1)
  room.incoming(original)
  flow.querySelectorAll('button').find(b => b.textContent === '回复')!.onclick!()
  type('原消息')
  enter()
  assert.equal(get('#quote').hidden, true)
  assert.match(flow.querySelectorAll('.outgoing')[0].textContent, /我 · 引用原消息/)
  type('新输入')
  posts[0].reject(Error('timeout'))
  await setImmediate()
  assert.equal(input.value, '新输入')
  assert.equal(focused, input)
  assert.equal(flow.querySelectorAll('.failed').length, 1)
  await open('b')
  assert.equal(flow.childElementCount, 0)
  type('另一个群')
  await open('a')
  assert.equal(input.value, '新输入')
  assert.equal(flow.querySelectorAll('.failed').length, 1)
  flow.querySelectorAll('button').find(b => b.textContent === '重试')!.onclick!()
  assert.equal(flow.querySelectorAll('.failed').length, 0)
  assert.equal(posts[1].payload.reply_to_id, 's1')
  assert.deepEqual(posts[1].payload, posts[0].payload)
  assert.equal(input.value, '新输入')
  await open('b')
  assert.equal(input.value, '另一个群')
  assert.equal(flow.childElementCount, 0)
  await open('a', [reply(posts[1], 2)])
  posts[1].reject(Error('timeout'))
  await setImmediate()
  assert.equal(flow.querySelectorAll('article').length, 1)
  assert.equal(flow.querySelectorAll('.outgoing').length, 0)
  assert.equal(input.value, '新输入')
})

test('video object URLs survive room switches and failures, then release on delete, confirmation, removal and logout', async () => {
  const revoke = mock.method(URL, 'revokeObjectURL')
  try {
    pickVideo()
    enter()
    await setImmediate()
    await open('b')
    assert.equal(flow.childElementCount, 0)
    await open('a')
    assert.equal(flow.querySelectorAll('video').length, 1)
    finishUpload('movie')
    await setImmediate()
    posts[0].reject(Error('timeout'))
    await setImmediate()
    assert.equal(revoke.mock.callCount(), 0)
    flow.querySelectorAll('button').find(b => b.textContent === '删除')!.onclick!()
    assert.equal(flow.childElementCount, 0)
    assert.equal(revoke.mock.callCount(), 1)
    pickVideo()
    enter()
    await setImmediate()
    finishUpload('movie2')
    await setImmediate()
    posts[1].resolve(reply(posts[1], 1))
    await setImmediate()
    assert.equal(revoke.mock.callCount(), 2)
    pickVideo()
    get('#attachments').querySelectorAll('button')[0].onclick!()
    pickVideo()
    room.reset()
    assert.equal(revoke.mock.callCount(), 4)
    assert.equal(new Set(revoke.mock.calls.map(call => call.arguments[0])).size, 4)
  } finally { revoke.mock.restore() }
})

test('Enter during image decoding immediately shows a preview and never overwrites the next draft', async () => {
  const file = new File([Buffer.from('89504e470d0a1a0a', 'hex')], 'image.png', { type: 'image/png' })
  type('图文')
  get('#picker').files = [file]
  get('#picker').onchange!()
  assert.equal(get('#send').disabled, false)
  enter()
  assert.equal(flow.querySelectorAll('img').length, 1)
  assert.equal(get('#attachments').hidden, true)
  assert.equal(input.value, '')
  type('下一条草稿')
  await setImmediate()
  assert.match(flow.textContent, /上传中图文/)
  assert.equal(input.value, '下一条草稿')
  finishUpload('picture')
  await setImmediate()
  assert.equal(posts[0].payload.type, 'image')
  assert.equal(posts[0].payload.content, '图文')
  posts[0].reject(Error('timeout'))
  await setImmediate()
  assert.equal(flow.querySelectorAll('.failed').length, 1)
  assert.equal(input.value, '下一条草稿')
  assert.equal(focused, input)
})

test('clicking a personal sticker sends its loaded preview immediately without discarding an unrelated draft', async () => {
  type('还没写完')
  get('#expressions').hidden = false
  get('#stickerTab').onclick!()
  await setImmediate()
  const tile = get('#stickerGrid').querySelector('.stickerTile')
  const src = 'data:image/gif;base64,R0lGODlh'
  tile.append(Object.assign(element('img'), { src }))
  tile.onclick!()
  assert.equal(posts[0].payload.type, 'sticker')
  assert.deepEqual(posts[0].payload.media_ids, ['smile'])
  assert.equal((flow.querySelector('img') as PanelElement & { src: string }).src, src)
  assert.equal(input.value, '还没写完')
  assert.equal(focused, input)
  posts[0].reject(Error('timeout'))
  await setImmediate()
  flow.querySelectorAll('button').find(b => b.textContent === '重试')!.onclick!()
  assert.deepEqual(posts[1].payload, posts[0].payload)
  assert.equal(input.value, '还没写完')
})

function group() {
  const members = [
    { user_id: 'me', username: 'myself', display_name: '本人', type: 'human' },
    { user_id: 'other', username: 'other_4', display_name: '大力 4 号', type: 'human' },
    { user_id: 'shrimp', username: 'member2', display_name: '🦐哥', type: 'human' },
    { user_id: 'bot', username: 'dali_4', display_name: '大力 4 号', type: 'bot' },
  ] as ConversationMember[]
  return { id: 'g', type: 'group', title: '群', members, last_read_seq: 0 } as ConversationSummary
}

function groupMessage(content: string, seq = 1) {
  return {
    ...reply({ convId: 'g', payload: { type: 'text', content } } as Post, seq),
    sender_id: 'bot', sender: { id: 'bot', username: 'dali_4', display_name: '大力 4 号', type: 'bot', avatar_url: null },
  } satisfies Message
}

test('typing preserves room info, tracks overlapping people and bots, and clears when switching rooms', async () => {
  const conv = group()
  await room.open(conv, 'me', false)
  const typing = get('#typing')
  const info = get('#roomInfo')
  const send = (user_id: string, display_name: string, is_typing = true, conversation_id = 'g') =>
    room.typing({ conversation_id, user_id, display_name, is_typing })
  assert.equal(info.textContent, '4 位成员')
  send('me', '本人')
  send('other', '其他会话', true, 'elsewhere')
  assert.equal(typing.textContent, '')
  send('other', '小李')
  assert.equal(typing.textContent, '小李 正在输入…')
  send('shrimp', '🦐哥')
  send('other', '小李')
  assert.equal(typing.textContent, '小李、🦐哥 正在输入…')
  send('bot', '助手')
  send('other', '小李', false)
  assert.equal(typing.textContent, '🦐哥 正在输入… · 助手 响应中')
  conv.members[1].online = true
  room.header()
  assert.equal(info.textContent, '1 位成员在线')
  send('shrimp', '🦐哥', false)
  assert.equal(typing.textContent, '助手 响应中')
  send('bot', '助手', false)
  assert.equal(typing.textContent, '')
  assert.equal(info.textContent, '1 位成员在线')
  send('bot', '助手')
  await open('b')
  assert.equal(typing.textContent, '')
  assert.equal(info.textContent, '离线')
})

test('each typing indicator expires five seconds after its own last update', async () => {
  await room.open(group(), 'me', false)
  mock.timers.enable({ apis: ['setTimeout'] })
  const schedule = mock.method(globals.window, 'setTimeout', setTimeout)
  try {
    const human = { conversation_id: 'g', user_id: 'other', display_name: '小李', is_typing: true }
    room.typing(human)
    room.typing({ ...human, user_id: 'bot', display_name: '助手' })
    mock.timers.tick(2000)
    room.typing(human)
    mock.timers.tick(3000)
    assert.equal(get('#typing').textContent, '小李 正在输入…')
    mock.timers.tick(2000)
    assert.equal(get('#typing').textContent, '')
  } finally {
    schedule.mock.restore()
    mock.timers.reset()
  }
})

const candidates = () => get('#mentions').querySelectorAll('.candidate')

test('group picker enforces boundaries, selection and composition, lists bots first and binds same labels to distinct handles', async () => {
  type('@')
  assert.equal(candidates().length, 0)
  await room.open(group(), 'me', false)
  for (const text of ['foo@dali', 'foo_@', '@@', 'x@member', '@myself', '@大力 4']) {
    type(text)
    assert.equal(candidates().length, 0)
  }
  input.dispatchEvent(new Event('compositionstart'))
  type('请@大力')
  assert.equal(candidates().length, 0)
  assert.equal(enter(), false)
  input.dispatchEvent(new Event('compositionend'))
  assert.deepEqual(candidates().map(c => c.title), ['大力 4 号 @dali_4', '大力 4 号 @other_4'])
  assert.equal(candidates()[0].querySelector('.tag').textContent, 'Bot')
  assert.ok(candidates().every(c => c.querySelector('.avatar')))
  input.setSelectionRange(2, 4)
  input.onclick!()
  assert.equal(candidates().length, 0)
  type('请@')
  enter()
  assert.equal(input.value, '请@大力 4 号 ')
  input.setSelectionRange(3, 3)
  input.onclick!()
  assert.equal(candidates().length, 0)
  type(input.value + '@大力')
  press('ArrowDown')
  press('Tab')
  assert.equal(input.value, '请@大力 4 号 @大力 4 号 ')
  type(input.value + '@MeMbEr2 ')
  enter()
  assert.equal(posts[0].payload.content, '请@dali_4 @other_4 @MeMbEr2 ')
  assert.ok(!('mentions' in posts[0].payload))
  const titles = () => flow.querySelectorAll('.mention').map(c => c.title)
  assert.deepEqual(titles(), ['@dali_4', '@other_4', '@member2'])
  posts[0].resolve(reply(posts[0], 1))
  await setImmediate()
  assert.deepEqual(titles(), ['@dali_4', '@other_4', '@member2'])
  assert.equal(flow.querySelectorAll('.outgoing').length, 0)
})

test('Backspace, Delete and native IME diffs remove only the targeted span and preserve typed edits', async () => {
  await room.open(group(), 'me', false)
  type('@dali')
  enter()
  assert.equal(press('Backspace'), false)
  type(String(input.value).trimEnd())
  assert.equal(press('Backspace'), true)
  assert.equal(input.value, '')
  type('@member')
  enter()
  input.setSelectionRange(0, 0)
  assert.equal(press('Delete'), true)
  assert.equal(input.value, ' ')
  type('请@member')
  enter()
  type(String(input.value).trimEnd())
  input.dispatchEvent(new Event('compositionstart'))
  type('请@🦐')
  assert.equal(input.value, '请@🦐')
  input.dispatchEvent(new Event('compositionend'))
  assert.equal(input.value, '请')
  assert.equal(input.selectionStart, 1)
  type('请@dali')
  enter()
  type('请@大力 45 号 ')
  enter()
  assert.equal(posts[0].payload.content, '请@大力 45 号 ')
})

test('avatar insertion uses a friend remark, survives sticker and room changes, and sends the bound handle after rename', async () => {
  const conv = group()
  const bot = conv.members[3]
  people.friends.push({ ...bot, remark: ' 助手 ', bio: '', created_at: '' })
  await room.open(conv, 'me', false, { messages: [groupMessage('hi')], has_more: false })
  for (const term of ['助手', '大力', 'DALI']) {
    type('@' + term)
    assert.equal(candidates()[0].title, '助手 @dali_4')
  }
  type('abc')
  flow.querySelector('.mentionMember').onclick!()
  assert.equal(input.value, 'abc @助手 ')
  get('#expressions').hidden = false
  get('#stickerTab').onclick!()
  await setImmediate()
  const tile = get('#stickerGrid').querySelector('.stickerTile')
  tile.append(Object.assign(element('img'), { src: 'data:image/gif;base64,R0lGODlh' }))
  tile.onclick!()
  assert.equal(posts[0].payload.type, 'sticker')
  assert.equal(input.value, 'abc @助手 ')
  await open('other')
  bot.display_name = '改名'
  people.friends.length = 0
  await room.open(conv, 'me', false)
  assert.equal(input.value, 'abc @助手 ')
  type('abc @助手abc')
  enter()
  assert.equal(posts[1].payload.content, 'abc @dali_4 abc')
  assert.equal(flow.querySelector('.mention').textContent, '@改名')
})

test('stream updates, replies, copies, and optimistic rows redraw mentions after profile and friend changes', async () => {
  const conv = group()
  await room.open(conv, 'me', false)
  const msg = groupMessage('Hi @member2')
  room.incoming({ ...msg, status: 'streaming' })
  assert.equal(flow.querySelector('.mention').textContent, '@🦐哥')
  const former = { user_id: 'left', username: 'former', display_name: '退群者', type: 'human' } as const
  msg.content = '@member2 `@member2` https://x/@member2 @former @myself'
  msg.mentions = [former]
  room.incoming(msg)
  assert.equal(flow.querySelector('.mention-self').textContent, '@本人')
  const button = (text: string) => flow.querySelectorAll('button').find(n => n.textContent === text)!
  button('回复').onclick!()
  assert.match(get('#quote span').textContent, /@🦐哥 .*@退群者 @本人/)
  const user = { ...conv.members[2], id: 'shrimp', display_name: '虾哥', bio: '' } as UserProfileUpdate
  updateUser(people, [conv], user)
  room.userUpdated({ user })
  assert.equal(flow.querySelector('.mention').textContent, '@虾哥')
  assert.match(get('#quote span').textContent, /@虾哥/)
  type('@member2 ')
  enter()
  const pending = flow.querySelector('.outgoing')
  assert.match(pending.querySelector('.blockquote').textContent, /@虾哥/)
  room.incoming({ ...groupMessage('好', 2), reply_to: { ...msg, sender_name: '机器人' } })
  updateFriend(people, [conv], { ...conv.members[2], remark: '小虾', bio: '', created_at: '' })
  room.refreshMentions()
  assert.equal(pending.querySelector('.mention').textContent, '@小虾')
  assert.equal(flow.querySelectorAll('.blockquote').length, 2)
  assert.ok(flow.querySelectorAll('.blockquote').every(n => n.textContent.includes('@小虾')))
  let copied = ''
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { copied = text } } })
  try {
    button('复制').onclick!()
    await setImmediate()
    assert.equal(copied, '@小虾 `@member2` https://x/@member2 @退群者 @本人')
  } finally {
    if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard)
    else Reflect.deleteProperty(navigator, 'clipboard')
  }
  room.recall({ conversation_id: 'g', message_id: msg.id, seq: 1, recalled_by: 'me' })
  room.refreshMentions()
  assert.ok(flow.querySelectorAll('.blockquote').every(n => n.textContent === '消息已撤回'))
})

test('legacy cached rows accept hydrated mentions at the same timestamp, including DM and collapsed Bot previews', async () => {
  const msg = groupMessage('@former ' + '字'.repeat(480))
  msg.conversation_id = 'a'
  room.incoming(msg)
  assert.ok(flow.textContent.includes('@former'))
  const hydrated: Message = { ...msg, mentions: [{ user_id: 'left', username: 'former', display_name: '已离开', type: 'human' }] }
  room.incoming(hydrated)
  assert.ok(flow.textContent.includes('@已离开'))
  room.incoming({ ...hydrated, summary: '@former 摘要' })
  assert.match(flow.querySelector('.bot-summary').textContent, /@已离开 摘要/)
  room.incoming(hydrated)
  const preview = flow.querySelector('.bot-preview')
  assert.ok(preview.textContent.startsWith('@已离开 '))
  assert.equal(Array.from(preview.textContent).length, 400)
  room.setBotCollapse(false)
  assert.equal(flow.querySelector('.mention').textContent, '@已离开')
  room.setBotCollapse(true)
})
