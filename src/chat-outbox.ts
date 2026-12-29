import type { PluginBridgeApi } from 'orca/host'
import type { Message, UserMessage } from './sdk/types.ts'
import { imageMessage, type Attachment } from './chat-attachments.ts'
import { messageId, sendImageMessage, uploadAttachment } from './chat-upload.ts'
import { prepareComposerMessage, type ComposerMention } from './chat-mentions.ts'
import { chatFailure } from './chat-errors.ts'

export type Draft = {
  text: string
  mentions: ComposerMention[]
  reply?: Message
  attachments: Attachment[]
  preparing?: Promise<void>
  reading?: Attachment[]
  retryRead?: () => Promise<void>
  disposed?: boolean
}

type StickerPreview = { mediaId: string; preview: string }
export type Outgoing = ReturnType<typeof prepareComposerMessage> & {
  id: string
  convId: string
  senderId: string
  draft: Draft
  sticker?: StickerPreview
  controller: AbortController
  progress: string
  error?: string
}

// Only confirmed messages have a server sequence. Never put local entries in
// pagination, read receipts, persistent history or the latest-message cursor.
export function createOutbox(plugin: PluginBridgeApi, receive: (message: Message) => void,
  changed: (entry: Outgoing, added?: boolean) => void, dispose: (draft: Draft) => void,
) {
  const entries = new Map<string, Outgoing>()
  // The worker assembles at most two uploads. Reserve one for sticker imports.
  // Text, sticker sends and final POSTs do not wait for the media queue.
  let uploads = Promise.resolve()

  function release(entry: Outgoing) {
    entries.delete(entry.id)
    entry.controller.abort()
    dispose(entry.draft)
  }

  function matches(entry: Outgoing, message: Message) {
    return entry.id === message.client_msg_id && entry.convId === message.conversation_id &&
      entry.senderId === message.sender_id
  }

  async function deliver(entry: Outgoing) {
    const { id, convId, draft, sticker, controller: { signal } } = entry
    const reference = draft.reply?.id
    const base = { client_msg_id: id, ...(reference && { reply_to_id: reference }) }
    try {
      let payload: UserMessage
      if (sticker) {
        payload = { ...base, type: 'sticker', media_ids: [sticker.mediaId] }
      } else if (draft.attachments.length || draft.preparing || draft.retryRead) {
        if (draft.preparing || draft.retryRead) {
          await (draft.preparing ?? draft.retryRead?.())
          signal.throwIfAborted()
          if (!draft.attachments.length) throw new Error('未能读取附件')
          entry.progress = '上传中'
          changed(entry)
        }
        const prepare = () => {
          signal.throwIfAborted()
          return imageMessage(draft.attachments, entry.content, id, reference, (item, index) => {
            signal.throwIfAborted()
            if (draft.attachments.length > 1) {
              entry.progress = `上传中 ${index + 1}/${draft.attachments.length}`
              changed(entry)
            }
            return uploadAttachment(plugin, convId, item, signal)
          })
        }
        if (draft.attachments.some(item => !item.mediaId)) {
          const task = uploads.then(prepare)
          uploads = task.then(() => {}, () => {})
          payload = await task
          signal.throwIfAborted()
          entry.progress = '发送中'
          changed(entry)
        } else payload = await prepare()
      } else {
        payload = { ...base, type: 'text', content: entry.content }
      }
      const message = await sendImageMessage(plugin, convId, payload, signal)
      if (!matches(entry, message)) throw new Error()
      receive(message)
    } catch (error) {
      // A WS echo, history sync or logout may already have settled the entry.
      if (signal.aborted) return
      entry.error = chatFailure(error)
      changed(entry)
    }
  }

  function start(entry: Outgoing, added = false) {
    entry.error = undefined
    const { preparing, retryRead, attachments } = entry.draft
    const upload = attachments.some(item => !item.mediaId)
    entry.progress = preparing || retryRead ? '读取中' : upload ? '上传中' : '发送中'
    changed(entry, added)
    void deliver(entry)
  }

  return {
    enqueue(convId: string, senderId: string, draft: Draft, sticker?: StickerPreview, message = prepareComposerMessage(draft)) {
      const entry = { ...message, id: messageId(), convId, senderId, draft, sticker, controller: new AbortController(), progress: '' }
      entries.set(entry.id, entry)
      start(entry, true)
    },
    forRoom(convId: string) {
      return [...entries.values()].filter(entry => entry.convId === convId)
    },
    acknowledge(message: Message) {
      const entry = entries.get(message.client_msg_id)
      if (!entry || !matches(entry, message)) return
      release(entry)
      return entry
    },
    retry(entry: Outgoing) {
      if (entry.error && entries.get(entry.id) === entry) start(entry)
    },
    remove(entry: Outgoing) {
      if (!entry.error || entries.get(entry.id) !== entry) return
      release(entry)
      changed(entry)
    },
    clear() {
      for (const entry of entries.values()) release(entry)
      uploads = Promise.resolve()
    },
  }
}
