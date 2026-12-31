import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { setImmediate } from 'node:timers/promises'
import type { PluginBridgeApi } from 'orca/host'
import { test } from 'orca/testing'
import { pasteboardWriter } from './chat-clipboard.ts'
import { bindImageActions } from './chat-image-actions.ts'
import { ChatImages } from './chat-images.ts'
import type { ImagePart } from './chat-protocol.ts'
import { copyViaWorker } from './chat-upload.ts'
import type { PuresoftUserClient } from './sdk/user.ts'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAIAAAACUFjqAAAAEklEQVR4nGNoWL0MD2IYlcaGAPMNtaW1v1hDAAAAAElFTkSuQmCC', 'base64')
const source = 'data:image/png;base64,' + png.toString('base64')

function setup(src = source, getOriginal?: () => Promise<string>) {
  const notices: string[] = []
  const writes: Record<string, Blob>[] = []
  const saved: { suggestedName: string; mimeType: string; data: ArrayBuffer }[] = []
  const canvas = {
    width: 0, height: 0, drawn: [] as unknown[], output: new Blob([png], { type: 'image/png' }) as Blob | null,
    getContext: () => ({ drawImage(...args: unknown[]) { canvas.drawn = args } }),
    toBlob(done: BlobCallback, type: string) { assert.equal(type, 'image/png'); done(canvas.output) },
  }
  class Item {
    constructor(readonly parts: Record<string, Blob>) {}
  }
  const win = {
    ClipboardItem: Item,
    navigator: { clipboard: { async write(items: Item[]) { writes.push(...items.map(item => item.parts)) } } },
    orca: { files: { async saveAs(options: typeof saved[number]) { saved.push(options); return { status: 'saved' } } } },
  }
  const doc = Object.assign(new EventTarget(), {
    defaultView: win, selection: '', getSelection() { return this.selection },
    createElement(tag: string) {
      if (tag === 'img') return { ownerDocument: doc, src: '', naturalWidth: 1640, naturalHeight: 984 }
      assert.equal(tag, 'canvas')
      return canvas
    },
  })
  const image = { ownerDocument: doc, src, width: 50, height: 30, naturalWidth: 820, naturalHeight: 492 }
  const copy = new EventTarget(), save = new EventTarget()
  const dialog = {
    open: true, ownerDocument: doc,
    querySelector(key: string) { return key === 'img' ? image : key === '#copyImage' ? copy : save },
  }
  const unbind = bindImageActions(dialog as unknown as HTMLDialogElement, '照片.jpg', text => notices.push(text), getOriginal)
  function press(init: KeyboardEventInit) {
    const event = Object.assign(new Event('keydown', { cancelable: true }), { key: 'c' }, init)
    doc.dispatchEvent(event)
    return event.defaultPrevented
  }
  return { win, doc, image, dialog, canvas, notices, writes, saved, copy, save, press, unbind }
}

test('lightbox copies original PNG bytes once, without canvas or a URL/text item', async () => {
  const { copy, canvas, notices, writes } = setup()
  copy.dispatchEvent(new Event('click'))
  copy.dispatchEvent(new Event('click'))
  await setImmediate()
  assert.deepEqual(notices, ['已复制图片'])
  assert.equal(writes.length, 1)
  assert.deepEqual(Object.keys(writes[0]), ['image/png'])
  const blob = writes[0]['image/png']
  assert.equal(blob.type, 'image/png')
  assert.deepEqual(Buffer.from(await blob.arrayBuffer()), png)
  assert.deepEqual(canvas.drawn, [])
})

test('JPEG, WebP, GIF and blob previews copy a full-resolution PNG independent of preview size', async () => {
  for (const src of ['data:image/jpeg;base64,/9j/', 'data:image/webp;base64,UklGRg==', 'data:image/gif;base64,R0lG', 'blob:local']) {
    const { copy, canvas, image, writes } = setup(src)
    copy.dispatchEvent(new Event('click'))
    await setImmediate()
    assert.deepEqual([canvas.width, canvas.height], [820, 492])
    assert.deepEqual(canvas.drawn, [image, 0, 0])
    assert.equal(writes[0]['image/png'], canvas.output)
  }
})

