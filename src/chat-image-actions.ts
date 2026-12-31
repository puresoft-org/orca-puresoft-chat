import { imageDownloadLimit, imageTypes } from './chat-protocol.ts'
import { copyViaWorker } from './chat-upload.ts'

// Isolated frames can block fetch(data:...) through connect-src.
// Decode the worker's base64 locally.
async function original(src: string) {
  if (src.startsWith('blob:')) {
    const blob = await (await fetch(src)).blob()
    if (blob.size && imageTypes.includes(blob.type)) return blob
    throw new Error('无效图片')
  }
  const header = /^data:(image\/\w+);base64,/.exec(src)
  if (!header || !imageTypes.includes(header[1])) throw new Error('无效图片')
  const raw = atob(src.slice(header[0].length))
  const bytes = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
  return new Blob([bytes], { type: header[1] })
}

async function clipboardPng(image: HTMLImageElement, src: string) {
  if (src.startsWith('data:image/png;base64,')) return original(src)
  if ((image.currentSrc || image.src) !== src) {
    image = image.ownerDocument.createElement('img')
    image.src = src
  }
  if (!image.naturalWidth) await image.decode()
  const { naturalWidth: width, naturalHeight: height } = image
  if (!width || !height || width * height > 40_000_000) throw new Error('图片尺寸无效或过大')
  const canvas = image.ownerDocument.createElement('canvas')
  canvas.width = width
  canvas.height = height
  canvas.getContext('2d')!.drawImage(image, 0, 0)
  const png = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'))
  if (!png?.size) throw new Error('无法转换图片')
  return png
}

async function saveOriginal(doc: Document, src: string, name: string) {
  const blob = await original(src)
  const ext = blob.type.slice(6)
  const clean = name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
  const suffix = clean.match(/\.([a-z]+)$/i)?.[1].toLowerCase()
  const suggestedName = suffix === ext || (ext === 'jpeg' && suffix === 'jpg')
    ? clean : (clean.replace(/\.[^.]*$/, '') || 'image') + '.' + ext
  const files = doc.defaultView!.orca.files
  if (files) {
    const result = await files.saveAs({ suggestedName, mimeType: blob.type, data: await blob.arrayBuffer() })
    return result.status === 'saved' ? '图片已保存' : ''
  }
  const link = doc.createElement('a')
  link.download = suggestedName
  link.href = URL.createObjectURL(blob)
  try { link.click() }
  finally { setTimeout(() => URL.revokeObjectURL(link.href), 1000) }
  return '已请求下载图片'
}

function bindImageMenu(dialog: HTMLDialogElement, signal: AbortSignal) {
  const more = dialog.querySelector<HTMLButtonElement>('#imageMore')!
  const menu = dialog.querySelector<HTMLElement>('#imageMenu')!
  const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('button:not([hidden])'))

  function open(index: number) {
    menu.hidden = false
    more.ariaExpanded = 'true'
    items[index].focus()
  }
  function close() {
    if (menu.hidden) return
    menu.hidden = true
    more.ariaExpanded = 'false'
    if (dialog.open && !signal.aborted) more.focus()
  }
  more.addEventListener('click', () => menu.hidden ? open(0) : close(), { signal })
  menu.addEventListener('wheel', event => event.stopPropagation(), { signal })
  // Consume the first outside tap or Escape before the lightbox can close
  // or start a drag. Keep the original trusted click for clipboard writes.
  dialog.addEventListener('pointerdown', event => {
    const target = event.target as Node
    if (menu.hidden || menu.contains(target) || more.contains(target)) return
    event.stopImmediatePropagation()
    close()
  }, { capture: true, signal })
  dialog.addEventListener('cancel', event => {
    if (menu.hidden) return
    event.preventDefault()
    close()
  }, { signal })
  dialog.addEventListener('keydown', event => {
    if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return
    const { key } = event
    const last = items.length - 1
    if (menu.hidden) {
      if (event.target !== more || (key !== 'ArrowDown' && key !== 'ArrowUp')) return
      open(key === 'ArrowDown' ? 0 : last)
    } else {
      const index = items.indexOf(dialog.ownerDocument.activeElement as HTMLButtonElement)
      switch (key) {
        case 'Tab': close(); return
        case 'Escape': close(); break
        case 'ArrowDown': open(index === last ? 0 : index + 1); break
        case 'ArrowUp': open(index <= 0 ? last : index - 1); break
        case 'Home': open(0); break
        case 'End': open(last); break
        default: return
      }
    }
    event.preventDefault()
    event.stopImmediatePropagation()
  }, { capture: true, signal })
  return close
}

