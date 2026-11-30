# @bcm/ai-router

A small, framework-agnostic router for LLM calls in production backends.
You describe each AI job once — prompt, output schema, validation and an
ordered list of models — and the router takes care of what usually goes
wrong in production:

- **Fallback chains.** Anthropic down? The same task moves to OpenAI or Gemini without the caller noticing.
- **Retries that make sense.** Timeouts, 429s and 5xx retry on the same model with exponential backoff and jitter. A malformed answer gets one more chance. A truncated answer goes straight to the next model, because repeating it with the same limit would only cut it off again. Auth and payload errors never retry.
- **Circuit breaker** per `provider:model`, with a single half-open trial after the cooldown.
- **Spend limits** per tenant and global, with reservations taken *before* each call so that concurrent requests can't all slip past the same check.
- **Usage accounting.** Every attempt is priced and reported, including failed ones, because the provider still bills for rejected output.
- **Prompt-injection hygiene** for user-supplied files and text.
- **Structured output** through each provider's native JSON-schema mode, validated with your own `parse` function (zod, valibot, class-validator or hand-written).

The core has no runtime dependencies. The provider adapters accept the official SDK clients you already use (`@anthropic-ai/sdk`, `openai`, `@google/genai`), so the package never pins their versions.

## Install

Not published to npm yet. Use it from this monorepo (yarn workspaces), or copy `packages/ai-router/src` into your project: it has no runtime dependencies. Then add whichever SDKs you use:

```console
yarn add @anthropic-ai/sdk openai @google/genai
```

## Quick start

```ts
import Anthropic from '@anthropic-ai/sdk'
import OpenAI from 'openai'
import { z } from 'zod'
import {
  AnthropicProvider, OpenAIProvider, InMemoryBudget,
  createRouter, defineTask, untrustedInputRules
} from '@bcm/ai-router'

const router = createRouter({
  providers: [
    new AnthropicProvider({ client: new Anthropic() }),
    new OpenAIProvider({ client: new OpenAI() })
  ],
  budget: new InMemoryBudget({ perTenantUsd: 5 }),
  pricing: {
    // USD per million tokens: illustrative, keep the real ones in config
    'anthropic:claude-opus-5-5': { input: 4, output: 20, cachedInput: 0.2 },
    'openai:gpt-5.1': { input: 1.25, output: 10 }
  }
})

const Invoice = z.object({ supplier: z.string(), totalCents: z.number().int() })

const extractInvoice = defineTask({
  name: 'extract-invoice',
  version: '3',
  chain: [
    { provider: 'anthropic', model: 'claude-opus-5-5' },
    { provider: 'openai', model: 'gpt-5.1' }
  ],
  system: ['Extract the supplier name and the total in cents.', untrustedInputRules()].join('\n\n'),
  schema: {
    type: 'object',
    properties: { supplier: { type: 'string' }, totalCents: { type: 'integer' } },
    required: ['supplier', 'totalCents'],
    additionalProperties: false
  },
  parse: out => Invoice.parse(out)
})

const { data, provider, costUsd, fallbackFrom } = await router.run(extractInvoice, {
  tenantId: 'acme',
  messages: [{ role: 'user', content: 'Extract the invoice.' }],
  attachments: [{ type: 'pdf', base64: pdfBase64 }]
})
```

## How a call flows

```mermaid
flowchart TD
  A[router.run] --> B{next chain entry}
  B -->|none left| X[ExhaustedError with every failure]
  B --> C{enabled? circuit closed?}
  C -->|no| B
  C -->|yes| D[reserve estimated cost]
  D -->|over limit| Y[BudgetExceededError]
  D --> E[provider.generate with timeout]
  E -->|ok + parse ok| Z[commit cost, record usage, return]
  E -->|transient| F{attempts left?}
  F -->|yes| G[backoff] --> D
  F -->|no| B
  E -->|invalid output| H{first time and not truncated?}
  H -->|yes| D
  H -->|no| B
  E -->|config / input rejected / refused| B
```

| Failure | Same model again? | Counts against the circuit? |
|---|---|---|
| Timeout, network error, 408/409/429/5xx | yes, with backoff | yes |
| Output fails `parse` or isn't valid JSON | once | no |
| Output truncated at the token limit | no | no |
| 401 / 403 / 404 (key or model wrong) | no | yes |
| 400 / 413 / 422 (input too large, schema unsupported) | no | no |
| Model refused | no | no |
| Budget exceeded | stops the whole run | no |

