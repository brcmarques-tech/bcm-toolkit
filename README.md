# bcm-toolkit

Building blocks for SaaS backends, based on problems I've solved in production and reimplemented
from scratch as standalone, framework-agnostic TypeScript packages. Each package keeps its core free of any web
framework or ORM and talks to your infrastructure (database, cache, queue) through small
interfaces, so it fits an Express API, a NestJS monolith or a serverless function with the same code.

| Package | What it solves | Status |
|---|---|---|
| [`@bcm/ai-router`](packages/ai-router) | LLM calls that survive provider outages: fallback chains across Anthropic, OpenAI and Gemini, retries, circuit breaker, per-tenant spend limits, usage accounting, prompt-injection hygiene | ✅ ready |
| [`@bcm/payments`](packages/payments) | Card and Pix behind one gateway interface (Pagar.me v5 + offline simulator), marketplace split to the cent, payment links you own, idempotent webhooks with a charge state machine | ✅ ready |
| [`@bcm/nfse`](packages/nfse) | Brazilian national service invoice (NFS-e Padrão Nacional): DPS from plain data, XMLDSig with an ICP-Brasil A1 certificate, Sefin Nacional over mutual TLS, safe recovery from timeouts, cancellation, DANFSe | ✅ ready |
| [`@bcm/help-videos`](packages/help-videos) | Contextual help videos: YouTube/Vimeo link parsing, privacy-friendly embeds, oEmbed metadata, videos attached to screens by route pattern, roles, search, watched badges | ✅ ready |
| [`@bcm/whatsapp-inbox`](packages/whatsapp-inbox) | Multi-tenant WhatsApp inbox core on the official Cloud API: signed webhooks, idempotent processing, the 24-hour window, assignment, delivery statuses, quick replies | ✅ ready |
| [`@bcm/delivery`](packages/delivery) | Delivery math: distances, nearest points, ETA ranges, rule-based delivery fees in cents with a breakdown, CEP lookup and geocoding | ✅ ready |
| [`@bcm/coupons`](packages/coupons) | Coupons with exact cents: percent/fixed/free delivery, eligibility rules, per-line allocation, race-free redemption limits | ✅ ready |
| [`@bcm/workflow`](packages/workflow) | Persistent state machines: guards, roles, deadlines that fire on their own, after-commit effects, history, Mermaid diagrams | ✅ ready |
| [`@bcm/scheduling`](packages/scheduling) | Opening hours and appointment slots with real time zones: exceptions, open-now, buffers, notice, capacity | ✅ ready |
| [`@bcm/crm`](packages/crm) | Sales CRM core: configurable pipeline, audit trail, optimistic concurrency, automations, forecast and funnel metrics, daily digest, spreadsheet import with AI-assisted column mapping | ✅ ready |

## Principles

- **Core first.** Business logic is plain TypeScript, and framework adapters are thin wrappers around it.
- **Bring your own storage.** Persistence happens through interfaces with in-memory defaults. Nothing assumes Postgres, Redis or a particular ORM.
- **Official SDKs, injected.** Third-party clients are passed in, so you control their versions and credentials.
- **Tested behaviour, not just code paths.** Failure handling (timeouts, partial failures, concurrency) has explicit tests with a fake clock.

## Development

```console
yarn install
yarn build
yarn typecheck
yarn test
```

The `examples/` folder holds runnable apps that use the built packages against the real SDKs. [`crm-demo`](examples/crm-demo) shows two packages working together: the CRM imports a spreadsheet and asks the AI router to map its columns.

## License

MIT © Bruno Cardoso Marques
