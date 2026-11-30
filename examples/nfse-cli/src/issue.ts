import { readFileSync, writeFileSync } from 'node:fs'

import { buildDps, loadCertificate, NfseError, NfseIssuer, SefinClient, signXml, type DpsInput } from '@bcm/nfse'

/**
 * Issues one NFS-e in the national "produção restrita" (homologation) environment.
 *
 *   NFSE_PFX=./certificado.pfx NFSE_PFX_PASSWORD=… node dist/issue.js          → sends to the Sefin
 *   NFSE_PFX=./certificado.pfx NFSE_PFX_PASSWORD=… node dist/issue.js --dry-run → only writes the signed DPS
 *
 * Edit the data below to match your company and municipality first.
 */
const pfxPath = process.env.NFSE_PFX
const password = process.env.NFSE_PFX_PASSWORD
if (!pfxPath || password === undefined) {
  console.error('Set NFSE_PFX (path to your A1 .pfx) and NFSE_PFX_PASSWORD.')
  process.exit(1)
}

const certificate = loadCertificate(readFileSync(pfxPath), password)
console.log(`Certificate: ${certificate.subject} (valid until ${certificate.notAfter.toISOString().slice(0, 10)})`)

const input: DpsInput = {
  environment: 'homologation',
  issuedAt: new Date(Date.now() - 30_000), // the Sefin rejects emission times in the future
  series: '900',
  number: Number(process.env.NFSE_DPS_NUMBER ?? Date.now() % 1_000_000_000), // never reuse a number
  issuingMunicipalityCode: process.env.NFSE_MUNICIPALITY ?? '3550308',
  provider: {
    document: certificate.holderDocument ?? process.env.NFSE_PROVIDER_DOCUMENT ?? '',
    simplesNacional: { kind: 'me_epp' }
  },
  taker: { document: '529.982.247-25', name: 'Cliente de Teste', email: 'cliente@example.com' },
  service: {
    municipalityCode: process.env.NFSE_MUNICIPALITY ?? '3550308',
    nationalTaxCode: process.env.NFSE_SERVICE_CODE ?? '040101',
    description: 'Serviço de teste emitido em homologação'
  },
  values: { serviceCents: 100, totalTaxes: { kind: 'simples_nacional', percent: 6 } }
}

if (process.argv.includes('--dry-run')) {
  const dps = buildDps(input)
  writeFileSync(`${dps.id}.xml`, signXml(dps.element, certificate))
  console.log(`Signed DPS written to ${dps.id}.xml`)
  process.exit(0)
}

const issuer = new NfseIssuer(new SefinClient({ environment: 'homologation', certificate }), certificate)
try {
  const result = await issuer.issue(input)
  writeFileSync(`${result.accessKey}.xml`, result.nfseXml)
  console.log(`NFS-e issued: ${result.accessKey}${result.recovered ? ' (recovered after a timeout)' : ''}`)
} catch (err) {
  if (err instanceof NfseError) {
    console.error(`${err.kind}: ${err.message}`)
    for (const e of err.errors) console.error(`  ${e.code ?? ''} ${e.description} ${e.detail ?? ''}`)
    process.exit(2)
  }
  throw err
}
