# @bcm/crm

The core of a sales CRM as a library. You bring the database and the screens; it brings the rules and the numbers:

- **Configurable pipeline.** Ordered stages with win probabilities. Won and lost are outcomes, not stages, so a deal remembers where it closed.
- **Deals with rules.** A lost deal needs a reason. A closed deal must be reopened before it moves. Values are integer cents.
- **Audit trail.** Every change is an event (stage changed, value changed, won, lost, reopened, note, task done) with who and when. The funnel is computed from it.
- **Optimistic concurrency.** Every deal has a version, so two people editing the same deal get a `ConflictError` instead of silently overwriting each other.
- **Automations.** "When a deal enters *Proposal*, create *Follow up on the proposal* due in 2 days". The task is created once per deal and stage, and automatic tasks close when the deal closes.
- **Metrics.** Weighted forecast per stage, win rate, average days to win, loss reasons, a stage-to-stage funnel, and deals going cold.
- **Daily digest.** Each person's overdue tasks, tasks due today (in their timezone) and stale deals: the morning e-mail or WhatsApp in one call.
- **Spreadsheet import** in two steps, sharing one row classifier:
  - `preview` shows what `run` will do with each row: `new`, `existing` (merged into a contact already in the CRM), `duplicate_in_file` or `invalid` with the reason. Nothing is written.
  - `run` writes contacts (deduplicated by e-mail or phone) and, optionally, a deal per row, including for existing contacts, and lists every skipped row with its reason.
  - The CSV parser copes with real exports: BOM, `;` separators, quotes, line breaks inside cells. Errors point to the row number the user sees in Excel.
- **Pluggable column mapping.** A deterministic pt-BR/English synonym matcher, plus a hook for an LLM or saved templates. Whatever the hook returns is validated, and the gaps are filled by the heuristic. If the hook fails, the import still runs on the heuristic and reports `mapperError`.

No dependencies.

## Usage

```ts
import { Crm, InMemoryCrmStore, forecast, dailyDigest } from '@bcm/crm'

const pipeline = {
  id: 'sales', name: 'Vendas',
  stages: [
    { id: 'lead', name: 'Lead', probability: 0.1 },
    { id: 'meeting', name: 'Reunião', probability: 0.3 },
    { id: 'proposal', name: 'Proposta', probability: 0.6 }
  ]
}

const store = new InMemoryCrmStore()      // implement CrmStore on your database
const crm = new Crm({
  store,
  pipelines: [pipeline],
  automations: { onStageEnter: [{ stageId: 'proposal', title: 'Cobrar retorno da proposta', dueInDays: 2 }] }
})

const { contact } = await crm.upsertContact({ name: 'ana souza', email: 'ANA@example.com', phone: '(11) 91234-5678' })
const deal = await crm.createDeal({ pipelineId: 'sales', title: 'Plano anual', contactId: contact.id, valueCents: 240_000, ownerId: 'u1' })

await crm.moveDeal(deal.id, 'proposal', { actorId: 'u1', expectedVersion: deal.version })
await crm.win(deal.id, { actorId: 'u1' })            // or crm.lose(deal.id, 'Preço')

forecast(pipeline, await store.listDeals())          // { stages: [...], totalCents, weightedCents }
dailyDigest({ tasks: await store.listTasks({ ownerId: 'u1' }), deals: await store.listDeals({ ownerId: 'u1' }), now: new Date() })
// → { overdue, dueToday, stale }
```

### Import with an AI column mapper

```ts
import { ContactImporter } from '@bcm/crm'

const importer = new ContactImporter(crm, { mapper: aiMapper, defaultSource: 'planilha' })
const preview = await importer.preview(csvText)       // mapping + per-row status, nothing written
const report = await importer.run(csvText, { mapping: preview.mapping, createDeals: { pipelineId: 'sales' } })
// { contactsCreated, contactsExisting, dealsCreated, skipped: [{ line: 7, message: 'unreadable value "dez mil"' }] }
```

[`examples/crm-demo`](../../examples/crm-demo) implements `aiMapper` with [`@bcm/ai-router`](../ai-router): a versioned task with a JSON schema, zod validation and prompt-injection fencing around the spreadsheet content. It runs offline with a scripted provider; that is the only path that has been run. With `ANTHROPIC_API_KEY` set it calls Claude instead, which is untested here.

## Storage

`CrmStore` is a small interface (contacts, deals, tasks, events) with an in-memory implementation for tests and prototypes. On a real database:

- `transaction(fn)` must map to a real database transaction: every command (move, win, note…) saves the deal, its event and its automatic tasks together, or nothing.
- `updateDeal` must be a conditional update: `UPDATE deals SET … , version = $v WHERE id = $id AND version = $v - 1`, and throw `ConflictError` when no row changes.
- Put **unique indexes** on the normalised `email` and `phone`. `upsertContact` checks before inserting, but two simultaneous requests can both pass the check; the index makes the second one fail instead of creating a duplicate.
- Events are append-only; never update or delete them.

Any activity bumps the deal's version, notes and completed tasks included, so `expectedVersion` also protects against "someone else touched this deal". Reload and retry on `ConflictError`.

## Design notes

- **Phones** are stored as digits with the country code (`5511912345678`), which is what WhatsApp APIs expect and what makes deduplication reliable.
- **The funnel counts skipped stages as passed.** A deal that jumps from *Lead* to *Proposal* has passed *Meeting*, so conversion rates don't go above 100%.
- **Times are injected** (`now`), and so are ids (`newId`), which keeps every rule deterministic in tests.

## Testing

```console
yarn test
```

The tests cover contacts (normalisation, deduplication), deal rules and the audit trail, transactions (a failed write rolls the whole command back), both layers of concurrency protection, automations (once per stage, closing with the deal), every metric on a scripted scenario (including a deal won, reopened and lost), the digest across a timezone boundary, the CSV parser on a deliberately messy export, mapping validation and fallback, and that the import preview matches what the import does.

## License

MIT
