# @bcm/help-videos

Contextual help videos for any web app. Admins paste a YouTube or Vimeo link and pick the screens it helps with; each screen asks which videos apply to this route and this user.

- **Any link people paste.** `watch`, `youtu.be`, Shorts, live, embed, no-cookie, a bare video id, Vimeo pages, unlisted Vimeo links (with their hash) and player URLs. Start times (`?t=1m30s`, `#t=90`) are kept.
- **Privacy-friendly players.** `youtube-nocookie.com` (no cookies until the viewer presses play) and Vimeo's do-not-track flag, so the help panel doesn't trigger cookie banners.
- **Automatic metadata.** Title, thumbnail and duration come from the providers' public oEmbed endpoints, with no API key. Fetching them on save also proves the video is public and embeddable before anyone sees a broken player.
- **Videos attached to screens by route pattern.**
  - Patterns: `/finance/payables` (exact), `/customers/:id` (any value in that segment), `/finance/*` (one level below), `/finance/**` (the section and everything below it), `**` (every screen).
  - The most specific match comes first; ties follow a manual order you can drag and drop.
- **Audience rules.** Restrict a video to roles (e.g. `manager`) or keep it as an unpublished draft.
- **Search** across titles, descriptions and tags, ignoring accents and case.
- **Watched tracking** for "new" badges on the help button: `unwatchedCount(route, viewer)`.

No dependencies; storage goes through two small interfaces.

## Usage

```ts
import { HelpVideoLibrary, InMemoryVideoStore, InMemoryWatchStore, oembedFetcher } from '@bcm/help-videos'

const library = new HelpVideoLibrary({
  store: new InMemoryVideoStore(),          // implement VideoStore on your database
  watches: new InMemoryWatchStore(),        // implement WatchStore on your database
  metadata: oembedFetcher()
})

// Admin screen
await library.add({ url: 'https://youtu.be/dQw4w9WgXcQ?t=42', contexts: ['/finance/**'], tags: ['financeiro'] })
await library.add({ url: 'https://vimeo.com/76979871', title: 'Contas a pagar', contexts: ['/finance/payables'], roles: ['manager'] })

// Any screen
const videos = await library.forRoute(location.pathname, { userId: user.id, roles: user.roles })
// [{ id, title, embedUrl: 'https://www.youtube-nocookie.com/embed/…?rel=0&start=42', thumbnailUrl, durationSeconds, watched }]

const badge = await library.unwatchedCount(location.pathname, { userId: user.id, roles: user.roles })
await library.markWatched(user.id, videos[0].id)
```

Rendering one is a plain iframe:

```tsx
<iframe src={video.embedUrl} title={video.title} allow="autoplay; encrypted-media; picture-in-picture" allowFullScreen loading="lazy" />
```

The building blocks are exported on their own too: `parseVideoUrl`, `embedUrl`, `matchRoute` and `oembedFetcher`.

## Errors

- `VideoUrlError`: the text isn't a YouTube or Vimeo video link (other hosts, channel pages, malformed ids, non-http schemes).
- `VideoMetadataError` has two kinds:
  - `unavailable`: the video is private, removed or can't be embedded. Ask the admin for another link.
  - `network`: the provider couldn't be reached. Try again.

## Testing

```console
yarn test
```

The tests cover link parsing (13 real-world formats and 7 invalid inputs), timestamps, embed URLs, route matching and specificity ordering, oEmbed endpoints and error mapping against a stubbed `fetch`, and the library: metadata filling, ordering, drafts, roles, search, watched badges, updates and reordering. They make no network calls.

## License

MIT
