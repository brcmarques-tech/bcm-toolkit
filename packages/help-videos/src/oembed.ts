import { watchUrl, type VideoRef } from './providers.js'

export interface VideoMetadata {
  title: string
  authorName?: string
  thumbnailUrl?: string
  durationSeconds?: number
}

export class VideoMetadataError extends Error {
  constructor(
    /** unavailable: private, removed or embedding disabled; network: try again later. */
    readonly kind: 'unavailable' | 'network',
    message: string,
    options?: { cause?: unknown }
  ) {
    super(message, options)
    this.name = 'VideoMetadataError'
  }
}

/** Fetches title, author, thumbnail and (Vimeo) duration through the public oEmbed endpoints. No API key needed. */
export type MetadataFetcher = (ref: VideoRef) => Promise<VideoMetadata>

export function oembedFetcher(options: { fetch?: typeof fetch; timeoutMs?: number } = {}): MetadataFetcher {
  const http = options.fetch ?? fetch
  return async ref => {
    const target = encodeURIComponent(watchUrl(ref))
    const endpoint =
      ref.provider === 'youtube'
        ? `https://www.youtube.com/oembed?url=${target}&format=json`
        : `https://vimeo.com/api/oembed.json?url=${target}`

    let res: Response
    try {
      res = await http(endpoint, { signal: AbortSignal.timeout(options.timeoutMs ?? 10_000), headers: { Accept: 'application/json' } })
    } catch (err) {
      throw new VideoMetadataError('network', `could not reach ${ref.provider}: ${(err as Error).message}`, { cause: err })
    }
    // 401/403: private or embedding disabled; 404: removed or wrong id.
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      throw new VideoMetadataError('unavailable', `${ref.provider} video ${ref.id} is private, removed or can't be embedded (HTTP ${res.status})`)
    }
    if (!res.ok) throw new VideoMetadataError('network', `${ref.provider} oEmbed returned HTTP ${res.status}`)

    const data = (await res.json()) as Record<string, unknown>
    if (typeof data.title !== 'string') throw new VideoMetadataError('network', `${ref.provider} oEmbed response has no title`)
    return {
      title: data.title,
      authorName: typeof data.author_name === 'string' ? data.author_name : undefined,
      thumbnailUrl: typeof data.thumbnail_url === 'string' ? data.thumbnail_url : undefined,
      durationSeconds: typeof data.duration === 'number' ? data.duration : undefined
    }
  }
}
