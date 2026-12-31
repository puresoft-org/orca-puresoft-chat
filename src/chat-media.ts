import type { MediaVariant } from './sdk/types.ts'
import { bindLightbox } from './chat-lightbox.ts'
import { bindImageActions } from './chat-image-actions.ts'
import { attachmentName, hasPreview, type DisplayMedia } from './chat-media-mode.ts'
import { imageData, upgradeImage, upgradeVideo, videoData } from './chat-media-data.ts'
import { isVideo, pasteImages, type AddImages, type Attachment } from './chat-attachments.ts'
import { action, element, get, icon, openExternal, toast } from './chat-view.ts'

const { plugin } = window.orca
const preview = get<HTMLDialogElement>('#preview')
const full = get<HTMLImageElement>('#preview img')

let selection = 0
let clearPreview: (() => void) | undefined

function showPreview(image: HTMLImageElement, media: DisplayMedia, saveSticker?: () => Promise<void>) {
  clearPreview?.()
  const item = ++selection
  const current = () => item === selection && preview.open
  const sticker = saveSticker && action('存为表情包', saveSticker, '', 'saveSticker')
  if (sticker) get('#preview .lightbox-actions').append(sticker)
  const width = media.width && media.width > 0 ? media.width + 'px' : ''
  full.style.width = width || (image.dataset.variant === 'preview' ? '100%' : '')
  full.src = image.src
  preview.showModal()
  const unbind = bindLightbox(preview)
  const original = image.dataset.variant === 'original' ? undefined :
    upgradeImage(full, async () => (await imageData(plugin, media.id, 'original', current)).src, current)
  const unbindActions = bindImageActions(preview, attachmentName(media), toast, original)
  clearPreview = () => {
    clearPreview = undefined
    unbind()
    unbindActions()
    sticker?.remove()
    full.removeAttribute('src')
    const notice = preview.querySelector<HTMLElement>('#notice')
    if (notice) notice.hidden = true
  }
}

// close is queued by the browser. An older close must not tear down a
// different image opened in the same frame.
preview.onclose = () => { if (!preview.open) clearPreview?.() }

async function loadImage(mediaId: string, button: HTMLButtonElement,
  variant: MediaVariant = 'preview'): Promise<HTMLImageElement | undefined> {
  const current = () => button.isConnected
  try {
    const data = await imageData(plugin, mediaId, variant, current)
    if (!current()) return
    const image = element('img')
    image.alt = button.classList.contains('photo') ? '聊天图片' : ''
    image.dataset.variant = data.variant
    image.src = data.src
    await image.decode()
    if (current()) return image
  } catch (error) {
    if (!current()) return
    if (variant === 'preview') return loadImage(mediaId, button, 'original')
    throw error
  }
}

// Decode images only when they approach the viewport. Limit concurrent transfers
// so a long scrollback cannot queue dozens of multi-megabyte RPCs at once.
const queue: HTMLButtonElement[] = []
let running = 0
function drain() {
  while (running < 2 && queue.length) {
    const button = queue.shift()!
    if (!button.isConnected) continue
    running++
    const photo = button.classList.contains('photo')
    const click = button.onclick
    button.disabled = true
    if (!button.firstElementChild) button.textContent = photo ? '载入图片…' : '…'
    void loadImage(button.dataset.id!, button).then(image => {
      if (image) button.replaceChildren(image)
    }).catch(() => {
      button.textContent = photo ? '重新加载图片' : '重试'
      button.onclick = () => { button.onclick = click; queue.push(button); drain() }
    }).finally(() => { button.disabled = false; running--; drain() })
  }
}

