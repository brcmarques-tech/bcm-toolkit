import { describe, expect, it } from 'vitest'

import {
  embedUrl,
  HelpVideoLibrary,
  InMemoryVideoStore,
  InMemoryWatchStore,
  matchRoute,
  oembedFetcher,
  parseTimestamp,
  parseVideoUrl,
  validatePattern,
  VideoMetadataError,
  VideoUrlError,
  type MetadataFetcher
} from '../src/index.js'

const ID = 'dQw4w9WgXcQ'

describe('parseVideoUrl', () => {
  it.each([
    [ID, { provider: 'youtube', id: ID }],
    [`https://www.youtube.com/watch?v=${ID}`, { provider: 'youtube', id: ID }],
    [`youtube.com/watch?v=${ID}&list=PL123&index=2`, { provider: 'youtube', id: ID }],
    [`https://m.youtube.com/watch?v=${ID}`, { provider: 'youtube', id: ID }],
    [`https://youtu.be/${ID}?si=abc&t=90`, { provider: 'youtube', id: ID, startSeconds: 90 }],
    [`https://www.youtube.com/shorts/${ID}`, { provider: 'youtube', id: ID }],
    [`https://www.youtube.com/live/${ID}?feature=share`, { provider: 'youtube', id: ID }],
    [`https://www.youtube-nocookie.com/embed/${ID}?start=75`, { provider: 'youtube', id: ID, startSeconds: 75 }],
    [`https://www.youtube.com/watch?v=${ID}&t=1m30s`, { provider: 'youtube', id: ID, startSeconds: 90 }],
    ['https://vimeo.com/76979871', { provider: 'vimeo', id: '76979871' }],
    ['https://vimeo.com/76979871/8272103f6e', { provider: 'vimeo', id: '76979871', hash: '8272103f6e' }],
    ['https://player.vimeo.com/video/76979871?h=8272103f6e#t=30', { provider: 'vimeo', id: '76979871', hash: '8272103f6e', startSeconds: 30 }],
    ['https://vimeo.com/channels/staffpicks/76979871', { provider: 'vimeo', id: '76979871' }]
  ])('%s', (input, expected) => {
    expect(parseVideoUrl(input)).toEqual(expected)
  })

  it.each(['', 'https://example.com/watch?v=dQw4w9WgXcQ', 'https://www.youtube.com/watch?v=short', 'https://youtu.be/', 'javascript:alert(1)', 'https://vimeo.com/about', 'ftp://youtu.be/dQw4w9WgXcQ'])(
    'rejects %j',
    input => {
      expect(() => parseVideoUrl(input)).toThrow(VideoUrlError)
    }
  )

  it('parses timestamps', () => {
    expect([parseTimestamp('1h2m3s'), parseTimestamp('45'), parseTimestamp('2m'), parseTimestamp('abc'), parseTimestamp(null)]).toEqual([3723, 45, 120, undefined, undefined])
  })
})

describe('embedUrl', () => {
  it('uses privacy-friendly players', () => {
    expect(embedUrl({ provider: 'youtube', id: ID, startSeconds: 90 })).toBe(`https://www.youtube-nocookie.com/embed/${ID}?rel=0&start=90`)
    expect(embedUrl({ provider: 'vimeo', id: '76979871', hash: 'abc123' }, { autoplay: true, startSeconds: 5 })).toBe(
      'https://player.vimeo.com/video/76979871?dnt=1&h=abc123&autoplay=1#t=5s'
    )
  })
})

