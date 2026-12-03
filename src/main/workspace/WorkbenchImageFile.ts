import { AppError } from '@velaros-ai/velaros/core/error'

import type { WorkbenchImagePreview } from '@shared/contracts/workbench'
import {
  resolveWorkbenchImageMediaType,
  type WorkbenchImageMediaType,
} from '@shared/workbenchImage'

import { workbenchMainText } from '../i18n/workbenchMainMessages'

export const WorkbenchImageReadMaxBytes = 10 * 1024 * 1024
const SvgProbeMaxBytes = 64 * 1024
const PngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

export function requireWorkbenchImageMediaType(path: string): WorkbenchImageMediaType {
  const mediaType = resolveWorkbenchImageMediaType(path)
  if (!mediaType) throw new AppError('VALIDATION', workbenchMainText('files.imageUnsupported'))
  return mediaType
}

export function workbenchImageTooLarge(limit: number): AppError {
  const label =
    limit < 1024
      ? `${limit} B`
      : limit < 1024 * 1024
        ? `${Math.round(limit / 1024)} KiB`
        : `${Math.round(limit / (1024 * 1024))} MiB`
  return new AppError('VALIDATION', workbenchMainText('files.imageTooLarge', { limit: label }))
}

export function createWorkbenchImagePreview(
  buffer: Buffer,
  mediaType: WorkbenchImageMediaType
): WorkbenchImagePreview {
  if (!imageFormatMatches[mediaType](buffer))
    throw new AppError('VALIDATION', workbenchMainText('files.imageContentMismatch'))
  return { mediaType, data: Uint8Array.from(buffer) }
}

function matchesSvgFormat(buffer: Buffer): boolean {
  if (buffer.includes(0)) return false

  let source: string
  try {
    const sample = buffer.subarray(0, SvgProbeMaxBytes)
    source = new TextDecoder('utf-8', { fatal: true }).decode(sample, {
      stream: buffer.length > sample.length,
    })
  } catch {
    return false
  }

  source = source.replace(/^\uFEFF/u, '')
  for (let prefixCount = 0; prefixCount < 32; prefixCount += 1) {
    source = source.trimStart()
    if (source.startsWith('<?')) {
      const end = source.indexOf('?>')
      if (end < 0) return false
      source = source.slice(end + 2)
      continue
    }
    if (source.startsWith('<!--')) {
      const end = source.indexOf('-->')
      if (end < 0) return false
      source = source.slice(end + 3)
      continue
    }
    if (/^<!doctype\s+svg(?:\s|>)/iu.test(source)) {
      const end = source.indexOf('>')
      if (end < 0 || source.slice(0, end).includes('[')) return false
      source = source.slice(end + 1)
      continue
    }
    break
  }

  return /^<svg(?:[\s/>])/iu.test(source.trimStart())
}

function matchesPngFormat(buffer: Buffer): boolean {
  if (buffer.length < 45 || !buffer.subarray(0, PngSignature.length).equals(PngSignature))
    return false

  let offset = PngSignature.length
  let hasImageData = false
  let chunkIndex = 0
  while (offset + 12 <= buffer.length) {
    const dataLength = buffer.readUInt32BE(offset)
    if (dataLength > buffer.length - offset - 12) return false
    const chunkType = buffer.toString('ascii', offset + 4, offset + 8)
    if (chunkIndex === 0 && (chunkType !== 'IHDR' || dataLength !== 13)) return false
    if (chunkType === 'IDAT') hasImageData = true

    offset += dataLength + 12
    if (chunkType === 'IEND') return dataLength === 0 && hasImageData && offset === buffer.length
    chunkIndex += 1
  }

  return false
}

function matchesWebpFormat(buffer: Buffer): boolean {
  if (
    buffer.length < 20 ||
    buffer.toString('ascii', 0, 4) !== 'RIFF' ||
    buffer.toString('ascii', 8, 12) !== 'WEBP' ||
    buffer.readUInt32LE(4) + 8 !== buffer.length
  )
    return false

  const chunkType = buffer.toString('ascii', 12, 16)
  if (chunkType !== 'VP8 ' && chunkType !== 'VP8L' && chunkType !== 'VP8X') return false

  const chunkLength = buffer.readUInt32LE(16)
  const paddedChunkLength = chunkLength + (chunkLength % 2)
  return paddedChunkLength <= buffer.length - 20
}

const imageFormatMatches = {
  'image/png': matchesPngFormat,
  'image/svg+xml': matchesSvgFormat,
  'image/webp': matchesWebpFormat,
} satisfies Record<WorkbenchImageMediaType, (buffer: Buffer) => boolean>
