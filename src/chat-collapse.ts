import type { Message } from './sdk/types.ts'

export const BOT_SUMMARY_COLLAPSE_THRESHOLD = 120

export function countMessageChars(content: string) {
  return Array.from(content.trim()).length
}

export function shouldCollapseBotMessage(msg: Pick<Message, 'sender' | 'type' | 'status' | 'content'>, enabled: boolean) {
  return enabled && msg.sender.type === 'bot' && msg.type === 'text' && msg.status === 'normal' &&
    countMessageChars(msg.content) > BOT_SUMMARY_COLLAPSE_THRESHOLD
}
