import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { basename } from 'node:path'
import { promisify } from 'node:util'
import { attachmentLimit, imageMime, uploadLimit } from './chat-protocol.ts'

// No shell or panel-supplied paths. Only file URLs published by Finder and native raster data
// qualify. Tiny ImageIO previews keep even nine images within a single panel response.
export const pasteboardReader = String.raw`
ObjC.import('AppKit')
ObjC.import('ImageIO')
function clipboardImages(board, limit) {
  const rows = []
  function png(rep) { return rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, {}) }
  function base64(data) { return ObjC.unwrap(data.base64EncodedStringWithOptions(0)) }
  function add(source, entry) {
    if (!source) return
    const thumb = $.CGImageSourceCreateThumbnailAtIndex(source, 0, {
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceThumbnailMaxPixelSize: 80
    })
    if (!thumb) return
    entry.preview = base64(png($.NSBitmapImageRep.alloc.initWithCGImage(thumb)))
    if (entry.preview.length <= 65536) rows.push(entry)
  }
  const items = board.pasteboardItems
  let files = false
  for (let i = 0; i < items.count && rows.length < limit; i++) {
    const value = items.objectAtIndex(i).stringForType('public.file-url')
    if (value.isNil()) continue
    files = true
    const url = $.NSURL.URLWithString(value)
    if (!url.isFileURL || !['', 'localhost'].includes(ObjC.unwrap(url.host) || '')) continue
    const path = ObjC.unwrap(url.path)
    if (!/\.(png|jpe?g|webp|gif|heic)$/i.test(path) || rows.some(row => row.path === path)) continue
    const info = $.NSFileManager.defaultManager.attributesOfItemAtPathError(url.path, null)
    if (info.isNil() || ObjC.unwrap(info.fileType) !== 'NSFileTypeRegular' || info.fileSize > ${uploadLimit}) continue
    add($.CGImageSourceCreateWithURL(url, null), { path })
  }
  if (!files) {
    // Some apps offer a still PNG alongside the original animation.
    let data = board.dataForType('com.compuserve.gif')
    if (data.isNil()) data = board.dataForType('org.webmproject.webp')
    if (data.isNil()) data = board.dataForType('public.png')
    if (data.isNil()) data = board.dataForType('public.jpeg')
    if (data.isNil()) {
      const tiff = board.dataForType('public.tiff')
      if (!tiff.isNil()) {
        const bitmap = $.NSBitmapImageRep.imageRepWithData(tiff)
        if (!bitmap.isNil()) data = png(bitmap)
      }
    }
    if (!data.isNil() && data.length && data.length <= ${uploadLimit}) {
      add($.CGImageSourceCreateWithData(data, null), { data: base64(data) })
    }
  }
  return JSON.stringify(rows)
}
`

function buildWindowsClipboardScript(limit: number): string {
  return [
    'Add-Type -AssemblyName System.Windows.Forms',
    'Add-Type -AssemblyName System.Drawing',
    '$rows = New-Object System.Collections.ArrayList',
    'function Make-ThumbBase64([System.Drawing.Image]$img) {',
    '  $scale = [Math]::Min(1.0, 80.0 / [Math]::Max(1, [Math]::Max($img.Width, $img.Height)))',
    '  $w = [Math]::Max(1, [int][Math]::Round($img.Width * $scale))',
    '  $h = [Math]::Max(1, [int][Math]::Round($img.Height * $scale))',
    '  $bmp = [System.Drawing.Bitmap]::new($w, $h)',
    '  try {',
    '    $g = [System.Drawing.Graphics]::FromImage($bmp)',
    '    try {',
    '      $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic',
    '      $g.DrawImage($img, 0, 0, $w, $h)',
    '    } finally { $g.Dispose() }',
    '    $ms = New-Object System.IO.MemoryStream',
    '    try {',
    '      $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)',
    '      return [Convert]::ToBase64String($ms.ToArray())',
    '    } finally { $ms.Dispose() }',
    '  } finally { $bmp.Dispose() }',
    '}',
    'if ([System.Windows.Forms.Clipboard]::ContainsFileDropList()) {',
    '  $seen = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)',
    '  foreach ($p in [System.Windows.Forms.Clipboard]::GetFileDropList()) {',
    `    if ($rows.Count -ge ${limit}) { break }`,
    '    if (-not ($p -match "\\.(png|jpe?g|webp|gif|heic)$")) { continue }',
    '    if ($p -notmatch "^[a-z]:[\\\\/]") { continue }',
    '    if (-not $seen.Add($p)) { continue }',
    '    try {',
    '      $fi = [System.IO.FileInfo]::new($p)',
    `      if (-not $fi.Exists -or $fi.Length -le 0 -or $fi.Length -gt ${uploadLimit}) { continue }`,
    '      if (($fi.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { continue }',
    '      $preview = ""',
    '      try {',
    '        $img = [System.Drawing.Image]::FromFile($p)',
    '        try { $preview = Make-ThumbBase64 $img } finally { $img.Dispose() }',
    '      } catch { $preview = "" }',
    '      if ($preview.Length -le 65536) { [void]$rows.Add(@{ path = $p; preview = $preview }) }',
    '    } catch {}',
    '  }',
    '} elseif ([System.Windows.Forms.Clipboard]::ContainsImage()) {',
    '  $img = [System.Windows.Forms.Clipboard]::GetImage()',
    '  if ($null -ne $img) {',
    '    try {',
    '      $ms = New-Object System.IO.MemoryStream',
    '      try {',
    '        $img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)',
    '        $bytes = $ms.ToArray()',
    `        if ($bytes.Length -gt 0 -and $bytes.Length -le ${uploadLimit}) {`,
    '          $preview = Make-ThumbBase64 $img',
    '          if ($preview.Length -le 65536) {',
    '            [void]$rows.Add(@{ data = [Convert]::ToBase64String($bytes); preview = $preview })',
    '          }',
    '        }',
    '      } finally { $ms.Dispose() }',
    '    } finally { $img.Dispose() }',
    '  }',
    '}',
    '$json = ConvertTo-Json -InputObject @($rows) -Compress -Depth 3',
    '[Console]::Out.Write([Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($json)))',
  ].join('\n')
}

