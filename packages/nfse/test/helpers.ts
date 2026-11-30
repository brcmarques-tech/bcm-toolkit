import { generateKeyPairSync } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import forge from 'node-forge'
import { validateXML } from 'xmllint-wasm'

import type { DpsInput, DpsLayout } from '../src/index.js'

/** Self-signed stand-in for an ICP-Brasil A1 certificate, with the CNPJ in the CN like real ones. */
export function makeTestPfx(password = 'test-password', cn = 'EMPRESA TESTE LTDA:11222333000181') {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const key = forge.pki.privateKeyFromPem(privateKey.export({ type: 'pkcs1', format: 'pem' }).toString())
  const cert = forge.pki.createCertificate()
  cert.publicKey = forge.pki.setRsaPublicKey(key.n, key.e)
  cert.serialNumber = '01'
  // Relative to now, so the suite (and the TLS test) never expires.
  cert.validity.notBefore = new Date(Date.now() - 86_400_000)
  cert.validity.notAfter = new Date(Date.now() + 365 * 86_400_000)
  const attrs = [{ name: 'commonName', value: cn }, { name: 'countryName', value: 'BR' }]
  cert.setSubject(attrs)
  cert.setIssuer(attrs)
  cert.sign(key, forge.md.sha256.create())
  const p12 = forge.pkcs12.toPkcs12Asn1(key, [cert], password, { algorithm: '3des' })
  return { pfx: Buffer.from(forge.asn1.toDer(p12).getBytes(), 'binary'), password, certificatePem: forge.pki.certificateToPem(cert) }
}

const schemaRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..', 'schemas')
const SCHEMA_DIRS: Record<DpsLayout, string> = { 'production-2026-02': 'production-2026-02-09', 'rtc-2026-11': 'restricted-2026-11-24' }

function loadSchemas(layout: DpsLayout) {
  const dir = join(schemaRoot, SCHEMA_DIRS[layout])
  return readdirSync(dir)
    .filter(f => f.endsWith('.xsd'))
    .map(f => {
      let contents = readFileSync(join(dir, f), 'utf8')
      // The 2026-02-09 package writes the series pattern as "^0{0,4}\d{1,5}$". XSD regexes have no
      // anchors, so libxml2 reads ^ and $ literally and no value can match. Strip them for libxml2 only;
      // the shipped files stay untouched.
      if (layout === 'production-2026-02' && f === 'tiposSimples_v1.01.xsd') contents = contents.replace('^0{0,4}\\d{1,5}$', '0{0,4}\\d{1,5}')
      return { fileName: f, contents }
    })
}

/** Validates against the official XSD package of a layout, shipped in ../schemas. */
export async function validateAgainstXsd(xml: string, rootSchema: string, layout: DpsLayout = 'rtc-2026-11') {
  const schemaFiles = loadSchemas(layout)
  const schema = schemaFiles.find(f => f.fileName === rootSchema)!
  const result = await validateXML({
    xml: [{ fileName: 'document.xml', contents: xml }],
    schema: [schema],
    preload: schemaFiles.filter(f => f.fileName !== rootSchema)
  })
  return { valid: result.valid, errors: result.errors.map(e => e.message) }
}

/** libxml2's Canonical XML 1.0 of a document. */
export async function libxmlC14n(xml: string): Promise<string> {
  const result = await validateXML({ xml: [{ fileName: 'doc.xml', contents: xml }], normalization: 'c14n' })
  return result.normalized
}

export const baseInput = (): DpsInput => ({
  environment: 'homologation',
  issuedAt: new Date('2026-11-30T17:05:09Z'),
  series: '1',
  number: 42,
  issuingMunicipalityCode: '3550308',
  provider: {
    document: '11.222.333/0001-81',
    municipalRegistration: '12345678',
    simplesNacional: { kind: 'me_epp' },
    specialRegime: 'none'
  },
  taker: {
    document: '529.982.247-25',
    name: 'Ana Souza & Filhos <Ltda>',
    email: 'ana@example.com',
    address: { municipalityCode: '3304557', postalCode: '20040-020', street: 'Av. Rio Branco', number: '1', district: 'Centro' }
  },
  service: {
    municipalityCode: '3550308',
    nationalTaxCode: '040101',
    description: 'Sessão de fisioterapia — 10/11/2026\r\nPaciente: "A. S."'
  },
  values: { serviceCents: 15000, issRatePercent: 2, totalTaxes: { kind: 'simples_nacional', percent: 6 } }
})
