import { el, leaf, serialize, type XmlElement } from './xml.js'

export const NFSE_NAMESPACE = 'http://www.sped.fazenda.gov.br/nfse'
export const LAYOUT_VERSION = '1.01'

export type Environment = 'production' | 'homologation'

/**
 * Which official layout to emit. The two environments of the Sistema
 * Nacional currently validate different XSD packages (see schemas/SOURCES.md):
 * - 'production-2026-02': schemas of 2026-02-09, in force in production.
 * - 'rtc-2026-11': schemas of 2026-11-24 in "produção restrita", with the
 *   tax-reform fields (finNFSe, indDest) and alphanumeric CNPJ.
 * By default the layout follows the environment; set it explicitly when
 * the reform layout reaches production.
 */
export type DpsLayout = 'production-2026-02' | 'rtc-2026-11'

export const defaultLayout = (environment: Environment): DpsLayout =>
  environment === 'production' ? 'production-2026-02' : 'rtc-2026-11'

/** Situation under the Simples Nacional regime (opSimpNac). */
export type SimplesNacional =
  | { kind: 'not_opted' }
  | { kind: 'mei' }
  /** `apportionment`: regApTribSN, only needed once a sub-limit was exceeded. */
  | { kind: 'me_epp'; apportionment?: 1 | 2 | 3 }

export type SpecialRegime =
  | 'none'
  | 'cooperative'
  | 'estimate'
  | 'municipal_micro_company'
  | 'notary'
  | 'self_employed_professional'
  | 'professional_partnership'
  | 'other'

export interface NationalAddress {
  /** IBGE municipality code, 7 digits. */
  municipalityCode: string
  /** CEP, 8 digits. */
  postalCode: string
  street: string
  number: string
  complement?: string
  district: string
}

export interface Provider {
  /** CNPJ or CPF of the service provider (the certificate holder, normally). */
  document: string
  /** Inscrição municipal, when the municipality requires it. */
  municipalRegistration?: string
  simplesNacional: SimplesNacional
  specialRegime?: SpecialRegime
  phone?: string
  email?: string
}

export interface Taker {
  document: string
  name: string
  municipalRegistration?: string
  address?: NationalAddress
  phone?: string
  email?: string
}

export type IssTaxation = 'taxable' | 'immune' | 'export' | 'not_levied'
export type IssWithholding = 'not_withheld' | 'withheld_by_taker' | 'withheld_by_intermediary'

/** Approximate tax burden shown on the invoice (Lei 12.741/2012). */
export type TotalTaxes =
  /** indTotTrib = 0: not informed. */
  | { kind: 'not_informed' }
  /** pTotTribSN: Simples Nacional rate, in percent. */
  | { kind: 'simples_nacional'; percent: number }
  /** pTotTrib: federal/state/municipal percentages. */
  | { kind: 'percent'; federal: number; state: number; municipal: number }

export interface DpsInput {
  environment: Environment
  /**
   * Emission time. The Sefin rejects times in the future: pass a moment
   * that has already passed by a few seconds to absorb clock drift.
   */
  issuedAt: Date
  /** Competence date (dCompet). Defaults to the issue date in Brasília time. */
  competence?: Date
  /** DPS series: up to 5 digits. */
  series: string
  /** DPS number: positive integer, unique per provider and series. Never reuse one. */
  number: number | bigint | string
  /** IBGE code of the municipality issuing the NFS-e (usually the provider's). */
  issuingMunicipalityCode: string
  provider: Provider
  taker?: Taker
  service: {
    /** IBGE code of where the service was provided. */
    municipalityCode: string
    /** Código de Tributação Nacional (cTribNac), 6 digits. */
    nationalTaxCode: string
    /** Municipal tax code complement (cTribMun), 3 digits. */
    municipalTaxCode?: string
    /** NBS code, 9 digits. */
    nbsCode?: string
    description: string
    /** Your internal code for the service (cIntContrib). */
    internalCode?: string
  }
  values: {
    serviceCents: number
    issTaxation?: IssTaxation
    issWithholding?: IssWithholding
    /** ISS rate in percent (pAliq), e.g. 2 or 2.5. Omit to let the municipality's parameter apply. */
    issRatePercent?: number
    totalTaxes?: TotalTaxes
  }
  /** Name and version of the issuing software (verAplic). */
  appVersion?: string
  /** UTC offset used for dhEmi and the default competence date. Default -180 (Brasília). */
  utcOffsetMinutes?: number
  /** Defaults to the layout the chosen environment validates today. */
  layout?: DpsLayout
}

