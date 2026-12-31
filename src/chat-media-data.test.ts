import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'orca/testing'
import type { PluginBridgeApi } from 'orca/host'
import { ChatImages } from './chat-images.ts'
import type { PuresoftUserClient } from './sdk/user.ts'
import { imageData, upgradeImage, upgradeVideo, videoData } from './chat-media-data.ts'
import { cardItems, mediaState } from './chat-media-mode.ts'
import type { ExtendCard, MediaObject, Message } from './sdk/types.ts'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

test('a newly ready preview can start while the old fallback is still downloading', async () => {
  const original = deferred<Buffer>()
  let ready = false
  const client = {
    async getMediaUrl() { return { url: 'full', preview_url: ready ? 'small' : undefined } },
    async downloadSignedMedia(url: string) { return url === 'full' ? original.promise : Buffer.from('GIF89asmall') },
  } as unknown as PuresoftUserClient
  const images = new ChatImages(client, new AbortController().signal)
  const pending = images.get('id', 0, 'preview')
  await setImmediate()
  ready = true
  const thumb = images.get('id', 0, 'preview')
  original.resolve(Buffer.from('GIF89afull'))
  assert.equal((await pending).variant, 'original')
  assert.equal((await thumb).variant, 'preview')
  assert.notEqual((await images.get('id')).data, (await images.get('id', 0, 'preview')).data)
})

test('a pending original fallback stays pinned across chunks as the preview becomes ready', async () => {
  const src = 'data:image/png;base64,AAAA'
  const requests: string[] = []
  const plugin = {
    async request(name: string, input: { variant: string; offset: number }) {
      assert.equal(name, 'chat.getImageData')
      requests.push(input.variant)
      return { data: src.slice(input.offset, input.offset + 20), total: src.length, variant: 'original' }
    },
  } as PluginBridgeApi
  assert.deepEqual(await imageData(plugin, 'id', 'preview', () => true), { src, variant: 'original' })
  assert.deepEqual(requests, ['preview', 'original'])
  await assert.rejects(imageData(plugin, 'id', 'original', () => false), { name: 'AbortError' })
  assert.equal(requests.length, 2)
})

test('a mismatched worker response cannot silently substitute preview bytes for an original', async () => {
  const plugin = {
    async request() { return { data: 'data:image/png;base64,AAAA', total: 26, variant: 'preview' } },
  } as unknown as PluginBridgeApi
  await assert.rejects(imageData(plugin, 'id', 'original', () => true), /版本已变更/)
})

function displayed(decode: () => Promise<void>) {
  return { src: 'preview', ownerDocument: { createElement: () => ({ decode }) } } as unknown as HTMLImageElement
}

test('lightbox swaps in place only after decoding and shares the original with early actions', async () => {
  const download = deferred<string>()
  const decode = deferred<void>()
  const image = displayed(() => decode.promise)
  let loads = 0
  const getOriginal = upgradeImage(image, () => { loads++; return download.promise }, () => true)
  assert.equal(image.src, 'preview')
  const action = getOriginal()
  download.resolve('original')
  assert.equal(await action, 'original')
  assert.equal(loads, 1)
  assert.equal(image.src, 'preview')
  decode.resolve()
  await setImmediate()
  assert.equal(image.src, 'original')
})

test('changing items while downloading or decoding prevents late lightbox overwrites', async () => {
  for (const duringDecode of [false, true]) {
    const download = deferred<string>()
    const decode = deferred<void>()
    const image = displayed(() => decode.promise)
    let selected = 1
    upgradeImage(image, () => download.promise, () => selected === 1)
    if (duringDecode) { download.resolve('first'); await setImmediate() }
    selected++
    image.src = 'second'
    download.resolve('first')
    decode.resolve()
    await setImmediate()
    assert.equal(image.src, 'second')
  }
})

