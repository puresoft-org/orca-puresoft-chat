import type { StorageApi } from 'orca'
import type { ExtendCard, MediaObject, Message } from './sdk/types.ts'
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

export type DisplayMedia = Pick<MediaObject, 'id' | 'kind' | 'filename' | 'mime_type'> & Partial<MediaObject>

export function hasPreview(media: DisplayMedia) {
  return !!(media.has_preview || media.preview_url || media.compression_status === 'ready')
}

// The worker resolves signed cover links through /media/{cover_media_id}/url
// just like gallery images. A cover can also be the album's first photo.
export function cardItems(card: ExtendCard) {
  const byId = new Map(card.media?.map(media => [media.id, media]))
  const ids = card.media_ids?.length ? card.media_ids : [...byId.keys()]
  const cover = card.cover_media_id
  const ordered = cover && !ids.includes(cover) ? [cover, ...ids] : ids
  return ordered.map(id => {
    const source = byId.get(id)
    const video = id !== cover && card.content_type === 'video'
    const media: DisplayMedia = source ?? {
      id, kind: video ? 'video' : 'image', filename: id === cover ? '封面' : '', mime_type: '',
    }
    if (id === cover && (card.has_cover_preview || card.cover_preview_url)) {
      return { source, media: { ...media, has_preview: true } }
    }
    return { source, media }
  })
}

// Compare display data, not expiring signatures. A compression update need
// not alter the message timestamp, text, media IDs or the card status.
export function mediaState(message: Message) {
  const describe = (media: DisplayMedia) =>
    [media.id, media.kind, media.filename, media.mime_type, media.width, media.height, hasPreview(media)]
  return JSON.stringify([
    message.media?.map(describe),
    message.extend?.cards?.map(card => [card.id, card.status, card.platform, card.title, card.author,
      card.cover_media_id, cardItems(card).map(item => describe(item.media))]),
  ])
}
