import { randomUUID } from 'node:crypto'
import {
  attachmentLimit, checkSticker, imageChunk, imageDownloadChunk, imageDownloadLimit, imageFilename, imageMime, imageTypes,
  stickerLimit, stickerTypes, uploadLimit, videoLimit, videoMime, videoTypes,
  type ClipboardImage, type ImagePart, type ImageUpload,
} from './chat-protocol.ts'
import { readClipboardImages, writeClipboardPng, type ClipboardSource } from './chat-clipboard.ts'
import type { ExtendCard, MediaVariant } from './sdk/types.ts'
import type { PuresoftUserClient } from './sdk/user.ts'

// Leave space for two concurrent full-size downloads after base64 encoding.
const cacheBudget = 72 * 1024 * 1024
const transfers = {
  image: { allowed: imageTypes, limit: uploadLimit, error: '图片超过 15 MiB' },
  sticker: { allowed: stickerTypes, limit: stickerLimit, error: '表情包不能超过 5 MiB' },
  video: { allowed: videoTypes, limit: videoLimit, error: '视频超过 200 MiB' },
  clipboard: { allowed: ['image/png'], limit: imageDownloadLimit, error: '图片超过 25 MiB' },
}

type LoadedImage = { url: string; variant: MediaVariant }
type LoadedVideo = { bytes: Uint8Array; variant: MediaVariant; mimeType?: string }

function variantKey(id: string, variant: MediaVariant) {
  if (variant !== 'preview' && variant !== 'original') throw new Error('无效媒体版本')
  return variant + ':' + id
}

type Kind = 'image' | 'sticker' | 'video'
type Upload = Pick<ImagePart, 'convId' | 'filename' | 'mimeType'> & {
  kind: keyof typeof transfers
  chunks: Buffer[]
  size: number
  expiry?: NodeJS.Timeout
}

/** All cached data and unfinished uploads are scoped to a single login. */
export class ChatImages {
  private readonly uploads = new Map<string, Upload>()
  private readonly clipboard = new Map<string, ClipboardSource>()
  private readonly covers = new Map<string, { url: string; preview_url?: string }>()
  private readonly cache = new Map<string, string>()
  private readonly pending = new Map<string, Promise<LoadedImage>>()
  private size = 0
  private video?: {
    key: string; controller: AbortController; transfer: Promise<LoadedVideo>; expiry?: NodeJS.Timeout
  }

  constructor(
    private readonly client: PuresoftUserClient,
    private readonly signal: AbortSignal,
    private readonly readImages = readClipboardImages,
    private readonly writePng = writeClipboardPng,
  ) {
    signal.addEventListener('abort', () => {
      this.releaseVideo()
      for (const id of this.uploads.keys()) this.discardUpload(id)
    }, { once: true })
  }

  async readClipboard(limit: number) {
    const images = await this.readImages(limit, this.signal)
    this.signal.throwIfAborted()
    const result: ClipboardImage[] = []
    let total = 0
    for (const image of [...this.clipboard.values(), ...images]) total += image.bytes.length
    if (total > attachmentLimit * uploadLimit || this.clipboard.size + images.length > 64) {
      throw new Error('请先发送或移除待发图片')
    }
    for (const image of images) {
      const clipboardId = randomUUID()
      this.clipboard.set(clipboardId, image)
      result.push({ clipboardId, preview: image.preview })
    }
    return result
  }

  discard(ids: string[]) {
    for (const id of ids) this.clipboard.delete(id)
    return null
  }

  private async sendMedia(bytes: Buffer, filename: string, mime: string, kind: Kind) {
    this.signal.throwIfAborted()
    if (kind === 'sticker') checkSticker(mime, bytes.length)
    const media = await this.client.uploadMedia({
      kind, mime_type: mime, filename: imageFilename(filename, mime),
    }, bytes)
    this.signal.throwIfAborted()
    return media.id
  }

  async uploadSticker(input: ImageUpload) {
    const id = await this.uploadAttachment(input, 'sticker')
    if (!id) return null
    this.signal.throwIfAborted()
    return (await this.client.saveSticker(id)).sticker
  }

