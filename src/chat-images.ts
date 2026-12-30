import { randomUUID } from 'node:crypto'
import {
  attachmentLimit, checkSticker, imageChunk, imageDownloadChunk, imageDownloadLimit, imageFilename, imageMime, imageTypes,
  stickerLimit, stickerTypes, uploadLimit, videoLimit, videoMime, videoTypes,
  type ClipboardImage, type ImagePart, type ImageUpload,
} from './chat-protocol.ts'
import { readClipboardImages, writeClipboardPng, type ClipboardSource } from './chat-clipboard.ts'
import type { PuresoftUserClient } from './sdk/user.ts'

// Leave space for two concurrent full-size downloads after base64 encoding.
const cacheBudget = 72 * 1024 * 1024
const transfers = {
  image: { allowed: imageTypes, limit: uploadLimit, error: '图片超过 15 MiB' },
  sticker: { allowed: stickerTypes, limit: stickerLimit, error: '表情包不能超过 5 MiB' },
  video: { allowed: videoTypes, limit: videoLimit, error: '视频超过 200 MiB' },
  clipboard: { allowed: ['image/png'], limit: imageDownloadLimit, error: '图片超过 25 MiB' },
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
  private readonly cache = new Map<string, string>()
  private readonly pending = new Map<string, Promise<string>>()
  private size = 0
  private video?: { id: string; bytes: Promise<Uint8Array>; expiry?: NodeJS.Timeout }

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

  private async download(id: string) {
    const bytes = Buffer.from(await this.client.downloadMedia(id, imageDownloadLimit))
    const mime = imageMime(bytes)
    if (!mime) throw new Error('图片格式不支持')
    const url = 'data:' + mime + ';base64,' + bytes.toString('base64')
    while (this.cache.size >= 64 || this.size + url.length > cacheBudget) {
      const oldest = this.cache.keys().next().value!
      this.size -= this.cache.get(oldest)!.length
      this.cache.delete(oldest)
    }
    this.cache.set(id, url)
    this.size += url.length
    return url
  }

  private releaseVideo() {
    clearTimeout(this.video?.expiry)
    this.video = undefined
  }

  // The desktop frame can play blobs, but cannot load a remote video URL. Keep at
  // most one transfer per login and release abandoned previews after a short idle.
  async videoPart(id: string, offset: number) {
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('无效视频偏移量')
    this.signal.throwIfAborted()
    if (!offset && this.video?.id !== id) {
      if (this.video && !this.video.expiry) throw new Error('正在下载另一个视频')
      this.releaseVideo()
      this.video = { id, bytes: this.client.downloadMedia(id, videoLimit) }
    }
    const current = this.video
    if (!current || current.id !== id) throw new Error('请重新打开视频')
    try {
      const bytes = await current.bytes
      this.signal.throwIfAborted()
      if (current !== this.video || offset >= bytes.length) throw new Error('视频读取失败')
      const end = Math.min(offset + 512 * 1024, bytes.length)
      const data = Buffer.from(bytes.buffer, bytes.byteOffset + offset, end - offset).toString('base64')
      clearTimeout(current.expiry)
      if (end === bytes.length) this.video = undefined
      else current.expiry = setTimeout(() => this.releaseVideo(), 30_000).unref()
      return { data, total: bytes.length }
    } catch (error) {
      if (current === this.video) this.releaseVideo()
      throw error
    }
  }

  async get(id: string, offset = 0) {
    let url = this.cache.get(id)
    if (url) {
      this.cache.delete(id)
      this.cache.set(id, url)
    } else {
      if (!this.pending.has(id)) {
        this.pending.set(id, this.download(id).finally(() => this.pending.delete(id)))
      }
      url = await this.pending.get(id)!
    }
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= url.length) throw new Error('图片读取失败')
    return { data: url.slice(offset, offset + imageDownloadChunk), total: url.length }
  }
}
