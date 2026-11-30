import { defaultLayout, formatDateTime, LAYOUT_VERSION, NFSE_NAMESPACE, normalizeDocument, type DpsLayout, type Environment } from './dps.js'
import { el, serialize, type XmlElement } from './xml.js'

export type CancellationReason = 'issue_error' | 'service_not_provided' | 'other'

const REASON_CODE: Record<CancellationReason, string> = { issue_error: '1', service_not_provided: '2', other: '9' }

/** Event type code for "Cancelamento de NFS-e". */
export const CANCELLATION_EVENT = '101101'

export interface CancellationInput {
  environment: Environment
  /** Chave de acesso of the NFS-e (50 characters). */
  accessKey: string
  /** CNPJ/CPF of whoever requests the cancellation (normally the provider). */
  authorDocument: string
  reason: CancellationReason
  /** Free-text justification, 15 to 255 characters. */
  justification: string
  at: Date
  appVersion?: string
  utcOffsetMinutes?: number
  layout?: DpsLayout
}

export interface BuiltEvent {
  id: string
  element: XmlElement
  xml: string
}

/** Builds the unsigned pedRegEvento for a cancellation (e101101). */
export function buildCancellation(input: CancellationInput): BuiltEvent {
  if (!/^[0-9]{6}[0-9A-Z]{14}[0-9]{30}$/.test(input.accessKey)) throw new RangeError('accessKey: must be the 50-character NFS-e access key')
  const justification = input.justification.trim()
  if (justification.length < 15 || justification.length > 255) throw new RangeError('justification: must have 15 to 255 characters')
  const author = normalizeDocument(input.authorDocument, input.layout ?? defaultLayout(input.environment), 'authorDocument')

  const id = `PRE${input.accessKey}${CANCELLATION_EVENT}`
  const inf = el(
    'infPedReg',
    [['Id', id]],
    el('tpAmb', undefined, input.environment === 'production' ? '1' : '2'),
    el('verAplic', undefined, input.appVersion ?? 'bcm-nfse-0.1'),
    el('dhEvento', undefined, formatDateTime(input.at, input.utcOffsetMinutes ?? -180)),
    el(author.tag === 'CNPJ' ? 'CNPJAutor' : 'CPFAutor', undefined, author.value),
    el('chNFSe', undefined, input.accessKey),
    el(
      'e101101',
      undefined,
      el('xDesc', undefined, 'Cancelamento de NFS-e'),
      el('cMotivo', undefined, REASON_CODE[input.reason]),
      el('xMotivo', undefined, justification)
    )
  )
  const element = el('pedRegEvento', [['xmlns', NFSE_NAMESPACE], ['versao', LAYOUT_VERSION]], inf)
  return { id, element, xml: serialize(element) }
}
