import type { StorageApi } from 'orca'

type Storage = Pick<StorageApi, 'get' | 'set'>

// Update the panel immediately. Serialize writes and ignore a late read after a local change.
export function bindPreference(button: HTMLButtonElement, storage: Storage, key: string,
  initial: boolean, changed: (enabled: boolean) => void, label: (enabled: boolean) => void) {
  let enabled = initial
  let saving: Promise<void> | undefined
  function display(next: boolean) {
    label(next)
    button.setAttribute('aria-pressed', String(next))
    if (enabled === next) return
    enabled = next
    changed(next)
  }
  display(initial)
  button.onclick = () => {
    const next = !enabled
    display(next)
    saving = (saving ?? Promise.resolve()).then(() => storage.set(key, next)).catch(() => {})
    return saving
  }
  return storage.get(key).then(saved => {
    if (!saving && typeof saved === 'boolean') display(saved)
  }).catch(() => {})
}

export function bindBotCollapse(button: HTMLButtonElement, storage: Storage, changed: (enabled: boolean) => void) {
  return bindPreference(button, storage, 'chat:botCollapseEnabled', true, changed, enabled => {
    button.title = enabled ? '展开所有 Bot 长消息' : 'Bot 长消息默认折叠显示摘要（>120 字）'
  })
}
