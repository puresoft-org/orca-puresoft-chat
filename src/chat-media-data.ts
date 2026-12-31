import type { PluginBridgeApi } from 'orca/host'
import type { DisplayMedia } from './chat-media-mode.ts'
import type { MediaVariant } from './sdk/types.ts'
import { videoLimit, videoTypes } from './chat-protocol.ts'
import { mediaRequest } from './chat-upload.ts'

export async function imageData(plugin: PluginBridgeApi, mediaId: string, variant: MediaVariant,
  current: () => boolean) {
  let src = ''
  for (;;) {
    if (!current()) throw new DOMException('已关闭预览', 'AbortError')
    const part = await mediaRequest(() =>
      plugin.request('chat.getImageData', { mediaId, variant, offset: src.length }, { timeoutMs: 120000 }))
    if (!part.data || part.total > 36 * 1024 * 1024 || src.length + part.data.length > part.total) throw new Error()
    // Pin an original fallback for every subsequent chunk, even if compression
    // finishes while we are reading the image.
    if (part.variant && part.variant !== variant) {
      if (src || variant === 'original') throw new Error('图片版本已变更')
      variant = 'original'
    }
    src += part.data
    if (src.length === part.total) break
  }
  if (!/^data:image\/(png|gif|jpeg|webp|heic);base64,/.test(src)) throw new Error()
  return { src, variant }
}

// The upgrade and copy/save actions share one original download. Decoding
// must not gate saving a format (e.g. HEIC) the frame cannot display.
export function upgradeImage(image: HTMLImageElement, load: () => Promise<string>, current: () => boolean) {
  let pending: Promise<string> | undefined
  function original() {
    return pending ??= load().catch(error => { pending = undefined; throw error })
  }
  void original().then(async src => {
    if (!current()) return
    const next = image.ownerDocument.createElement('img')
    next.src = src
    await next.decode()
    if (current()) image.src = src
  }).catch(() => { /* Keep the decoded preview on screen. */ })
  return original
}

export async function videoData(plugin: PluginBridgeApi, media: DisplayMedia, variant: MediaVariant,
  signal: AbortSignal, progress?: (percent: number) => void) {
  const chunks: Blob[] = []
  let offset = 0
  for (;;) {
    const part = await mediaRequest(() =>
      plugin.request('chat.getVideoData', { mediaId: media.id, offset, variant }, { timeoutMs: 120000 }), signal)
    if (!part.data || part.total > videoLimit) throw new Error()
    const decoded = atob(part.data)
    const bytes = new Uint8Array(decoded.length)
    for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i)
    chunks.push(new Blob([bytes]))
    offset += bytes.length
    if (offset > part.total) throw new Error()
    if (offset === part.total) {
      const actual = part.variant ?? 'original'
      if (actual === 'preview' && variant === 'original') throw new Error()
      const mime = actual === 'preview' ? part.mimeType || media.compressed_mime_type : media.mime_type
      const type = mime && videoTypes.includes(mime) ? mime : 'video/mp4'
      return { blob: new Blob(chunks, { type }), variant: actual }
    }
    progress?.(Math.floor(100 * offset / part.total))
  }
}

// Probe the original offscreen first. Keep the live element (including native
// fullscreen, volume and mute) and sample playback only at the actual switch.
export function upgradeVideo(video: HTMLVideoElement, original: string, signal: AbortSignal) {
  const preview = video.src
  const probe = video.ownerDocument.createElement('video')
  const discard = () => {
    probe.onloadeddata = probe.onerror = null
    probe.removeAttribute('src')
    probe.load()
  }
  signal.addEventListener('abort', discard, { once: true })
  probe.preload = 'auto'
  probe.onerror = () => { discard(); URL.revokeObjectURL(original) }
  probe.onloadeddata = () => {
    discard()
    if (signal.aborted || video.src !== preview) return
    const { currentTime, paused, ended, playbackRate, onerror } = video
    video.autoplay = false
    function restore(url: string) {
      video.onloadedmetadata = () => {
        video.onloadedmetadata = null
        video.playbackRate = playbackRate
        video.currentTime = Math.min(currentTime, video.duration)
        if (!paused && !ended) void video.play().catch(() => {})
      }
      video.onloadeddata = () => {
        video.onloadeddata = null
        video.onerror = onerror
        if (url === original) {
          video.removeAttribute('controlslist')
          URL.revokeObjectURL(preview)
        }
      }
      video.src = url
    }
    video.onerror = () => {
      video.onerror = onerror
      URL.revokeObjectURL(original)
      restore(preview)
    }
    restore(original)
  }
  probe.src = original
}
