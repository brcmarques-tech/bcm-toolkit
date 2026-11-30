import { InvalidOutputError } from '../errors.js'
import type { Attachment, TokenUsage } from '../types.js'

export function parseJsonOutput(text: string, provider: string, usage: TokenUsage): unknown {
  // Some models wrap JSON in a markdown fence even in JSON mode.
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
  try {
    return JSON.parse(trimmed)
  } catch (err) {
    throw new InvalidOutputError(`[${provider}] response is not valid JSON`, { cause: err, usage })
  }
}

export function textAttachmentBody(a: Extract<Attachment, { type: 'text' }>): string {
  return a.label ? `${a.label}:\n${a.text}` : a.text
}

/** Index of the message attachments are added to: the last user turn. */
export function lastUserIndex(messages: { role: string }[]): number {
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i]!.role === 'user') return i
  return -1
}
