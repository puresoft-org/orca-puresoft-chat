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

export function bindImageActions(dialog: HTMLDialogElement, name: string, toast: (text: string) => void,
  getOriginal?: () => Promise<string>) {
  const image = dialog.querySelector('img')!
  const copy = dialog.querySelector<HTMLButtonElement>('#copyImage')!
  const save = dialog.querySelector<HTMLButtonElement>('#saveImage')!
  const doc = dialog.ownerDocument
  const win = doc.defaultView!
  const controller = new AbortController()
  const { signal } = controller

  async function source() {
    const src = getOriginal ? await getOriginal() : image.src
    signal.throwIfAborted()
    if (!dialog.open) throw new Error()
    return src
  }

  function notify(message: string) {
    if (message && dialog.open && !signal.aborted) toast(message)
  }

  // Disabling the focused button would drop focus out of the dialog and
  // break the existing zoom keys. Keep it focused while the action runs.
  async function run(button: HTMLButtonElement, action: () => Promise<string>, failure: string) {
    if (!dialog.open || button.ariaDisabled === 'true') return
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
    if (!event.isTrusted || !win.orca.files) return '当前环境无法写入剪贴板，请点击「保存」下载原图'
    if (png.size > imageDownloadLimit) return '图片过大，无法复制，请点击「保存」下载原图'
    notify('正在复制图片…')
    await copyViaWorker(win.orca.plugin, png, signal)
    return '已复制图片'
  }

  const copyImage = (event: Event) => run(copy, () => writeImage(event), '无法复制图片，请点击「保存」下载原图')
  copy.addEventListener('click', copyImage, { signal })
  save.addEventListener('click', () => run(save, async () => saveOriginal(doc, await source(), name), '保存图片失败，请重试'), { signal })
  doc.addEventListener('keydown', event => {
    if (!dialog.open || event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey ||
        event.metaKey === event.ctrlKey || event.key.toLowerCase() !== 'c' || doc.getSelection()?.toString()) return
    event.preventDefault()
    event.stopPropagation()
    if (!event.repeat) void copyImage(event)
  }, { signal })
  return () => {
    controller.abort()
    copy.ariaDisabled = save.ariaDisabled = null
  }
}