describe('route patterns', () => {
  it('matches exact, parameter and wildcard patterns, case- and slash-insensitive', () => {
    expect(matchRoute('/finance/accounts', '/Finance/Accounts/?tab=2')).toBeDefined()
    expect(matchRoute('/customers/:id', '/customers/42')).toBeDefined()
    expect(matchRoute('/customers/:id', '/customers')).toBeUndefined()
    expect(matchRoute('/finance/*', '/finance/accounts')).toBeDefined()
    expect(matchRoute('/finance/*', '/finance/accounts/7')).toBeUndefined()
    expect(matchRoute('/finance/**', '/finance')).toBeDefined()
    expect(matchRoute('/finance/**', '/finance/accounts/7/edit')).toBeDefined()
    expect(matchRoute('**', '/anything/at/all')).toBeDefined()
    expect(matchRoute('/finance', '/financeiro')).toBeUndefined()
  })

  it('ranks more specific patterns higher', () => {
    const route = '/finance/accounts'
    const scores = ['/finance/accounts', '/finance/:section', '/finance/*', '/finance/**', '**'].map(p => matchRoute(p, route)!)
    expect([...scores].sort((a, b) => b - a)).toEqual(scores)
  })

  it('rejects malformed patterns', () => {
    expect(() => validatePattern('/a/**/b')).toThrow(RangeError)
    expect(() => validatePattern('/a/b*')).toThrow(RangeError)
    expect(validatePattern('Finance/Accounts/')).toBe('/finance/accounts')
  })
})