test('Cmd/Ctrl+C only intercepts the open lightbox without text selection, composition or extra modifiers', async () => {
  const { doc, dialog, press, writes, unbind } = setup()
  for (const key of [{ metaKey: true }, { ctrlKey: true, key: 'C' }]) {
    assert.equal(press(key), true)
    await setImmediate()
  }
  for (const init of [{}, { ctrlKey: true, metaKey: true }, { altKey: true, ctrlKey: true }, { shiftKey: true, metaKey: true },
    { ctrlKey: true, isComposing: true }, { ctrlKey: true, key: 'v' }]) assert.equal(press(init), false)
  doc.selection = '保留选区'
  assert.equal(press({ ctrlKey: true }), false)
  doc.selection = ''
  dialog.open = false
  assert.equal(press({ metaKey: true }), false)
  unbind()
  dialog.open = true
  assert.equal(press({ ctrlKey: true }), false)
  await setImmediate()
  assert.equal(writes.length, 2)
})

test('unavailable or denied clipboard and canvas failures suggest saving, without a false success or leaking errors', async () => {
  for (const failure of ['missing', 'denied', 'conversion']) {
    const { win, copy, canvas, notices, writes } = setup('data:image/jpeg;base64,/9j/')
    if (failure === 'missing') Reflect.deleteProperty(win.navigator, 'clipboard')
    if (failure === 'denied') win.navigator.clipboard.write = async () => { throw new DOMException('private', 'NotAllowedError') }
    if (failure === 'conversion') canvas.output = null
    copy.dispatchEvent(new Event('click'))
    await setImmediate()
    assert.deepEqual(writes, [])
    assert.equal(notices.length, 1)
    assert.match(notices[0], failure === 'conversion' ? /无法复制.*保存/ : /无法写入剪贴板.*保存/)
    assert.doesNotMatch(notices[0], /private/)
  }
})

test('saveAs preserves original JPEG bytes and name and treats cancellation as silent', async () => {
  const { win, save, notices, saved } = setup('data:image/jpeg;base64,/9j/')
  save.dispatchEvent(new Event('click'))
  await setImmediate()
  assert.equal(saved[0].suggestedName, '照片.jpg')
  assert.equal(saved[0].mimeType, 'image/jpeg')
  assert.deepEqual(Buffer.from(saved[0].data), Buffer.from('ffd8ff', 'hex'))
  win.orca.files.saveAs = async () => ({ status: 'cancelled' })
  save.dispatchEvent(new Event('click'))
  await setImmediate()
  assert.deepEqual(notices, ['图片已保存'])
})

test('copy, Cmd/Ctrl+C and save wait for the original even when the preview is still visible', async () => {
  let release!: (value: string) => void
  const original = new Promise<string>(resolve => { release = resolve })
  const { copy, save, press, writes, saved } = setup('data:image/png;base64,AAAA', () => original)
  copy.dispatchEvent(new Event('click'))
  save.dispatchEvent(new Event('click'))
  await setImmediate()
  assert.deepEqual([writes.length, saved.length], [0, 0])
  release(source)
  await setImmediate()
  for (const key of [{ ctrlKey: true }, { metaKey: true }]) {
    assert.ok(press(key))
    await setImmediate()
  }
  assert.equal(writes.length, 3)
  for (const item of writes) assert.deepEqual(Buffer.from(await item['image/png'].arrayBuffer()), png)
  assert.deepEqual(Buffer.from(saved[0].data), png)
  assert.equal(saved[0].suggestedName, '照片.png')
})

test('an early copy decodes the original JPEG into the full-resolution canvas, never the displayed preview', async () => {
  const jpeg = 'data:image/jpeg;base64,/9j/'
  const { copy, canvas, image } = setup(source, async () => jpeg)
  copy.dispatchEvent(new Event('click'))
  await setImmediate()
  assert.deepEqual([canvas.width, canvas.height], [1640, 984])
  assert.notEqual(canvas.drawn[0], image)
  assert.equal((canvas.drawn[0] as HTMLImageElement).src, jpeg)
})