export interface BuiltDps {
  /** The infDPS Id: "DPS" + 42 characters. */
  id: string
  layout: DpsLayout
  /** Unsigned DPS element, ready for `signXml`. */
  element: XmlElement
  /** Serialized unsigned DPS, without XML declaration. */
  xml: string
}

const SIMPLES_CODE = { not_opted: '1', mei: '2', me_epp: '3' } as const
const REGIME_CODE: Record<SpecialRegime, string> = {
  none: '0',
  cooperative: '1',
  estimate: '2',
  municipal_micro_company: '3',
  notary: '4',
  self_employed_professional: '5',
  professional_partnership: '6',
  other: '9'
}
const TAXATION_CODE: Record<IssTaxation, string> = { taxable: '1', immune: '2', export: '3', not_levied: '4' }
const WITHHOLDING_CODE: Record<IssWithholding, string> = { not_withheld: '1', withheld_by_taker: '2', withheld_by_intermediary: '3' }

export class DpsValidationError extends RangeError {
  constructor(readonly field: string, message: string) {
    super(`${field}: ${message}`)
    this.name = 'DpsValidationError'
  }
}

function check(condition: boolean, field: string, message: string): asserts condition {
  if (!condition) throw new DpsValidationError(field, message)
}

const digits = (value: string) => value.replace(/\D/g, '')

/**
 * "11.222.333/0001-81" → { tag: 'CNPJ', value: '11222333000181' }.
 * Alphanumeric CNPJs (12 letters/digits + 2 check digits) are accepted by
 * the reform layout only.
 */
export function normalizeDocument(raw: string, layout: DpsLayout, field = 'document'): { tag: 'CPF' | 'CNPJ'; value: string } {
  const value = raw.toUpperCase().replace(/[^0-9A-Z]/g, '')
  if (/^\d{11}$/.test(value)) return { tag: 'CPF', value }
  if (/^\d{14}$/.test(value)) return { tag: 'CNPJ', value }
  if (/^[0-9A-Z]{12}\d{2}$/.test(value)) {
    if (layout === 'rtc-2026-11') return { tag: 'CNPJ', value }
    throw new DpsValidationError(field, 'alphanumeric CNPJ is only accepted by the rtc-2026-11 layout')
  }
  throw new DpsValidationError(field, 'must be a CPF (11 digits) or CNPJ (14 characters)')
}

function documentElement(raw: string, field: string, layout: DpsLayout): XmlElement {
  const doc = normalizeDocument(raw, layout, field)
  return el(doc.tag, undefined, doc.value)
}

/** Cents → "1234.56" as TSDec15V2 expects ("0" for zero, no leading zeros). */
export function formatMoney(cents: number): string {
  if (!Number.isSafeInteger(cents) || cents < 0) throw new RangeError(`invalid amount in cents: ${cents}`)
  if (cents === 0) return '0'
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`
}

/** Percent → "2.50"; `maxIntDigits` follows the XSD type (TSDec1V2 = 1, TSDec2V2 = 2, TSDec3V2 = 3). */
export function formatPercent(value: number, maxIntDigits: number, field: string): string {
  const hundredths = Math.round(value * 100)
  // Checked after rounding: 9.999 would otherwise become "10.00", which a 1-digit field rejects.
  check(Number.isFinite(value) && hundredths >= 0 && hundredths < 10 ** maxIntDigits * 100, field, `must be between 0 and ${10 ** maxIntDigits} (exclusive) after rounding to 2 decimals`)
  if (hundredths === 0) return '0'
  return `${Math.floor(hundredths / 100)}.${String(hundredths % 100).padStart(2, '0')}`
}

function shifted(date: Date, offsetMinutes: number): Date {
  return new Date(date.getTime() + offsetMinutes * 60_000)
}

const pad2 = (n: number) => String(n).padStart(2, '0')

/** "2026-11-30T14:05:09-03:00" */
export function formatDateTime(date: Date, offsetMinutes = -180): string {
  check(offsetMinutes % 60 === 0 && offsetMinutes >= -11 * 60 && offsetMinutes <= 12 * 60, 'utcOffsetMinutes', 'must be a whole hour between -11:00 and +12:00')
  const d = shifted(date, offsetMinutes)
  const sign = offsetMinutes < 0 ? '-' : '+'
  const tz = `${sign}${pad2(Math.abs(offsetMinutes) / 60)}:00`
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}T${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}${tz}`
}

