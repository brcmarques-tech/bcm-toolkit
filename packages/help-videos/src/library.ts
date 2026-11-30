import { randomUUID } from 'node:crypto'

import { matchRoute, validatePattern } from './context.js'
import type { MetadataFetcher } from './oembed.js'
import { defaultThumbnailUrl, embedUrl, parseVideoUrl, type VideoRef } from './providers.js'

export interface HelpVideo {
  id: string
  ref: VideoRef
  title: string
  description?: string
  /** Route patterns of the screens this video helps with. */
  contexts: string[]
  tags: string[]
  /** Only viewers with one of these roles see it. Empty = everyone. */
  roles: string[]
  /** Manual order within the same specificity (lower first). */
  position: number
  published: boolean
  thumbnailUrl?: string
  durationSeconds?: number
  createdAt: Date
  updatedAt: Date
}

export interface Viewer {
  userId?: string
  roles?: string[]
}

/** What a help panel renders. */
export interface VideoCard {
  id: string
  title: string
  description?: string
  embedUrl: string
  thumbnailUrl?: string
  durationSeconds?: number
  watched: boolean
}

export interface VideoStore {
  insert(video: HelpVideo): Promise<void>
  update(video: HelpVideo): Promise<void>
  get(id: string): Promise<HelpVideo | undefined>
  delete(id: string): Promise<void>
  list(): Promise<HelpVideo[]>
}

/** Who watched what. Used to show "new" badges and hide what someone has already seen. */
export interface WatchStore {
  markWatched(userId: string, videoId: string, at: Date): Promise<void>
  watchedIds(userId: string): Promise<Set<string>>
}

export class InMemoryVideoStore implements VideoStore {
  private readonly videos = new Map<string, HelpVideo>()
  async insert(v: HelpVideo) {
    this.videos.set(v.id, structuredClone(v))
  }
  async update(v: HelpVideo) {
    if (!this.videos.has(v.id)) throw new Error(`video ${v.id} not found`)
    this.videos.set(v.id, structuredClone(v))
  }
  async get(id: string) {
    const v = this.videos.get(id)
    return v && structuredClone(v)
  }
  async delete(id: string) {
    this.videos.delete(id)
  }
  async list() {
    return [...this.videos.values()].map(v => structuredClone(v))
  }
}

export class InMemoryWatchStore implements WatchStore {
  private readonly watched = new Map<string, Set<string>>()
  async markWatched(userId: string, videoId: string) {
    const set = this.watched.get(userId) ?? new Set<string>()
    set.add(videoId)
    this.watched.set(userId, set)
  }
  async watchedIds(userId: string) {
    return new Set(this.watched.get(userId))
  }
}

export interface AddVideoInput {
  /** Any YouTube or Vimeo link, or a bare YouTube id. */
  url: string
  /** Optional when a metadata fetcher is configured: the video's own title is used. */
  title?: string
  description?: string
  contexts: string[]
  tags?: string[]
  roles?: string[]
  position?: number
  published?: boolean
}

export type UpdateVideoInput = Partial<Omit<AddVideoInput, 'url'>> & { url?: string }

/** Case- and accent-insensitive comparison key. */
export const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()

/**
 * The help-video catalogue: admins add links and attach them to screens;
 * each screen asks "which videos for this route and this user?".
 */
export class HelpVideoLibrary {
  private readonly now: () => Date
  private readonly newId: () => string

  constructor(
    private readonly options: {
      store: VideoStore
      watches?: WatchStore
      /** Fills title, thumbnail and duration from the provider (see `oembedFetcher`). */
      metadata?: MetadataFetcher
      now?: () => Date
      newId?: () => string
    }
  ) {
    this.now = options.now ?? (() => new Date())
    this.newId = options.newId ?? randomUUID
  }

  async add(input: AddVideoInput): Promise<HelpVideo> {
    const ref = parseVideoUrl(input.url)
    const contexts = this.contexts(input.contexts)
    // Fetching metadata also proves the video is public and embeddable before anyone sees a broken player.
    const meta = this.options.metadata ? await this.options.metadata(ref) : undefined
    const title = input.title?.trim() || meta?.title
    if (!title) throw new RangeError('title is required when no metadata fetcher is configured')
    const now = this.now()
    const video: HelpVideo = {
      id: this.newId(),
      ref,
      title,
      description: input.description?.trim() || undefined,
      contexts,
      tags: [...new Set((input.tags ?? []).map(t => t.trim()).filter(Boolean))],
      roles: [...new Set(input.roles ?? [])],
      position: input.position ?? 0,
      published: input.published ?? true,
      thumbnailUrl: meta?.thumbnailUrl ?? defaultThumbnailUrl(ref),
      durationSeconds: meta?.durationSeconds,
      createdAt: now,
      updatedAt: now
    }
    await this.options.store.insert(video)
    return video
  }