export function bindImageActions(dialog: HTMLDialogElement, name: string, toast: (text: string) => void,
  getOriginal?: () => Promise<string>, saveSticker?: () => Promise<void>) {
  const image = dialog.querySelector('img')!
  const copy = dialog.querySelector<HTMLButtonElement>('#copyImage')!
  const save = dialog.querySelector<HTMLButtonElement>('#saveImage')!
  const sticker = dialog.querySelector<HTMLButtonElement>('#saveImageSticker')!
  const doc = dialog.ownerDocument
  const win = doc.defaultView!
  const controller = new AbortController()
  const { signal } = controller
  sticker.hidden = !saveSticker
  const closeMenu = bindImageMenu(dialog, signal)

  async function source() {
    const src = getOriginal ? await getOriginal() : image.src
    signal.throwIfAborted()
    if (!dialog.open) throw new Error()
    return src
  }

  function notify(message: string | void) {
    if (message && dialog.open && !signal.aborted) toast(message)
  }

  async function run(button: HTMLButtonElement, action: () => Promise<string | void>, failure: string) {
    if (!dialog.open || button.ariaDisabled === 'true') return
    closeMenu()
    button.ariaDisabled = 'true'
    try { notify(await action()) }
    catch { notify(failure) }
    finally { if (!signal.aborted) button.ariaDisabled = null }
  }

  async function writeImage(event: Event) {
    const png = await clipboardPng(image, await source())
    if (signal.aborted) return ''
    const clipboard = win.navigator.clipboard
    if (clipboard?.write && win.ClipboardItem) {
      try {
        await clipboard.write([new win.ClipboardItem({ 'image/png': png })])
        return '已复制图片'
      } catch (error) {
        if (!(error instanceof DOMException && ['NotAllowedError', 'SecurityError'].includes(error.name))) throw error
      }
    }
    // Only a user gesture in Orca's desktop guest can use the native writer.
    if (!event.isTrusted || !win.orca.files) return '当前环境无法写入剪贴板，请从「⋯」选择「另存原图」'
    if (png.size > imageDownloadLimit) return '图片过大，无法复制，请从「⋯」选择「另存原图」'
    notify('正在复制图片…')
    await copyViaWorker(win.orca.plugin, png, signal)
    return '已复制图片'
  }

  const copyImage = (event: Event) => run(copy, () => writeImage(event), '无法复制图片，请从「⋯」选择「另存原图」')
  copy.addEventListener('click', copyImage, { signal })
  save.addEventListener('click', () => run(save, async () => saveOriginal(doc, await source(), name), '保存图片失败，请重试'), { signal })
  if (saveSticker) sticker.addEventListener('click', () => run(sticker, saveSticker, '收藏失败，请重试'), { signal })
  doc.addEventListener('keydown', event => {
    if (!dialog.open || event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
        event.altKey || event.shiftKey || event.metaKey === event.ctrlKey || event.key.toLowerCase() !== 'c' ||
        doc.activeElement?.matches('textarea, input, [contenteditable]') || doc.getSelection()?.toString()) return
    event.preventDefault()
    event.stopPropagation()
    if (!event.repeat) void copyImage(event)
  }, { signal })
  return () => {
    controller.abort()
    closeMenu()
    copy.ariaDisabled = save.ariaDisabled = sticker.ariaDisabled = null
  }
}
