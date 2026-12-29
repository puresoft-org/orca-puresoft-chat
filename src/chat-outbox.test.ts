import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'orca/testing'
import type { PluginBridgeApi } from 'orca/host'
import { insertMention } from './chat-mentions.ts'
import { createOutbox, type Draft, type Outgoing } from './chat-outbox.ts'
import type { Message, UserMessage } from './sdk/types.ts'

type Post = { convId: string; payload: UserMessage; resolve: (m: Message) => void; reject: (e: Error) => void }
const text = (value: string): Draft => ({ text: value, mentions: [], attachments: [] })
const image = (id: string) => ({ clipboardId: id, preview: 'thumb-' + id })
function confirmed(entry: Outgoing, seq = 1) {
  return { id: 'server-' + seq, seq, conversation_id: entry.convId, client_msg_id: entry.id,
    sender_id: entry.senderId, content: entry.content } as Message
}

function setup(upload = async (id: string) => 'media-' + id) {
  const posts: Post[] = []
  const received: Message[] = []
  const released: Draft[] = []
  const renders: string[] = []
  const plugin = {
    async request(name: string, input: Post & { clipboardId: string }) {
      if (name === 'chat.uploadAttachment') return upload(input.clipboardId)
      assert.equal(name, 'chat.sendMessage')
      return new Promise<Message>((resolve, reject) => posts.push({ ...input, resolve, reject }))
    },
  } as unknown as PluginBridgeApi
  function incoming(message: Message) {
    if (outbox.acknowledge(message)) received.push(message)
  }
  const outbox = createOutbox(plugin, incoming, entry => renders.push(entry.error ?? entry.progress),
    draft => released.push(draft))
  return { outbox, incoming, posts, received, released, renders }
}

test('fast identical replies get distinct local IDs and HTTP and socket echoes settle exactly once in either order', async () => {
  const { outbox, posts, incoming, received, released, renders } = setup()
  for (let i = 0; i < 3; i++) outbox.enqueue('a', 'me', { ...text('同一句'), reply: { id: 'quote' } as Message })
  const entries = outbox.forRoom('a')
  assert.equal(entries.length, 3)
  assert.equal(new Set(entries.map(e => e.id)).size, 3)
  assert.deepEqual(renders, ['发送中', '发送中', '发送中'])
  assert.deepEqual(posts.map(p => p.payload), entries.map(e =>
    ({ type: 'text', content: '同一句', client_msg_id: e.id, reply_to_id: 'quote' })))
  incoming({ ...confirmed(entries[0]), sender_id: 'peer' })
  incoming({ ...confirmed(entries[0]), conversation_id: 'b' })
  assert.equal(outbox.forRoom('a').length, 3)
  incoming(confirmed(entries[2], 3))
  posts[2].reject(new Error('late timeout'))
  posts[1].resolve(confirmed(entries[1], 2))
  await setImmediate()
  incoming(confirmed(entries[1], 2))
  incoming(confirmed(entries[0]))
  posts[0].resolve(confirmed(entries[0]))
  await setImmediate()
  assert.deepEqual(received.map(m => m.seq), [3, 2, 1])
  assert.deepEqual(outbox.forRoom('a'), [])
  assert.equal(released.length, 3)
  assert.ok(entries.every(e => !e.error))
})

test('a slow upload leaves text and stickers independent, and pending rows stay with their original room', async () => {
  let finish!: (id: string) => void
  const { outbox, posts, renders } = setup(() => new Promise(resolve => { finish = resolve }))
  outbox.enqueue('a', 'me', { ...text('图文'), attachments: [image('1')] })
  const [first] = outbox.forRoom('a')
  assert.equal(first.draft.attachments[0].preview, 'thumb-1')
  assert.deepEqual(renders, ['上传中'])
  await setImmediate()
  outbox.enqueue('b', 'me', text('另一个会话'))
  outbox.enqueue('a', 'me', text(''), { mediaId: 'smile', preview: 'thumb' })
  const [sticker] = outbox.forRoom('a').slice(1)
  assert.equal(sticker.sticker?.preview, 'thumb')
  assert.deepEqual(posts.map(p => [p.convId, p.payload.type]), [['b', 'text'], ['a', 'sticker']])
  assert.deepEqual(posts[1].payload.media_ids, ['smile'])
  posts[1].resolve(confirmed(sticker))
  await setImmediate()
  assert.deepEqual(outbox.forRoom('a'), [first])
  assert.equal(outbox.forRoom('b').length, 1)
  finish('media')
  await setImmediate()
  assert.deepEqual(posts[2].payload, { type: 'image', content: '图文', media_ids: ['media'], client_msg_id: first.id })
  assert.equal(posts[2].convId, 'a')
  outbox.clear()
})

