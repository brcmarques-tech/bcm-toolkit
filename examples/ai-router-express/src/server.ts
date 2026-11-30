import express from 'express'

import { AiError, wrapUntrusted } from '@bcm/ai-router'

import { budget, router, summarizeTicket, usageLog } from './ai.js'

const app = express()
app.use(express.json({ limit: '1mb' }))

app.post('/tickets/summary', async (req, res) => {
  const tenantId = String(req.header('x-tenant-id') ?? 'demo')
  const text = String(req.body?.text ?? '')
  if (!text) return res.status(400).json({ error: 'text is required' })

  try {
    const result = await router.run(summarizeTicket, {
      tenantId,
      messages: [{ role: 'user', content: wrapUntrusted(text) }]
    })
    return res.json({ ...result.data, servedBy: `${result.provider}:${result.model}`, costUsd: result.costUsd })
  } catch (err) {
    if (err instanceof AiError) {
      const status = err.kind === 'budget_exceeded' ? 402 : 503
      return res.status(status).json({ error: err.kind, message: err.message })
    }
    throw err
  }
})

app.get('/ai/health', async (_req, res) => {
  res.json({ circuits: await router.circuitSnapshot(), spend: budget.usage(), calls: usageLog.events.length })
})

app.post('/ai/probe/:provider/:model', async (req, res) => {
  res.json(await router.probe(req.params.provider, req.params.model))
})

const port = Number(process.env.PORT ?? 3000)
app.listen(port, () => console.log(`listening on :${port}`))