## Plugging in your own infrastructure

Everything stateful sits behind a small async interface with an in-memory default, so you can move it to Redis or your database when you run more than one instance.

| Interface | Default | Replace it when |
|---|---|---|
| `CircuitBreaker` | `InMemoryCircuitBreaker` | you run several instances and want them to share circuit state |
| `BudgetGuard` | none (`unlimitedBudget`); `InMemoryBudget` included | limits must survive restarts or be shared across instances |
| `UsageSink` | no-op; `MemoryUsageSink` included | you want usage in a table, a queue or your metrics system |
| `isProviderEnabled` | everything enabled | you want a kill switch per provider in an admin panel |
| `hooks` | none | you want logs, Sentry or metrics on fallbacks and failures |

```ts
// Persist every attempt with your ORM
const usage: UsageSink = { record: e => db.aiUsage.insert(e) }

// Budget backed by your own billing table
const budget: BudgetGuard = {
  async reserve(tenantId, estimateUsd) {
    const { spent, limit } = await db.aiSpend.forTenant(tenantId)
    if (spent + estimateUsd > limit) throw new BudgetExceededError('Monthly AI limit reached', 'tenant:' + tenantId)
    const hold = await db.aiSpend.hold(tenantId, estimateUsd)
    return { commit: usd => hold.settle(usd), release: () => hold.cancel() }
  }
}
```

**Sizing the reservation.** Before a task has run, the reservation assumes it will use its whole output allowance (`maxOutputTokens`). After the first successful calls it switches to the running average cost for that task and model, so normal traffic isn't blocked by the worst case.

## Prompt injection

Text that comes from end users — spreadsheet cells, PDF text, chat transcripts — should never be able to change what the model does.

```ts
system: [yourInstructions, untrustedInputRules()].join('\n\n'),
messages: [{ role: 'user', content: wrapUntrusted(spreadsheetText) }]
```

`wrapUntrusted` fences the content and strips any copy of the fence tag inside it, so the content can't close the fence early and smuggle instructions after it.

## Health checks

```ts
await router.circuitSnapshot()                     // { 'anthropic:claude-opus-5-5': { state: 'open', ... } }
await router.probe('anthropic', 'claude-opus-5-5') // live ping; closes the circuit if it answers
```

## Provider notes

- **Token limits.** `maxOutputTokens` (default 16,000) also covers hidden reasoning on models that think, so keep it generous. A truncated answer moves on to the next model.
- **Anthropic.** Uses structured outputs (`output_config.format`) and maps `effort` to `output_config.effort`. The system prompt is marked for prompt caching (`cacheSystemPrompt: false` to disable). SDK retries are turned off, because the router owns retrying.
- **OpenAI.** Chat Completions with `response_format: json_schema`. `strictSchema: true` enables strict mode, which requires `additionalProperties: false` and every property listed in `required`. `effort` becomes `reasoning_effort`; turn it off with `sendReasoningEffort: false` for models that don't reason.
- **Gemini.** `responseJsonSchema` with `responseMimeType: application/json`. Thinking tokens are counted as output. `effort` isn't mapped automatically; use `extraConfig` for model-specific thinking settings.
- **Your own provider.** Implement `{ name, generate(request) }` and throw the error classes from this package, or anything with an HTTP `status`, which `classifyProviderError` understands.

## Testing

```console
yarn test
```

The router is tested with a fake clock: fallback order, backoff timing, retry limits, the circuit breaker's half-open behaviour, concurrent budget reservations and billing of rejected output. The adapters are tested against stubbed SDK clients that check the exact request body and how usage is normalised. No test calls a real API. The `examples/` apps compile against the official SDK packages, which proves the real clients plug into the adapters. The request field names were checked against the SDK type definitions (`@anthropic-ai/sdk` 1.14, `openai` 6.49, `@google/genai` 1.52).

## Examples

- [`examples/ai-router-express`](../../examples/ai-router-express): ticket triage endpoint, plus health and probe routes
- [`examples/ai-router-nestjs`](../../examples/ai-router-nestjs): global module, injectable router, expense categorisation

## License

MIT