export type ClipboardSource = { bytes: Buffer; filename: string; preview: string }

export const pasteboardWriter = String.raw`
ObjC.import('AppKit')
function writePng(board) {
  const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile
  board.clearContents
  if (!board.setDataForType(data, 'public.png')) throw Error('Clipboard unavailable')
}
`

const windowsWriter = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$stream = [System.IO.MemoryStream]::new()
try {
  [Console]::OpenStandardInput().CopyTo($stream)
  $stream.Position = 0
  $image = [System.Drawing.Image]::FromStream($stream)
  try { [System.Windows.Forms.Clipboard]::SetImage($image) }
  finally { $image.Dispose() }
} finally { $stream.Dispose() }
`

// Only validated PNG bytes go over stdin. Never put image data in arguments or on disk.
export async function writeClipboardPng(bytes: Buffer, signal: AbortSignal) {
  signal.throwIfAborted()
  const mac = process.platform === 'darwin'
  if (!mac && process.platform !== 'win32') throw new Error('不支持写入剪贴板')
  const args = mac
    ? ['-l', 'JavaScript', '-e', pasteboardWriter + '\nwritePng($.NSPasteboard.generalPasteboard)']
    : ['-STA', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden',
      '-EncodedCommand', Buffer.from(windowsWriter, 'utf16le').toString('base64')]
  await new Promise<void>((resolve, reject) => {
    const child = execFile(mac ? '/usr/bin/osascript' : 'powershell.exe', args,
      { signal, timeout: 15000, windowsHide: true }, error => error ? reject(error) : resolve())
    child.stdin!.on('error', reject).end(bytes)
  })
}

async function readFileImage(path: string) {
  if (process.platform === 'win32') {
    const info = await lstat(path)
    if (info.isSymbolicLink() || !info.isFile() || info.size <= 0 || info.size > uploadLimit) return
    const file = await open(path, constants.O_RDONLY)
    try {
      const stat = await file.stat()
      if (stat.isFile() && stat.size > 0 && stat.size <= uploadLimit) return await file.readFile()
    } finally { await file.close() }
    return
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (info.isFile() && info.size > 0 && info.size <= uploadLimit) return await file.readFile()
  } finally { await file.close() }
}

async function readRawClipboardRows(limit: number, signal: AbortSignal): Promise<{ path?: string; data?: string; preview: string }[]> {
  if (process.platform === 'darwin') {
    const script = pasteboardReader + `\nclipboardImages($.NSPasteboard.generalPasteboard, ${limit})`
    const { stdout } = await promisify(execFile)('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], {
      signal, timeout: 15000, maxBuffer: 22 * 1024 * 1024,
    })
    return JSON.parse(stdout)
  }
  if (process.platform === 'win32') {
    const encoded = Buffer.from(buildWindowsClipboardScript(limit), 'utf16le').toString('base64')
    const { stdout } = await promisify(execFile)('powershell.exe', [
      '-STA', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden',
      '-EncodedCommand', encoded,
    ], {
      signal, timeout: 15000, windowsHide: true, maxBuffer: 28 * 1024 * 1024,
    })
    const trimmed = stdout.trim()
    if (!trimmed) return []
    const parsed = JSON.parse(Buffer.from(trimmed, 'base64').toString('utf8'))
    return Array.isArray(parsed) ? parsed : []
  }
  return []
}

export async function readClipboardImages(limit: number, signal: AbortSignal) {
  if ((process.platform !== 'darwin' && process.platform !== 'win32') ||
      !Number.isInteger(limit) || limit < 1 || limit > attachmentLimit) return []
  const rows = await readRawClipboardRows(limit, signal)
  const images: ClipboardSource[] = []
  for (const row of rows) {
    signal.throwIfAborted()
    const bytes = row.path ? await readFileImage(row.path).catch(() => undefined) : Buffer.from(row.data ?? '', 'base64')
    if (!bytes || bytes.length > uploadLimit) continue
    const mime = imageMime(bytes)
    if (!mime) continue
    const filename = row.path ? basename(row.path) : 'clipboard.' + mime.slice(6)
    images.push({ bytes, filename, preview: row.preview ? 'data:image/png;base64,' + row.preview : '' })
  }
  return images
}