test('an original download or decode failure leaves the preview intact and saving can retry', async () => {
  let first = true
  const image = displayed(async () => { throw Error('unsupported format') })
  const retry = upgradeImage(image, async () => {
    if (first) { first = false; throw Error('offline') }
    return 'original'
  }, () => true)
  await setImmediate()
  assert.equal(image.src, 'preview')
  assert.equal(await retry(), 'original')
  upgradeImage(image, retry, () => true)
  await setImmediate()
  assert.equal(image.src, 'preview')
})

test('card covers and albums follow durable IDs without duplicates or reloads on signature rotation', () => {
  const card: ExtendCard = {
    id: 'card', kind: 'social_link', platform: 'xiaohongshu', status: 'ready',
    cover_media_id: 'first', media_ids: ['first', 'second'],
    media: [{ id: 'second', kind: 'image', preview_url: 'preview' } as MediaObject],
  }
  const state = () => mediaState({ media: [], extend: { cards: [card] } } as unknown as Message)
  const before = state()
  card.cover_preview_url = 'signed'
  const after = state()
  assert.notEqual(before, after)
  card.cover_preview_url = 'new signature'
  assert.equal(after, state())
  assert.deepEqual(cardItems(card).map(item => item.media.id), ['first', 'second'])
  card.content_type = 'video'
  card.media_ids = ['video']
  assert.deepEqual(cardItems(card).map(item => item.media.kind), ['image', 'video'])
})

test('video chunks retain their selected version and compressed MIME for the entire transfer', async () => {
  const media = { id: 'id', kind: 'video', mime_type: 'video/quicktime', filename: 'v.mov' } as const
  const plugin = {
    async request(name: string, input: { variant: string; offset: number }) {
      assert.equal(name, 'chat.getVideoData')
      assert.equal(input.variant, 'preview')
      return { data: input.offset ? 'BAU=' : 'AQID', total: 5, variant: 'preview', mimeType: 'video/mp4' }
    },
  } as PluginBridgeApi
  const result = await videoData(plugin, media, 'preview', new AbortController().signal)
  assert.equal(result.variant, 'preview')
  assert.equal(result.blob.type, 'video/mp4')
  assert.deepEqual([...new Uint8Array(await result.blob.arrayBuffer())], [1, 2, 3, 4, 5])
})

function player(paused: boolean) {
  const probe = { removeAttribute() {}, load() {} } as unknown as HTMLVideoElement
  let plays = 0
  const video = {
    src: 'preview', currentTime: 8, duration: 60, paused, muted: true, playbackRate: 1.5,
    ownerDocument: { createElement: () => probe }, async play() { plays++ }, removeAttribute() {},
  } as unknown as HTMLVideoElement
  const controller = new AbortController()
  upgradeVideo(video, 'original', controller.signal)
  return { video, probe, controller, plays: () => plays }
}

test('video swap samples the latest seek, rate, mute and paused state on the same player', () => {
  for (const paused of [true, false]) {
    const { video, probe, plays } = player(paused)
    assert.equal(video.src, 'preview')
    video.currentTime = 19
    probe.onloadeddata!(new Event('loadeddata'))
    assert.equal(video.src, 'original')
    video.currentTime = 0
    video.playbackRate = 1
    video.onloadedmetadata!(new Event('loadedmetadata'))
    assert.deepEqual([video.currentTime, video.playbackRate, video.muted], [19, 1.5, true])
    assert.equal(plays(), paused ? 0 : 1)
  }
})

test('closed, changed or unsupported videos never replace the active player', () => {
  for (const reason of ['close', 'change', 'error']) {
    const { video, probe, controller } = player(false)
    if (reason === 'close') controller.abort()
    if (reason === 'change') video.src = 'next'
    if (reason === 'error') probe.onerror!(new Event('error'))
    probe.onloadeddata?.(new Event('loadeddata'))
    assert.equal(video.src, reason === 'change' ? 'next' : 'preview')
  }
})