const enqueue: IntersectionObserverCallback = (entries, observer) => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue
    observer.unobserve(entry.target)
    queue.push(entry.target as HTMLButtonElement)
  }
  drain()
}
const observer = new IntersectionObserver(enqueue, { root: get('#history'), rootMargin: '160px' })
// A full collection can hold 300 animated originals. Release offscreen data
// URLs and skip queued transfers when scrolling quickly through the grid.
const stickers = new IntersectionObserver(entries => {
  for (const entry of entries) {
    const tile = entry.target as HTMLButtonElement
    if (entry.isIntersecting) {
      if (!tile.hasChildNodes()) queue.push(tile)
    } else {
      const pending = queue.indexOf(tile)
      if (pending !== -1) queue.splice(pending, 1)
      if (tile.firstElementChild) {
        tile.replaceChildren()
        tile.disabled = true
      }
    }
  }
  drain()
}, { root: get('#stickerGrid'), rootMargin: '72px' })

export function observeSticker(button: HTMLButtonElement, mediaId: string) {
  button.dataset.id = mediaId
  stickers.observe(button)
}

export function forgetImages(node: HTMLElement) {
  node.querySelectorAll('.photo').forEach(item => observer.unobserve(item))
  node.querySelectorAll('.stickerTile').forEach(item => stickers.unobserve(item))
}

const videoPreview = get<HTMLDialogElement>('#videoPreview')
let clearVideo: (() => void) | undefined
videoPreview.onclose = () => { if (!videoPreview.open) clearVideo?.() }

async function playVideo(media: DisplayMedia) {
  clearVideo?.()
  const video = get<HTMLVideoElement>('#videoPreview video')
  const external = get<HTMLButtonElement>('#videoPreview .external')
  const status = get('#videoPreview [role=status]')
  const controller = new AbortController()
  const { signal } = controller
  const urls: string[] = []
  get('#videoPreview strong').textContent = attachmentName(media)
  get('#videoPreview button[title]').onclick = () => videoPreview.close()
  external.hidden = !window.orca.shell
  external.disabled = true
  function failed() {
    video.hidden = true
    status.textContent = '无法预览此视频，请重试或在外部打开'
  }
  video.onerror = failed
  status.textContent = '正在载入视频…'
  videoPreview.showModal()
  clearVideo = () => {
    clearVideo = undefined
    controller.abort()
    external.onclick = video.onerror = video.oncanplay = video.onloadeddata = video.onloadedmetadata = null
    video.hidden = true
    video.pause()
    video.removeAttribute('src')
    video.load()
    for (const url of urls) URL.revokeObjectURL(url)
  }

  // A fresh signed link is also available for codecs the host cannot play.
  if (window.orca.shell) void plugin.request('chat.getVideoUrl', { mediaId: media.id }).then(link => {
    if (signal.aborted) return
    external.disabled = false
    external.onclick = () => openExternal(link).catch(() => toast('视频链接打开失败'))
  }).catch(() => {})

  function progress(percent: number) {
    status.textContent = '正在载入视频 ' + percent + '%'
  }
  async function loadOriginal() {
    video.oncanplay = null
    video.onerror = failed
    try {
      const { blob } = await videoData(plugin, media, 'original', signal)
      if (signal.aborted || !videoPreview.open) return
      const url = URL.createObjectURL(blob)
      urls.push(url)
      if (video.error) {
        status.textContent = ''
        video.hidden = false
        video.removeAttribute('controlslist')
        video.src = url
      } else upgradeVideo(video, url, signal)
    } catch { if (video.error && !signal.aborted) failed() }
  }
  try {
    const first = await videoData(plugin, media, 'preview', signal, progress)
      .catch(() => videoData(plugin, media, 'original', signal, progress))
    if (signal.aborted || !videoPreview.open) return
    status.textContent = ''
    video.hidden = false
    video.autoplay = true
    if (first.variant === 'preview') {
      video.setAttribute('controlslist', 'nodownload')
      video.oncanplay = video.onerror = loadOriginal
    } else video.removeAttribute('controlslist')
    video.src = URL.createObjectURL(first.blob)
    urls.push(video.src)
  } catch { if (!signal.aborted) failed() }
}