  async update(id: string, input: UpdateVideoInput): Promise<HelpVideo> {
    const current = await this.options.store.get(id)
    if (!current) throw new RangeError(`video ${id} not found`)
    const ref = input.url ? parseVideoUrl(input.url) : current.ref
    const changedVideo = input.url !== undefined && (ref.provider !== current.ref.provider || ref.id !== current.ref.id)
    const meta = changedVideo && this.options.metadata ? await this.options.metadata(ref) : undefined
    const next: HelpVideo = {
      ...current,
      ref,
      title: input.title?.trim() || (changedVideo && !input.title ? meta?.title ?? current.title : current.title),
      description: input.description === undefined ? current.description : input.description.trim() || undefined,
      contexts: input.contexts ? this.contexts(input.contexts) : current.contexts,
      tags: input.tags ? [...new Set(input.tags.map(t => t.trim()).filter(Boolean))] : current.tags,
      roles: input.roles ? [...new Set(input.roles)] : current.roles,
      position: input.position ?? current.position,
      published: input.published ?? current.published,
      thumbnailUrl: changedVideo ? meta?.thumbnailUrl ?? defaultThumbnailUrl(ref) : current.thumbnailUrl,
      durationSeconds: changedVideo ? meta?.durationSeconds : current.durationSeconds,
      updatedAt: this.now()
    }
    await this.options.store.update(next)
    return next
  }

  async remove(id: string): Promise<void> {
    await this.options.store.delete(id)
  }

  /** Sets `position` from the given order (e.g. after drag-and-drop in the admin). */
  async reorder(ids: string[]): Promise<void> {
    for (const [i, id] of ids.entries()) {
      const v = await this.options.store.get(id)
      if (v && v.position !== i) await this.options.store.update({ ...v, position: i, updatedAt: this.now() })
    }
  }

  /** Videos for a screen: published, visible to the viewer, most specific match first, then manual order. */
  async forRoute(route: string, viewer: Viewer = {}): Promise<VideoCard[]> {
    const scored: Array<{ video: HelpVideo; score: number }> = []
    for (const video of await this.visible(viewer)) {
      const best = Math.max(...video.contexts.map(c => matchRoute(c, route) ?? -1))
      if (best >= 0) scored.push({ video, score: best })
    }
    scored.sort((a, b) => b.score - a.score || a.video.position - b.video.position || a.video.title.localeCompare(b.video.title))
    return this.cards(scored.map(s => s.video), viewer)
  }

  /** Free-text search over title, description and tags, accent-insensitive; every word must match. */
  async search(query: string, viewer: Viewer = {}): Promise<VideoCard[]> {
    const words = fold(query).split(/\s+/).filter(Boolean)
    if (!words.length) return []
    const hits = (await this.visible(viewer)).filter(v => {
      const haystack = fold([v.title, v.description ?? '', ...v.tags].join(' '))
      return words.every(w => haystack.includes(w))
    })
    hits.sort((a, b) => a.position - b.position || a.title.localeCompare(b.title))
    return this.cards(hits, viewer)
  }

  /** How many videos for this screen the viewer hasn't watched yet (for a badge on the help button). */
  async unwatchedCount(route: string, viewer: Viewer): Promise<number> {
    return (await this.forRoute(route, viewer)).filter(c => !c.watched).length
  }

  async markWatched(userId: string, videoId: string): Promise<void> {
    if (!this.options.watches) throw new Error('no WatchStore configured')
    await this.options.watches.markWatched(userId, videoId, this.now())
  }

  private contexts(patterns: string[]): string[] {
    const valid = [...new Set(patterns.map(validatePattern))]
    if (!valid.length) throw new RangeError('a video needs at least one screen (context)')
    return valid
  }

  private async visible(viewer: Viewer): Promise<HelpVideo[]> {
    const roles = new Set(viewer.roles ?? [])
    return (await this.options.store.list()).filter(v => v.published && (v.roles.length === 0 || v.roles.some(r => roles.has(r))))
  }

  private async cards(videos: HelpVideo[], viewer: Viewer): Promise<VideoCard[]> {
    const watched = viewer.userId && this.options.watches ? await this.options.watches.watchedIds(viewer.userId) : new Set<string>()
    return videos.map(v => ({
      id: v.id,
      title: v.title,
      description: v.description,
      embedUrl: embedUrl(v.ref),
      thumbnailUrl: v.thumbnailUrl,
      durationSeconds: v.durationSeconds,
      watched: watched.has(v.id)
    }))
  }
}