  async uploadAttachment(input: ImageUpload, kind?: 'image' | 'sticker') {
    if (!('clipboardId' in input)) {
      const target = kind ?? (videoTypes.includes(input.mimeType) ? 'video' : 'image')
      const bytes = this.receivePart(input, target)
      return bytes && this.sendMedia(bytes, input.filename, input.mimeType, target)
    }
    const image = this.clipboard.get(input.clipboardId)
    if (!image) throw new Error('请重新粘贴图片')
    const { bytes, filename } = image
    const mime_type = imageMime(bytes)
    if (!mime_type) throw new Error('图片格式不支持')
    return this.sendMedia(bytes, filename, mime_type, kind ?? 'image')
  }

  async copyImagePart(part: ImagePart) {
    const bytes = this.receivePart(part, 'clipboard')
    if (!bytes) return null
    await this.writePng(bytes, this.signal)
    return true as const
  }

  discardUpload(id: string) {
    clearTimeout(this.uploads.get(id)?.expiry)
    this.uploads.delete(id)
    return null
  }

  private receivePart({ uploadId, convId, offset, data, final, mimeType, filename }: ImagePart, kind: Upload['kind']) {
    this.signal.throwIfAborted()
    const { allowed, limit, error } = transfers[kind]
    if (!allowed.includes(mimeType) || !uploadId || uploadId.length > 64 || typeof filename !== 'string' ||
        !Number.isSafeInteger(offset) || offset < 0 || typeof final !== 'boolean' ||
        !data || data.length > imageChunk || data.length % 4 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(data)) {
      throw new Error(kind === 'video' ? '无效视频' : '无效图片')
    }
    if (!offset && !this.uploads.has(uploadId)) {
      // A local copy must not take either of the two outgoing attachment slots.
      const local = kind === 'clipboard'
      const active = [...this.uploads.values()].filter(item => (item.kind === 'clipboard') === local)
      if (active.length >= (local ? 1 : 2)) throw new Error('请稍后重试')
      this.uploads.set(uploadId, { kind, convId, mimeType, filename, chunks: [], size: 0 })
    }
    const upload = this.uploads.get(uploadId)
    if (!upload || upload.kind !== kind || upload.convId !== convId || upload.mimeType !== mimeType ||
        upload.filename !== filename || offset !== upload.size) throw new Error('请重新发送附件')
    const bytes = Buffer.from(data, 'base64')
    upload.size += bytes.length
    if (upload.size > limit) {
      this.discardUpload(uploadId)
      throw new Error(error)
    }
    upload.chunks.push(bytes)
    clearTimeout(upload.expiry)
    if (!final) {
      upload.expiry = setTimeout(() => this.discardUpload(uploadId), 90_000).unref()
      return null
    }
    this.uploads.delete(uploadId)
    const media = Buffer.concat(upload.chunks, upload.size)
    upload.chunks.length = 0
    if (kind === 'video') {
      if (videoMime(media) !== mimeType) throw new Error('视频类型不匹配')
    } else if (imageMime(media) !== mimeType) throw new Error('图片类型不匹配')
    return media
  }