describe('oembedFetcher', () => {
  const respond = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch

  it('calls the right endpoint and maps the fields', async () => {
    let called = ''
    const fetcher = oembedFetcher({
      fetch: (async (url: string) => {
        called = url
        return new Response(JSON.stringify({ title: 'Como lançar uma despesa', author_name: 'Canal', thumbnail_url: 'https://i.vimeocdn.com/x.jpg', duration: 184 }))
      }) as unknown as typeof fetch
    })
    const meta = await fetcher({ provider: 'vimeo', id: '76979871', hash: 'abc123' })
    expect(called).toBe(`https://vimeo.com/api/oembed.json?url=${encodeURIComponent('https://vimeo.com/76979871/abc123')}`)
    expect(meta).toEqual({ title: 'Como lançar uma despesa', authorName: 'Canal', thumbnailUrl: 'https://i.vimeocdn.com/x.jpg', durationSeconds: 184 })
  })

  it.each([401, 403, 404])('treats HTTP %i as a private or removed video', async status => {
    await expect(oembedFetcher({ fetch: respond(status, {}) })({ provider: 'youtube', id: ID })).rejects.toMatchObject({ kind: 'unavailable' })
  })

  it('treats outages as retryable', async () => {
    await expect(oembedFetcher({ fetch: respond(503, {}) })({ provider: 'youtube', id: ID })).rejects.toMatchObject({ kind: 'network' })
    const down = (async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof fetch
    await expect(oembedFetcher({ fetch: down })({ provider: 'youtube', id: ID })).rejects.toBeInstanceOf(VideoMetadataError)
  })
})

describe('HelpVideoLibrary', () => {
  const metadata: MetadataFetcher = async ref => ({ title: `Video ${ref.id}`, thumbnailUrl: `https://thumbs/${ref.id}.jpg`, durationSeconds: 60 })

  function setup() {
    let seq = 0
    const library = new HelpVideoLibrary({
      store: new InMemoryVideoStore(),
      watches: new InMemoryWatchStore(),
      metadata,
      newId: () => `v${++seq}`,
      now: () => new Date('2026-12-01T12:00:00Z')
    })
    return library
  }

  it('fills the title and thumbnail from the provider when not given', async () => {
    const video = await setup().add({ url: `https://youtu.be/${ID}`, contexts: ['/finance/**'] })
    expect(video).toMatchObject({ title: `Video ${ID}`, thumbnailUrl: `https://thumbs/${ID}.jpg`, durationSeconds: 60, published: true })
  })

  it('shows the most specific videos first, then the manual order, and hides drafts and other roles', async () => {
    const lib = setup()
    await lib.add({ url: 'https://vimeo.com/11111111', title: 'Visão geral do financeiro', contexts: ['/finance/**'] })
    await lib.add({ url: 'https://vimeo.com/22222222', title: 'Contas a pagar', contexts: ['/finance/payables'], position: 2 })
    await lib.add({ url: 'https://vimeo.com/33333333', title: 'Importar extrato', contexts: ['/finance/payables'], position: 1 })
    await lib.add({ url: 'https://vimeo.com/44444444', title: 'Rascunho', contexts: ['/finance/payables'], published: false })
    await lib.add({ url: 'https://vimeo.com/55555555', title: 'Só para gestores', contexts: ['/finance/payables'], roles: ['manager'] })

    const staff = await lib.forRoute('/finance/payables?page=2', { roles: ['staff'] })
    expect(staff.map(v => v.title)).toEqual(['Importar extrato', 'Contas a pagar', 'Visão geral do financeiro'])
    const manager = await lib.forRoute('/finance/payables', { roles: ['manager'] })
    expect(manager.map(v => v.title)).toContain('Só para gestores')
    expect(await lib.forRoute('/customers')).toEqual([])
  })

  it('searches ignoring accents and case, every word must match', async () => {
    const lib = setup()
    await lib.add({ url: 'https://vimeo.com/11111111', title: 'Emissão de nota fiscal', tags: ['NFS-e'], contexts: ['**'] })
    await lib.add({ url: 'https://vimeo.com/22222222', title: 'Cadastro de clientes', contexts: ['**'] })
    expect((await lib.search('EMISSAO nota')).map(v => v.title)).toEqual(['Emissão de nota fiscal'])
    expect((await lib.search('nfs-e')).map(v => v.title)).toEqual(['Emissão de nota fiscal'])
    expect(await lib.search('nota clientes')).toEqual([])
    expect(await lib.search('   ')).toEqual([])
  })

  it('tracks what each user watched for "new" badges', async () => {
    const lib = setup()
    const a = await lib.add({ url: 'https://vimeo.com/11111111', title: 'A', contexts: ['/home'] })
    await lib.add({ url: 'https://vimeo.com/22222222', title: 'B', contexts: ['/home'] })
    await lib.markWatched('u1', a.id)
    expect(await lib.unwatchedCount('/home', { userId: 'u1' })).toBe(1)
    expect(await lib.unwatchedCount('/home', { userId: 'u2' })).toBe(2)
    expect((await lib.forRoute('/home', { userId: 'u1' })).find(c => c.id === a.id)?.watched).toBe(true)
  })

  it('refreshes metadata only when the link points to another video', async () => {
    const lib = setup()
    const v = await lib.add({ url: 'https://vimeo.com/11111111', title: 'Título manual', contexts: ['/home'] })
    const sameVideo = await lib.update(v.id, { url: 'https://vimeo.com/11111111#t=30', contexts: ['/home', '/dashboard'] })
    expect(sameVideo).toMatchObject({ title: 'Título manual', contexts: ['/home', '/dashboard'] })
    const other = await lib.update(v.id, { url: 'https://vimeo.com/99999999' })
    expect(other).toMatchObject({ title: 'Video 99999999', thumbnailUrl: 'https://thumbs/99999999.jpg' })
  })

  it('reorders and validates input', async () => {
    const lib = setup()
    const a = await lib.add({ url: 'https://vimeo.com/11111111', title: 'A', contexts: ['/x'] })
    const b = await lib.add({ url: 'https://vimeo.com/22222222', title: 'B', contexts: ['/x'] })
    await lib.reorder([b.id, a.id])
    expect((await lib.forRoute('/x')).map(v => v.title)).toEqual(['B', 'A'])
    await expect(lib.add({ url: 'https://vimeo.com/33333333', title: 'C', contexts: [] })).rejects.toThrow(/at least one screen/)
    await expect(new HelpVideoLibrary({ store: new InMemoryVideoStore() }).add({ url: ID, contexts: ['/x'] })).rejects.toThrow(/title is required/)
  })
})
