import type { StorageApi } from 'orca'
import type { MediaObject } from './sdk/types.ts'
import { bindPreference } from './chat-preference.ts'

export function attachmentName(media: Pick<MediaObject, 'kind' | 'filename' | 'mime_type'>) {
  const name = media.filename?.trim()
  if (name) return name
  if (media.kind === 'video') return 'video.mp4'
  const sticker = media.kind === 'sticker'
  const extension = media.mime_type?.match(/^image\/(png|jpeg|webp|gif|heic)$/)?.[1]
  return (sticker ? 'sticker.' : 'image.') + (extension || (sticker ? 'webp' : 'png'))
}

export function bindMediaMode(button: HTMLButtonElement, storage: Pick<StorageApi, 'get' | 'set'>,
  changed: (inline: boolean) => void) {
  return bindPreference(button, storage, 'chat:inlineImages', false, changed, next => {
    button.textContent = next ? '显示原图' : '附件缩略'
    button.title = next ? '切换为附件缩略' : '切换为显示原图'
  })
}