  // Normal covers have a durable ID and can renew through /media/{id}/url.
  // For a URL-only card retain its two signed links inside this login. Never
  // accept a remote URL from an image RPC or persist one in the snapshot.
  coverId(card: ExtendCard) {
    if (card.cover_media_id || !card.id || !card.cover_url) return card.cover_media_id
    if (!/^https:\/\//i.test(card.cover_url)) return
    const id = 'cover:' + card.id
    this.covers.delete(id)
    if (this.covers.size >= 256) this.covers.delete(this.covers.keys().next().value!)
    const preview = card.cover_preview_url
    this.covers.set(id, { url: card.cover_url, preview_url: preview && /^https:\/\//i.test(preview) ? preview : undefined })
    return id
  }

  private async image(id: string, variant: MediaVariant, originalUrl?: string): Promise<LoadedImage> {
    const cover = this.covers.get(id)
    if (variant === 'preview' && cover && !cover.preview_url) return this.image(id, 'original', cover.url)
    const key = variantKey(id, variant)
    const cached = this.cache.get(key)
    if (cached) {
      this.cache.delete(key)
      this.cache.set(key, cached)
      return { url: cached, variant }
    }
    let pending = this.pending.get(key)
    if (!pending) {
      pending = this.download(id, variant, originalUrl).finally(() => {
        if (this.pending.get(key) === pending) this.pending.delete(key)
      })
      this.pending.set(key, pending)
    }
    return pending
  }

  private async download(id: string, variant: MediaVariant, signed?: string): Promise<LoadedImage> {
    const cover = this.covers.get(id)
    if (variant === 'preview') {
      const links = cover ?? await this.client.getMediaUrl(id)
      // A pending/legacy media object has no preview. Cache its bytes only
      // under original, so a later message.update can immediately get a preview.
      if (!links.preview_url) {
        this.pending.delete(variantKey(id, variant))
        return this.image(id, 'original', links.url)
      }
      signed = links.preview_url
    } else if (cover) signed = cover.url
    const bytes = signed
      ? await this.client.downloadSignedMedia(signed, imageDownloadLimit)
      : await this.client.downloadMedia(id, imageDownloadLimit)
    this.signal.throwIfAborted()
    const mime = imageMime(bytes)
    if (!mime) throw new Error('图片格式不支持')
    const url = 'data:' + mime + ';base64,' + Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
    while (this.cache.size >= 64 || this.size + url.length > cacheBudget) {
      const oldest = this.cache.keys().next().value!
      this.size -= this.cache.get(oldest)!.length
      this.cache.delete(oldest)
    }
    this.cache.set(variantKey(id, variant), url)
    this.size += url.length
    return { url, variant }
  }

  private releaseVideo() {
    clearTimeout(this.video?.expiry)
    this.video?.controller.abort()
    this.video = undefined
  }

  private async downloadVideo(id: string, variant: MediaVariant, signal: AbortSignal): Promise<LoadedVideo> {
    const links = await this.client.getMediaUrl(id)
    signal.throwIfAborted()
    const preview = variant === 'preview' && links.preview_url
    const bytes = await this.client.downloadSignedMedia(preview || links.url, videoLimit, signal)
    return { bytes, variant: preview ? 'preview' : 'original', mimeType: preview ? links.compressed_mime_type : undefined }
  }

  // Retain one blob transfer per login. A new selection supersedes an
  // abandoned download, including an upgrade still waiting on storage.
  async videoPart(id: string, offset: number, variant: MediaVariant = 'original') {
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('无效视频偏移量')
    this.signal.throwIfAborted()
    const key = variantKey(id, variant)
    if (!offset) {
      this.releaseVideo()
      const controller = new AbortController()
      this.video = { key, controller, transfer: this.downloadVideo(id, variant, controller.signal) }
    }
    const current = this.video
    if (!current || current.key !== key) throw new Error('请重新打开视频')
    try {
      const { bytes, variant: actual, mimeType } = await current.transfer
      this.signal.throwIfAborted()
      if (current !== this.video || offset >= bytes.length) throw new Error('视频读取失败')
      const end = Math.min(offset + 512 * 1024, bytes.length)
      const data = Buffer.from(bytes.buffer, bytes.byteOffset + offset, end - offset).toString('base64')
      clearTimeout(current.expiry)
      if (end === bytes.length) this.video = undefined
      else current.expiry = setTimeout(() => this.releaseVideo(), 30_000).unref()
      return { data, total: bytes.length, variant: actual, mimeType }
    } catch (error) {
      if (current === this.video) this.releaseVideo()
      throw error
    }
  }

  async get(id: string, offset = 0, variant: MediaVariant = 'original') {
    this.signal.throwIfAborted()
    const { url, variant: actual } = await this.image(id, variant)
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= url.length) throw new Error('图片读取失败')
    return { data: url.slice(offset, offset + imageDownloadChunk), total: url.length, variant: actual }
  }
}
