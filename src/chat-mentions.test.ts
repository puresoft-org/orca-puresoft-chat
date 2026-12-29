import assert from 'node:assert/strict'
import { test } from 'orca/testing'
import type { ConversationSummary, Message, MessageMention } from './sdk/types.ts'
import {
  formatMentionsPlainText, hasUnreadMention, insertMention, mentionResolver, prepareComposerMessage,
  reconcileComposerInput, replaceComposerRange, resolveMentionName, scanMentions, serializeComposerContent,
} from './chat-mentions.ts'

const bot: MessageMention = { user_id: '1', username: 'dali_4', display_name: '大力 4 号', type: 'bot' }
const peer: MessageMention = { user_id: '2', username: 'member2', display_name: '🦐哥', type: 'human' }
const me = { id: '2', username: peer.username, display_name: '小虾' }
const members = [bot, peer]
const resolve = mentionResolver({ members })
const wire = (draft: Parameters<typeof prepareComposerMessage>[0]) => serializeComposerContent(draft.text, draft.mentions)
const empty = { text: '', mentions: [] }
const first = insertMention(empty, 0, 0, bot, bot.display_name)
const both = insertMention(first, first.caret, first.caret, peer, peer.display_name)

test('wire grammar uses full 3–32 character handles, CJK boundaries, case folding and UTF-16 offsets', () => {
  const long = 'A'.repeat(32)
  const text = '🦐请@DaLi_4看下！@Member2，alice@dali_4.com @@dali_4 foo_@member2 @xy @abc @' + long + ' @' + long + 'x'
  assert.deepEqual([...scanMentions(text).values()], ['dali_4', 'member2', 'abc', long.toLowerCase()])
  assert.equal(formatMentionsPlainText(text, resolve), text.replace('@DaLi_4', '@大力 4 号').replace('@Member2', '@🦐哥'))
  assert.equal(formatMentionsPlainText('@dali_42 @nonmember @MEMBER2 @dali_4', resolve), '@dali_42 @nonmember @🦐哥 @大力 4 号')
})

test('code, exact tick runs, escaped ticks, links and bare URLs match server exclusions without changing source', () => {
  const protectedText = [
    '  ````ts', '@member2', '```', '@dali_4', ' ```` ',
    '   ~~~', '@dali_4', '~~~', '`@dali_4` ``@member2`跨行', '@dali_4``',
    '[**@dali_4** [@member2]](https://example.com/(@member2)) [@member2](http://x/@dali_4)',
    '<https://x/@member2> (http://x/@dali_4) https://x/@dali_4?u=@member2',
  ].join('\r\n')
  const normal = '\\`@dali_4\\` ` @member2\n \n@dali_4 `'
  assert.equal(formatMentionsPlainText(protectedText + '\n' + normal, resolve),
    protectedText + '\n\\`@大力 4 号\\` ` @🦐哥\n \n@大力 4 号 `')
  assert.equal(scanMentions('~~~\n@dali_4').size, 0)
  assert.equal(scanMentions('` '.repeat(5000) + '@dali_4').size, 1)
})

test('remarks, current self and room data outrank snapshots, preserving departed members and plain unknown text', () => {
  const friends = [{ user_id: '1', remark: ' 力哥 ' }, { user_id: '2', remark: '不用于本人' }]
  const live = { ...bot, display_name: '新名字' }
  const context = { friends, me, members: [live, peer] }
  const render = mentionResolver(context, [bot, peer])
  assert.equal(render('DALI_4')?.label, '力哥')
  assert.deepEqual(render('member2'), { username: 'member2', label: '小虾', self: true })
  friends[0].remark = ' '
  assert.equal(render('dali_4')?.label, '新名字')
  live.display_name = '再改名'
  assert.equal(render('dali_4')?.label, '再改名')
  context.members.shift()
  assert.equal(render('dali_4')?.label, '大力 4 号')
  assert.equal(resolveMentionName({ ...bot, display_name: '' }, context), 'dali_4')
  assert.equal(mentionResolver(context)('dali_4'), undefined)
  assert.equal(mentionResolver({ me, friends })('member2'), undefined)
})