test('failure or closing while waiting never copies or saves a compressed image', async () => {
  for (const closed of [false, true]) {
    const { copy, save, writes, saved, notices, unbind } = setup(source, async () => {
      if (!closed) throw Error('offline')
      return source
    })
    copy.dispatchEvent(new Event('click'))
    save.dispatchEvent(new Event('click'))
    if (closed) unbind()
    await setImmediate()
    assert.deepEqual([writes, saved], [[], []])
    assert.equal(notices.length, closed ? 0 : 2)
  }
})

test('desktop clipboard fallback reassembles local PNG chunks once without uploading or accepting other formats', async () => {
  const { signal } = new AbortController()
  const writes: Buffer[] = []
  const images = new ChatImages({} as PuresoftUserClient, signal, undefined, async bytes => { writes.push(bytes) })
  const parts: ImagePart[] = []
  const plugin = {
    async request(name: string, input: ImagePart) {
      assert.equal(name, 'chat.copyImagePart')
      assert.ok(Buffer.byteLength(JSON.stringify({ name, input })) < 64 * 1024)
      parts.push(input)
      return images.copyImagePart(input)
    },
  } as PluginBridgeApi
  const bytes = Buffer.concat([png, Buffer.alloc(120000)])
  await copyViaWorker(plugin, new Blob([bytes], { type: 'image/png' }), signal)
  assert.ok(parts.length > 1)
  assert.deepEqual(writes, [bytes])
  await assert.rejects(images.copyImagePart(parts.at(-1)!))
  await assert.rejects(images.copyImagePart({ ...parts[0], mimeType: 'image/jpeg' }))
  await assert.rejects(images.copyImagePart({ ...parts[0], final: true, data: '/9j/' }))
  assert.equal(writes.length, 1)
})

test('closing the lightbox discards partial copies and leaves both outgoing attachment slots intact', async () => {
  const preview = new AbortController()
  const session = new AbortController()
  const images = new ChatImages({} as PuresoftUserClient, session.signal, undefined, async () => assert.fail())
  const upload = { offset: 0, data: png.toString('base64'), mimeType: 'image/png', filename: 'photo.png', final: false, convId: 'chat' }
  for (const uploadId of ['a', 'b']) assert.equal(await images.uploadAttachment({ ...upload, uploadId }), null)
  const calls: string[] = []
  const plugin = {
    async request(name: string, part: ImagePart) {
      calls.push(name)
      if (name === 'chat.discardUpload') return images.discardUpload(part.uploadId)
      const result = await images.copyImagePart(part)
      preview.abort()
      return result
    },
  } as PluginBridgeApi
  const blob = new Blob([png, Buffer.alloc(100000)], { type: 'image/png' })
  await assert.rejects(copyViaWorker(plugin, blob, preview.signal), { name: 'AbortError' })
  assert.deepEqual(calls, ['chat.copyImagePart', 'chat.discardUpload'])
  assert.equal(await images.copyImagePart({ ...upload, uploadId: 'c' }), null)
  await assert.rejects(images.uploadAttachment({ ...upload, offset: png.length, final: true, uploadId: 'c' }))
  session.abort()
  await assert.rejects(images.copyImagePart({ ...upload, final: true, uploadId: 'd' }), { name: 'AbortError' })
})

if (process.platform === 'darwin') test('AppKit publishes the PNG to a private pasteboard over stdin', () => {
  const script = pasteboardWriter + `
    const board = $.NSPasteboard.pasteboardWithUniqueName
    try {
      writePng(board)
      ObjC.unwrap(board.dataForType('public.png').base64EncodedStringWithOptions(0))
    } finally { board.releaseGlobally }
  `
  const result = execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], {
    encoding: 'utf8', timeout: 15000, input: png,
  })
  assert.equal(result.trim(), png.toString('base64'))
})
