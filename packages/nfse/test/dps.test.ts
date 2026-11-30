import { DOMParser } from '@xmldom/xmldom'
import { SignedXml } from 'xml-crypto'
import { describe, expect, it } from 'vitest'

import {
  buildCancellation,
  buildDps,
  CertificateError,
  daysUntilExpiry,
  dpsId,
  DpsValidationError,
  formatDateTime,
  formatMoney,
  loadCertificate,
  serialize,
  signXml,
  XML_DECLARATION
} from '../src/index.js'
import { baseInput, libxmlC14n, makeTestPfx, validateAgainstXsd } from './helpers.js'

const fixture = makeTestPfx()
const certificate = loadCertificate(fixture.pfx, fixture.password)

/** Verifies the XMLDSig with xml-crypto (independent implementation), using the certificate we expect. */
function verify(signedXml: string): { ok: boolean; reason?: string } {
  const doc = new DOMParser().parseFromString(signedXml, 'text/xml')
  const signature = doc.getElementsByTagNameNS('http://www.w3.org/2000/09/xmldsig#', 'Signature')[0]!
  const sig = new SignedXml({ publicCert: fixture.certificatePem, getCertFromKeyInfo: () => null })
  sig.loadSignature(signature)
  try {
    return { ok: sig.checkSignature(signedXml) }
  } catch (err) {
    return { ok: false, reason: (err as Error).message }
  }
}

describe('buildDps', () => {
  it('produces a DPS that validates against the official XSD (layout 1.01), before and after signing', async () => {
    const dps = buildDps(baseInput())
    const signed = signXml(dps.element, certificate)

    const unsigned = await validateAgainstXsd(XML_DECLARATION + dps.xml, 'DPS_v1.01.xsd')
    // The schema requires the signature, so the only acceptable complaint unsigned is the missing Signature.
    expect(unsigned.errors.every(e => /Signature/.test(e))).toBe(true)

    const result = await validateAgainstXsd(signed, 'DPS_v1.01.xsd')
    expect(result.errors).toEqual([])
    expect(result.valid).toBe(true)
  })

  it('emits the production layout (2026-02-09 schemas) without the reform fields', async () => {
    const input = { ...baseInput(), environment: 'production' as const }
    const dps = buildDps(input)
    expect(dps.layout).toBe('production-2026-02')
    expect(dps.xml).not.toContain('<finNFSe>')
    expect(dps.xml).not.toContain('<indDest>')
    expect((await validateAgainstXsd(signXml(dps.element, certificate), 'DPS_v1.01.xsd', 'production-2026-02')).errors).toEqual([])
    // …and the reform layout is rejected by the production schema, which is why the default follows the environment.
    const rtc = signXml(buildDps({ ...input, layout: 'rtc-2026-11' }).element, certificate)
    expect((await validateAgainstXsd(rtc, 'DPS_v1.01.xsd', 'production-2026-02')).valid).toBe(false)
  })

  it('accepts alphanumeric CNPJs only in the reform layout', async () => {
    const input = baseInput()
    input.taker!.document = '12.ABC.345/01DE-35'
    const signed = signXml(buildDps(input).element, certificate)
    expect(signed).toContain('<CNPJ>12ABC34501DE35</CNPJ>')
    expect((await validateAgainstXsd(signed, 'DPS_v1.01.xsd')).errors).toEqual([])
    expect(() => buildDps({ ...input, environment: 'production' })).toThrow(/alphanumeric CNPJ/)
  })

  it('rejects a rate that only becomes too large after rounding', () => {
    const input = baseInput()
    input.values.issRatePercent = 9.999
    expect(() => buildDps(input)).toThrow(DpsValidationError)
  })

  it('validates with the minimum set of fields too', async () => {
    const input = baseInput()
    delete input.taker
    input.values = { serviceCents: 1 }
    input.provider = { document: '529.982.247-25', simplesNacional: { kind: 'not_opted' } }
    const signed = signXml(buildDps(input).element, certificate)
    expect((await validateAgainstXsd(signed, 'DPS_v1.01.xsd')).errors).toEqual([])
  })

  it('builds the 45-character Id', () => {
    expect(buildDps(baseInput()).id).toBe('DPS355030821122233300018100001000000000000042')
    expect(dpsId('3550308', '529.982.247-25', '12', '7')).toBe('DPS3550308100052998224725000120000000000000' + '07')
    expect(dpsId('3550308', '529.982.247-25', '12', '7')).toHaveLength(45)
  })

  it('formats dates in Brasília time and money without leading zeros', () => {
    expect(formatDateTime(new Date('2026-11-30T02:00:00Z'))).toBe('2026-11-29T23:00:00-03:00')
    expect(buildDps(baseInput()).xml).toContain('<dCompet>2026-11-30</dCompet>')
    expect([formatMoney(0), formatMoney(5), formatMoney(15000), formatMoney(123456789)]).toEqual(['0', '0.05', '150.00', '1234567.89'])
  })

  it('writes no whitespace between tags, no prefixes, and escapes text', () => {
    const xml = buildDps(baseInput()).xml
    expect(xml).not.toMatch(/>\s+</)
    expect(xml).not.toMatch(/<\w+:/)
    expect(xml).toContain('<xNome>Ana Souza &amp; Filhos &lt;Ltda&gt;</xNome>')
    expect(xml).toContain('10/11/2026\nPaciente: "A. S."')
  })

  it('serialises exactly as libxml2 canonicalises (C14N 1.0), so digests match any verifier', async () => {
    const xml = buildDps(baseInput()).xml
    expect(await libxmlC14n(xml)).toBe(xml)
    const event = buildCancellation({ environment: 'homologation', accessKey: '35503011222333000181000000000000000000000000000042', authorDocument: '11222333000181', reason: 'issue_error', justification: 'Valor informado errado na nota', at: new Date() })
    expect(await libxmlC14n(event.xml)).toBe(event.xml)
  })

  it.each([
    ['series', (i: ReturnType<typeof baseInput>) => (i.series = '123456')],
    ['number', (i: ReturnType<typeof baseInput>) => (i.number = 0)],
    ['service.nationalTaxCode', (i: ReturnType<typeof baseInput>) => (i.service.nationalTaxCode = '4.01.01')],
    ['service.description', (i: ReturnType<typeof baseInput>) => (i.service.description = '   ')],
    ['provider.document', (i: ReturnType<typeof baseInput>) => (i.provider.document = '123')],
    ['values.issRatePercent', (i: ReturnType<typeof baseInput>) => (i.values.issRatePercent = 12)]
  ])('rejects an invalid %s before it reaches the Sefin', (field, mutate) => {
    const input = baseInput()
    mutate(input)
    const err = (() => {
      try {
        buildDps(input)
      } catch (e) {
        return e
      }
    })()
    expect(err).toBeInstanceOf(DpsValidationError)
    expect((err as DpsValidationError).field).toBe(field)
  })
})

