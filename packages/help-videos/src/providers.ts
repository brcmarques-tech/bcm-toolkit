export type VideoProvider = 'youtube' | 'vimeo'

export interface VideoRef {
  provider: VideoProvider
  id: string
  /** Vimeo unlisted-video hash ("h" parameter). */
  hash?: string
  /** Start position taken from the link (?t=1m30s, #t=90, &start=90). */
  startSeconds?: number
}

export class VideoUrlError extends Error {
  constructor(readonly input: string) {
    super(`not a YouTube or Vimeo video link: ${input.slice(0, 200)}`)
    this.name = 'VideoUrlError'
  }
}

const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/
const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtube-nocookie.com', 'www.youtube-nocookie.com'])
const VIMEO_HOSTS = new Set(['vimeo.com', 'www.vimeo.com', 'player.vimeo.com'])

/** "1h2m3s", "90s", "90" → seconds. */
export function parseTimestamp(value: string | null | undefined): number | undefined {
  if (!value) return undefined
  if (/^\d+$/.test(value)) return Number(value)
  const m = value.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/)
  if (!m || !value) return undefined
  const total = Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0)
  return total > 0 ? total : undefined
}

/**
 * Accepts every link people paste in practice: watch, youtu.be, shorts,
 * live, embed and no-cookie URLs, a bare 11-character YouTube id, and
 * Vimeo pages, unlisted links (with their hash) and player URLs.
 */
export function parseVideoUrl(input: string): VideoRef {
  const raw = input.trim()
  if (YOUTUBE_ID.test(raw)) return { provider: 'youtube', id: raw }

  let url: URL
  try {
    url = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`)
  } catch {
    throw new VideoUrlError(input)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new VideoUrlError(input)
  const host = url.hostname.toLowerCase()
  const segments = url.pathname.split('/').filter(Boolean)
  const hashParams = new URLSearchParams(url.hash.replace(/^#/, ''))
  const start = parseTimestamp(url.searchParams.get('t') ?? url.searchParams.get('start') ?? hashParams.get('t'))

  if (host === 'youtu.be') {
    const id = segments[0]
    if (id && YOUTUBE_ID.test(id)) return withStart({ provider: 'youtube', id }, start)
    throw new VideoUrlError(input)
  }
  if (YOUTUBE_HOSTS.has(host)) {
    const v = url.searchParams.get('v')
    const fromPath = ['embed', 'shorts', 'live', 'v'].includes(segments[0] ?? '') ? segments[1] : undefined
    const id = segments[0] === 'watch' ? v : fromPath
    if (id && YOUTUBE_ID.test(id)) return withStart({ provider: 'youtube', id }, start)
    throw new VideoUrlError(input)
  }
  if (VIMEO_HOSTS.has(host)) {
    // vimeo.com/123, vimeo.com/123/abcdef (unlisted), vimeo.com/channels/x/123, player.vimeo.com/video/123?h=abcdef
    const idIndex = segments.findIndex(s => /^\d{5,}$/.test(s))
    if (idIndex === -1) throw new VideoUrlError(input)
    const next = segments[idIndex + 1]
    const hash = url.searchParams.get('h') ?? (next && /^[0-9a-f]{6,}$/i.test(next) ? next : undefined)
    return withStart({ provider: 'vimeo', id: segments[idIndex]!, ...(hash ? { hash } : {}) }, start)
  }
  throw new VideoUrlError(input)
}

function withStart(ref: VideoRef, start: number | undefined): VideoRef {
  return start ? { ...ref, startSeconds: start } : ref
}

/** Canonical page URL (what oEmbed endpoints expect). */
export function watchUrl(ref: VideoRef): string {
  if (ref.provider === 'youtube') return `https://www.youtube.com/watch?v=${ref.id}`
  return ref.hash ? `https://vimeo.com/${ref.id}/${ref.hash}` : `https://vimeo.com/${ref.id}`
}

/**
 * Player URL for an iframe. Uses YouTube's privacy-enhanced domain (no
 * cookies until the viewer presses play) and Vimeo's do-not-track flag,
 * which keeps cookie banners out of your help panel.
 */
export function embedUrl(ref: VideoRef, options: { autoplay?: boolean; startSeconds?: number } = {}): string {
  const start = options.startSeconds ?? ref.startSeconds
  if (ref.provider === 'youtube') {
    const params = new URLSearchParams({ rel: '0' })
    if (start) params.set('start', String(start))
    if (options.autoplay) params.set('autoplay', '1')
    return `https://www.youtube-nocookie.com/embed/${ref.id}?${params}`
  }
  const params = new URLSearchParams({ dnt: '1' })
  if (ref.hash) params.set('h', ref.hash)
  if (options.autoplay) params.set('autoplay', '1')
  return `https://player.vimeo.com/video/${ref.id}?${params}${start ? `#t=${start}s` : ''}`
}

/** YouTube thumbnails have a predictable URL; Vimeo's come from oEmbed. */
export function defaultThumbnailUrl(ref: VideoRef): string | undefined {
  return ref.provider === 'youtube' ? `https://i.ytimg.com/vi/${ref.id}/hqdefault.jpg` : undefined
}