test('partial uploads, POST failures and repeated retry clicks retain the reply, media order and idempotency key', async () => {
  const calls: string[] = []
  const { outbox, posts, released } = setup(async id => {
    calls.push(id)
    if (calls.length === 2) throw new Error('fetch failed')
    return 'media-' + id
  })
  const draft = { ...text('配文'), reply: { id: 'ref' } as Message, attachments: [image('1'), image('2')] }
  outbox.enqueue('a', 'me', draft)
  const [local] = outbox.forRoom('a')
  await setImmediate()
  assert.equal(local.error, '网络连接失败')
  assert.deepEqual(released, [])
  outbox.retry(local)
  outbox.retry(local)
  assert.equal(local.error, undefined)
  await setImmediate()
  assert.deepEqual(calls, ['1', '2', '2'])
  assert.equal(posts.length, 1)
  posts[0].reject(new Error('timeout'))
  await setImmediate()
  assert.equal(local.error, '请求超时')
  outbox.retry(local)
  await setImmediate()
  assert.equal(posts.length, 2)
  assert.deepEqual(posts[1].payload, posts[0].payload)
  assert.deepEqual(posts[1].payload, { type: 'image', content: '配文', client_msg_id: local.id,
    media_ids: ['media-1', 'media-2'], reply_to_id: 'ref' })
  assert.equal(calls.length, 3)
  posts[1].resolve(confirmed(local))
  await setImmediate()
  assert.deepEqual(released, [draft])
})

test('delete and logout release media once and prevent late work from submitting queued attachments', async () => {
  let finish!: (id: string) => void
  const uploads: string[] = []
  const { outbox, posts, released } = setup(id => {
    uploads.push(id)
    return new Promise(resolve => { finish = resolve })
  })
  outbox.enqueue('a', 'me', text('贴图'), { mediaId: 'm', preview: 'thumb' })
  const [sticker] = outbox.forRoom('a')
  posts[0].reject(new Error('timeout'))
  await setImmediate()
  outbox.remove(sticker)
  outbox.retry(sticker)
  assert.equal(posts.length, 1)
  assert.equal(released.length, 1)
  for (const id of ['1', '2', '3']) outbox.enqueue('b', 'me', { ...text(id), attachments: [image(id)] })
  await setImmediate()
  outbox.clear()
  finish('late')
  await setImmediate()
  assert.deepEqual(uploads, ['1'])
  assert.equal(posts.length, 1)
  assert.equal(released.length, 4)
  assert.deepEqual(outbox.forRoom('b'), [])
})

test('a late socket confirmation during retry settles an inactive room while another upload is blocked', async () => {
  let finish!: (id: string) => void
  const { outbox, posts, incoming, released } = setup(id =>
    id === 'first' ? Promise.resolve('uploaded') : new Promise(resolve => { finish = resolve }))
  outbox.enqueue('a', 'me', { ...text('first'), attachments: [image('first')] })
  const [local] = outbox.forRoom('a')
  await setImmediate()
  posts[0].reject(Error('timeout'))
  await setImmediate()
  outbox.enqueue('b', 'me', { ...text('next'), attachments: [image('next')] })
  await setImmediate()
  outbox.retry(local)
  await setImmediate()
  assert.deepEqual(posts[1].payload, posts[0].payload)
  incoming(confirmed(local))
  posts[1].reject(Error('timeout'))
  await setImmediate()
  assert.equal(outbox.forRoom('a').length, 0)
  assert.equal(outbox.forRoom('b').length, 1)
  assert.deepEqual(released, [local.draft])
  finish('next')
  await setImmediate()
  assert.equal(posts[2].convId, 'b')
  outbox.clear()
})

test('an attachment retry reuses wire text and keeps optimistic mention metadata out of the request', async () => {
  const { outbox, posts } = setup()
  const bot = { user_id: 'bot', username: 'dali_4', display_name: '大力 4 号', type: 'bot' } as const
  const draft = { ...insertMention(text('配文'), 0, 0, bot, bot.display_name), attachments: [image('1')] }
  outbox.enqueue('a', 'me', draft)
  const [entry] = outbox.forRoom('a')
  assert.equal(entry.draft.text, '@大力 4 号 配文')
  assert.deepEqual(entry.mentions, [bot])
  assert.equal(entry.content, '@dali_4 配文')
  await setImmediate()
  assert.equal(posts[0].payload.content, entry.content)
  assert.ok(!('mentions' in posts[0].payload))
  posts[0].reject(new Error('timeout'))
  await setImmediate()
  outbox.retry(entry)
  await setImmediate()
  assert.deepEqual(posts[1].payload, posts[0].payload)
  outbox.clear()
})