test('range tracking keeps same-name identities, moves subsequent spans and detaches on insertion or replacement', () => {
  const same = insertMention(first, 0, 0, peer, bot.display_name)
  assert.equal(same.text, '@大力 4 号 @大力 4 号 ')
  assert.equal(wire(same), '@member2 @dali_4 ')
  const cut = reconcileComposerInput(same, first.text, 0)
  assert.equal(wire(cut), '@dali_4 ')
  const changed = reconcileComposerInput(both, both.text.replace('4', '45'), 6)
  assert.equal(wire(changed), '@大力 45 号 @member2 ')
  assert.equal(changed.mentions.length, 1)
  assert.equal(wire(replaceComposerRange(both, 4, 5, '五')), '@大力 五 号 @member2 ')
  assert.equal(serializeComposerContent('@新名字', first.mentions), '@新名字')
})

test('IME deletion expands partial UTF-16 and cross-span selections but leaves the separator editable', () => {
  const noSpace = reconcileComposerInput(both, both.text.trimEnd(), both.caret - 1)
  assert.equal(wire(noSpace), '@dali_4 @member2')
  const cut = reconcileComposerInput(noSpace, noSpace.text.slice(0, -1), noSpace.caret - 1)
  assert.deepEqual(cut, first)
  const halfEmoji = both.text.replace('\ud83e', '')
  assert.equal(wire(reconcileComposerInput(both, halfEmoji, first.caret + 1)), '@dali_4  ')
  assert.deepEqual(reconcileComposerInput(first, '@大力 4 ', 6), { ...empty, caret: 0 })
  assert.deepEqual(replaceComposerRange(both, 3, both.caret - 2, ''), { text: ' ', mentions: [], caret: 0 })
})

test('wire serialization protects ASCII boundaries and adjacent spans without padding Chinese or punctuation', () => {
  const trimmed = replaceComposerRange(first, first.caret - 1, first.caret, '')
  for (const [left, right, expected] of [
    ['abc', '123', 'abc @dali_4 123'], ['_', '_x', '_ @dali_4 _x'], ['@', 'abc', '@ @dali_4 abc'],
    ['看', '，🦐', '看@dali_4，🦐'], ['🦐', '好', '🦐@dali_4好'],
  ]) {
    const draft = replaceComposerRange(trimmed, 0, 0, left)
    assert.equal(wire(replaceComposerRange(draft, draft.text.length, draft.text.length, right)), expected)
  }
  assert.equal(wire(replaceComposerRange(both, first.caret - 1, first.caret, '')), '@dali_4 @member2 ')
})

test('optimistic metadata covers selection and typed handles once, skipping code and ambiguous pasted nicknames', () => {
  const text = '`@other` @MeMbEr2 @dali_4 @大力 4 号 @unknown'
  const draft = replaceComposerRange(first, first.caret, first.caret, text)
  assert.deepEqual(prepareComposerMessage(draft, [peer]), { content: '@dali_4 ' + text, mentions: members })
  assert.deepEqual(prepareComposerMessage({ text: '`@member2` @🦐哥', mentions: [] }, members).mentions, [])
})

test('[有人@我] checks only unread groups from others, trusts metadata and scans old caches safely', () => {
  const last = { content: '@MEMBER2', sender_id: '1', status: 'normal' } as Message
  const room = { type: 'group', unread_count: 1, last_message: last } as ConversationSummary
  assert.ok(hasUnreadMention(room, me))
  for (const content of ['foo@member2', '@@member2', '`@member2`', 'https://x/@member2', '@member22']) {
    assert.ok(!hasUnreadMention({ ...room, last_message: { ...last, content } }, me))
  }
  last.mentions = [bot]
  assert.ok(!hasUnreadMention(room, me))
  last.content = '截断'
  last.mentions = [peer]
  assert.ok(hasUnreadMention(room, me))
  assert.ok(!hasUnreadMention({ ...room, type: 'dm' }, me))
  assert.ok(!hasUnreadMention({ ...room, unread_count: 0 }, me))
  assert.ok(!hasUnreadMention({ ...room, last_message: { ...last, sender_id: me.id } }, me))
  assert.ok(!hasUnreadMention({ ...room, last_message: { ...last, status: 'recalled' } }, me))
})