export function attachment(media: DisplayMedia, inline: boolean, save?: () => Promise<void>, preview?: string) {
  const video = media.kind === 'video'
  const name = attachmentName(media)
  // Keep compact mode lazy for older servers and uncompressed large files.
  if (video || (!inline && !hasPreview(media))) {
    const button = action('', async () => {
      const item = ++selection
      if (video) { void playVideo(media); return }
      const image = await loadImage(media.id, button)
      if (item === selection && image && !button.closest('[hidden]') && !document.querySelector('dialog[open]')) {
        showPreview(image, media, save)
      }
    }, 'fileTile')
    button.title = (video ? '播放视频 · ' : '查看大图 · ') + name
    button.setAttribute('aria-label', button.title)
    button.append(icon(video ? 'play' : 'image'), element('span', '', name))
    return button
  }
  const button = element('button', inline ? 'photo' : 'photo compactPhoto', '图片')
  if (preview?.startsWith('data:image/')) {
    const thumb = element('img')
    thumb.src = preview
    thumb.alt = '聊天图片'
    button.replaceChildren(thumb)
  }
  button.dataset.id = media.id
  button.title = '查看大图 · ' + name
  button.disabled = true
  button.onclick = () => showPreview(button.querySelector('img')!, media, save)
  if (media.width && media.height) button.style.aspectRatio = String(Math.max(.75, Math.min(media.width / media.height, 3)))
  observer.observe(button)
  return button
}

export function discardAttachments(items: Attachment[]) {
  for (const item of items) {
    if (item.preview.startsWith('blob:')) URL.revokeObjectURL(item.preview)
  }
  const ids = items.flatMap(item => 'clipboardId' in item ? [item.clipboardId] : [])
  if (ids.length) void plugin.request('chat.discardClipboardImages', { ids }).catch(() => {})
}

export function localPreview(item: Pick<Attachment, 'preview'>, video = false) {
  const tile = element('div', 'attachment')
  if (video) {
    const clip = element('video')
    clip.muted = true
    clip.preload = 'metadata'
    clip.src = item.preview
    clip.setAttribute('aria-label', '待发送视频')
    tile.append(clip, icon('play'))
  } else if (item.preview) {
    const thumb = element('img')
    thumb.src = item.preview
    thumb.alt = '待发送图片'
    thumb.onerror = () => thumb.replaceWith(icon('image'))
    tile.append(thumb)
  } else tile.append(icon('image'))
  return tile
}

export function showAttachments(items: Attachment[], remove: (index: number) => void) {
  const strip = get('#attachments')
  strip.hidden = !items.length
  strip.replaceChildren(...items.map((item, index) => {
    const tile = localPreview(item, isVideo(item))
    if ('file' in item) tile.title = item.file.name
    tile.append(action('移除附件 ' + (index + 1), () => remove(index), '', 'close'))
    return tile
  }))
}

export function bindImages(active: () => boolean, add: AddImages) {
  const picker = get<HTMLInputElement>('#picker')
  const room = get('#room')
  const drop = get('#drop')
  get('#picture').onclick = () => picker.click()
  picker.onchange = () => { add(Array.from(picker.files ?? []), false); picker.value = '' }
  document.addEventListener('paste', event => {
    if (!active() || document.querySelector('dialog[open]') || !(room.contains(event.target as Node) ||
        event.target === document.body || event.target === document.documentElement)) return
    pasteImages(event, add)
  })
  room.ondragover = event => {
    if (event.dataTransfer?.types.includes('Files')) { event.preventDefault(); drop.hidden = false }
  }
  room.ondragleave = event => { if (!room.contains(event.relatedTarget as Node | null)) drop.hidden = true }
  room.ondrop = event => {
    event.preventDefault()
    drop.hidden = true
    add(Array.from(event.dataTransfer?.files ?? []), false)
  }
  return () => { selection++; drop.hidden = true; preview.close(); videoPreview.close() }
}
