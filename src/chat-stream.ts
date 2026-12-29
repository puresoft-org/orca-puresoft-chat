import { countMessageChars, shouldCollapseBotMessage } from './chat-collapse.ts'
import { formatMentionsPlainText, type MentionResolver } from './chat-mentions.ts'
import { element, markdown } from './chat-view.ts'
import type { Message } from './sdk/types.ts'

// Update only the text, leaving the row's media, quote, tools and turn disclosure mounted.
export function renderMessageText(container: HTMLElement, message: Message, enabled: boolean,
  expanded: Set<string>, resized: (entry: HTMLElement) => void, resolve: MentionResolver) {
  const body = element('div', 'body')
  container.replaceChildren(body)
  if (!shouldCollapseBotMessage(message, enabled)) {
    if (message.content) body.append(markdown(message.content, resolve))
    body.classList.toggle('streaming', message.status === 'streaming')
    return
  }

  const toggle = element('button', 'bot-toggle')
  toggle.type = 'button'
  const summary = message.summary?.trim()
  const label = `展开全文（共 ${countMessageChars(message.content)} 字）`
  function display(open: boolean) {
    body.inert = !open && !summary
    body.classList.toggle('bot-preview', body.inert)
    if (!open && !summary) {
      const preview = formatMentionsPlainText(message.content, resolve)
      body.textContent = Array.from(preview).slice(0, 400).join('')
    } else if (!open && summary) {
      const text = element('div', 'bot-summary')
      text.append(element('span', '', '摘要'), document.createTextNode(formatMentionsPlainText(summary, resolve)))
      body.replaceChildren(text)
    } else {
      body.replaceChildren(markdown(message.content, resolve))
    }
    toggle.setAttribute('aria-expanded', String(open))
    toggle.textContent = open ? '收起' : label
  }
  toggle.onclick = () => {
    const open = !expanded.delete(message.id)
    if (open) expanded.add(message.id)
    display(open)
    resized(container.parentElement!)
  }
  display(expanded.has(message.id))
  container.append(toggle)
}