describe('signXml', () => {
  it('creates an XMLDSig that an independent implementation verifies', () => {
    const signed = signXml(buildDps(baseInput()).element, certificate)
    expect(verify(signed)).toEqual({ ok: true })
  })

  it('follows the national standard: RSA-SHA1, SHA-1, C14N, enveloped, end certificate only', () => {
    const signed = signXml(buildDps(baseInput()).element, certificate)
    expect(signed.startsWith('<?xml version="1.0" encoding="UTF-8"?><DPS xmlns="http://www.sped.fazenda.gov.br/nfse" versao="1.01"><infDPS Id="DPS')).toBe(true)
    expect(signed).toContain('<Signature xmlns="http://www.w3.org/2000/09/xmldsig#">')
    expect(signed).toContain('<SignatureMethod Algorithm="http://www.w3.org/2000/09/xmldsig#rsa-sha1">')
    expect(signed).toContain('<DigestMethod Algorithm="http://www.w3.org/2000/09/xmldsig#sha1">')
    expect(signed).toContain('<Reference URI="#DPS3550308')
    expect(signed.match(/<X509Certificate>/g)).toHaveLength(1)
    expect(signed).toMatch(/<\/infDPS><Signature/)
  })

  it('detects any change to the signed content', () => {
    const signed = signXml(buildDps(baseInput()).element, certificate)
    expect(verify(signed.replace('<vServ>150.00</vServ>', '<vServ>15.00</vServ>')).ok).toBe(false)
  })

  it('also supports RSA-SHA256', () => {
    const signed = signXml(buildDps(baseInput()).element, certificate, 'rsa-sha256')
    expect(signed).toContain('xmldsig-more#rsa-sha256')
    expect(verify(signed)).toEqual({ ok: true })
  })

  it('signs a cancellation request that validates against the event XSD', async () => {
    const event = buildCancellation({
      environment: 'homologation',
      accessKey: '35503011222333000181000000000000000000000000000042',
      authorDocument: '11.222.333/0001-81',
      reason: 'service_not_provided',
      justification: 'Serviço não foi realizado pelo prestador',
      at: new Date('2026-12-01T10:00:00Z')
    })
    const signed = signXml(event.element, certificate)

    expect(event.id).toBe('PRE35503011222333000181000000000000000000000000000042101101')
    expect(verify(signed)).toEqual({ ok: true })
    expect((await validateAgainstXsd(signed, 'pedRegEvento_v1.01.xsd')).errors).toEqual([])
  })

  it('validates cancellation input', () => {
    const base = { environment: 'homologation' as const, accessKey: '35503011222333000181000000000000000000000000000042', authorDocument: '11222333000181', reason: 'other' as const, at: new Date() }
    expect(() => buildCancellation({ ...base, justification: 'curto' })).toThrow(/justification/)
    expect(() => buildCancellation({ ...base, accessKey: '123', justification: 'justificativa longa o bastante' })).toThrow(/accessKey/)
  })
})

describe('loadCertificate', () => {
  it('reads the key, the certificate and the holder document from a PFX', () => {
    expect(certificate.holderDocument).toBe('11222333000181')
    expect(certificate.privateKeyPem).toContain('PRIVATE KEY')
    expect(certificate.certificateBase64).not.toContain('BEGIN')
    expect(daysUntilExpiry(certificate, new Date(certificate.notAfter.getTime() - 30.5 * 86_400_000))).toBe(30)
  })

  it('reports a wrong password clearly', () => {
    expect(() => loadCertificate(fixture.pfx, 'wrong')).toThrow(CertificateError)
  })

  it('round-trips the serialiser on special characters', () => {
    expect(serialize({ name: 'a', attrs: [['b', 'x"y\tz\n']], children: ['1 < 2 & 3 > 2\r\n'] })).toBe('<a b="x&quot;y&#x9;z&#xA;">1 &lt; 2 &amp; 3 &gt; 2\n</a>')
  })
})