export function formatDate(date: Date, offsetMinutes = -180): string {
  const d = shifted(date, offsetMinutes)
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`
}

/** "DPS" + municipality (7) + inscription type (1 = CPF, 2 = CNPJ) + document (14) + series (5) + number (15). */
export function dpsId(municipalityCode: string, providerDocument: string, series: string, number: string, layout: DpsLayout = 'rtc-2026-11'): string {
  const doc = normalizeDocument(providerDocument, layout, 'provider.document')
  const type = doc.tag === 'CNPJ' ? '2' : '1'
  return `DPS${municipalityCode}${type}${doc.value.padStart(14, '0')}${series.padStart(5, '0')}${number.padStart(15, '0')}`
}

function address(a: NationalAddress, field: string): XmlElement {
  check(/^\d{7}$/.test(a.municipalityCode), `${field}.municipalityCode`, 'must have 7 digits')
  const cep = digits(a.postalCode)
  check(cep.length === 8, `${field}.postalCode`, 'must have 8 digits')
  return el(
    'end',
    undefined,
    el('endNac', undefined, el('cMun', undefined, a.municipalityCode), el('CEP', undefined, cep)),
    el('xLgr', undefined, a.street.trim()),
    el('nro', undefined, a.number.trim()),
    leaf('xCpl', a.complement?.trim()),
    el('xBairro', undefined, a.district.trim())
  )
}

function phone(value: string | undefined, field: string): XmlElement | undefined {
  if (!value) return undefined
  const p = digits(value)
  check(p.length >= 6 && p.length <= 20, field, 'must have 6 to 20 digits')
  return el('fone', undefined, p)
}

/** Builds the unsigned DPS (layout 1.01) from plain data, validating against the schema's constraints. */
export function buildDps(input: DpsInput): BuiltDps {
  const offset = input.utcOffsetMinutes ?? -180
  const layout = input.layout ?? defaultLayout(input.environment)
  const rtc = layout === 'rtc-2026-11'
  const series = String(input.series)
  const number = String(input.number)
  const { provider, taker, service, values } = input

  check(/^([0-9]{1,4}|[0-8][0-9]{4})$/.test(series), 'series', 'must have 1 to 5 digits (max 89999)')
  check(/^[1-9][0-9]{0,14}$/.test(number), 'number', 'must be a positive integer with up to 15 digits')
  check(/^\d{7}$/.test(input.issuingMunicipalityCode), 'issuingMunicipalityCode', 'must have 7 digits')
  check(/^\d{7}$/.test(service.municipalityCode), 'service.municipalityCode', 'must have 7 digits')
  check(/^\d{6}$/.test(service.nationalTaxCode), 'service.nationalTaxCode', 'must have 6 digits')
  check(service.municipalTaxCode === undefined || /^\d{3}$/.test(service.municipalTaxCode), 'service.municipalTaxCode', 'must have 3 digits')
  check(service.nbsCode === undefined || /^\d{9}$/.test(service.nbsCode), 'service.nbsCode', 'must have 9 digits')
  check(service.internalCode === undefined || /^[a-zA-Z0-9]{1,20}$/.test(service.internalCode), 'service.internalCode', 'must be 1-20 letters or digits')
  const description = service.description.trim()
  check(description.length > 0 && description.length <= 2000, 'service.description', 'must have 1 to 2000 characters')
  check(!input.appVersion || input.appVersion.length <= 20, 'appVersion', 'must have up to 20 characters')
  check(taker === undefined || (taker.name.trim().length > 0 && taker.name.length <= 300), 'taker.name', 'must have 1 to 300 characters')
  check(!taker?.email || taker.email.length <= 80, 'taker.email', 'must have up to 80 characters')

  const id = dpsId(input.issuingMunicipalityCode, provider.document, series, number, layout)
  const simples = provider.simplesNacional
  const totalTaxes = values.totalTaxes ?? { kind: 'not_informed' }

  const infDps = el(
    'infDPS',
    [['Id', id]],
    el('tpAmb', undefined, input.environment === 'production' ? '1' : '2'),
    el('dhEmi', undefined, formatDateTime(input.issuedAt, offset)),
    el('verAplic', undefined, input.appVersion ?? 'bcm-nfse-0.1'),
    el('serie', undefined, series),
    el('nDPS', undefined, number),
    el('dCompet', undefined, formatDate(input.competence ?? input.issuedAt, offset)),
    el('tpEmit', undefined, '1'),
    rtc && el('finNFSe', undefined, '0'),
    el('cLocEmi', undefined, input.issuingMunicipalityCode),
    el(
      'prest',
      undefined,
      documentElement(provider.document, 'provider.document', layout),
      leaf('IM', provider.municipalRegistration),
      phone(provider.phone, 'provider.phone'),
      leaf('email', provider.email),
      el(
        'regTrib',
        undefined,
        el('opSimpNac', undefined, SIMPLES_CODE[simples.kind]),
        simples.kind === 'me_epp' && simples.apportionment ? el('regApTribSN', undefined, String(simples.apportionment)) : undefined,
        el('regEspTrib', undefined, REGIME_CODE[provider.specialRegime ?? 'none'])
      )
    ),
    taker &&
      el(
        'toma',
        undefined,
        documentElement(taker.document, 'taker.document', layout),
        leaf('IM', taker.municipalRegistration),
        el('xNome', undefined, taker.name.trim()),
        taker.address && address(taker.address, 'taker.address'),
        phone(taker.phone, 'taker.phone'),
        leaf('email', taker.email)
      ),
    rtc && el('indDest', undefined, '0'),
    el(
      'serv',
      undefined,
      el('locPrest', undefined, el('cLocPrestacao', undefined, service.municipalityCode)),
      el(
        'cServ',
        undefined,
        el('cTribNac', undefined, service.nationalTaxCode),
        leaf('cTribMun', service.municipalTaxCode),
        leaf('cNBS', service.nbsCode),
        leaf('cIntContrib', service.internalCode),
        el('xDescServ', undefined, description)
      )
    ),
    el(
      'valores',
      undefined,
      el('vServPrest', undefined, el('vServ', undefined, formatMoney(values.serviceCents))),
      el(
        'trib',
        undefined,
        el(
          'tribMun',
          undefined,
          el('tribISSQN', undefined, TAXATION_CODE[values.issTaxation ?? 'taxable']),
          el('tpRetISSQN', undefined, WITHHOLDING_CODE[values.issWithholding ?? 'not_withheld']),
          values.issRatePercent === undefined ? undefined : el('pAliq', undefined, formatPercent(values.issRatePercent, 1, 'values.issRatePercent'))
        ),
        el('totTrib', undefined, totalTaxesElement(totalTaxes))
      )
    )
  )

  const element = el('DPS', [['xmlns', NFSE_NAMESPACE], ['versao', LAYOUT_VERSION]], infDps)
  return { id, layout, element, xml: serialize(element) }
}

function totalTaxesElement(t: TotalTaxes): XmlElement {
  switch (t.kind) {
    case 'not_informed':
      return el('indTotTrib', undefined, '0')
    case 'simples_nacional':
      return el('pTotTribSN', undefined, formatPercent(t.percent, 2, 'values.totalTaxes.percent'))
    case 'percent':
      return el(
        'pTotTrib',
        undefined,
        el('pTotTribFed', undefined, formatPercent(t.federal, 3, 'values.totalTaxes.federal')),
        el('pTotTribEst', undefined, formatPercent(t.state, 3, 'values.totalTaxes.state')),
        el('pTotTribMun', undefined, formatPercent(t.municipal, 3, 'values.totalTaxes.municipal'))
      )
  }
}
