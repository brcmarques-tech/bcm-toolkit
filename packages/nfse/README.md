# @bcm/nfse

Issue Brazilian service invoices through the **Sistema Nacional NFS-e** (Padrão Nacional, DPS version 1.01), from plain TypeScript data:

1. **Build the DPS.** Business-friendly input (`simplesNacional: { kind: 'me_epp' }`, `serviceCents: 15000`) becomes XML in the exact element order of the official schema, with every field checked against the schema's patterns before anything is sent.
2. **Sign it** with an ICP-Brasil A1 certificate (`.pfx`), following the manual's XMLDSig profile: enveloped, RSA-SHA1/SHA-1, C14N 1.0, end-entity certificate only.
3. **Send it to the Sefin Nacional** over mutual TLS (the API's authentication), GZip + base64 as the standard requires, and get the NFS-e back.
4. **Recover safely from timeouts.** If the connection drops after sending, it asks the Sefin whether that DPS was already processed (`GET /dps/{id}`) instead of sending again. If even that check fails, the error says so (`uncertain`), and `issue(sameInput, { resume: true })` checks first and only sends when nothing was generated.
5. **Cancel** (event 101101), **look up** an NFS-e and **download the DANFSe** PDF.

There is no SOAP, no municipal web service and no XML library at runtime: one dependency (`node-forge`, to read the PKCS#12 file, including the legacy RC2-40 files many A1 certificates still come in, which OpenSSL 3 refuses).

## Two layouts, one switch

The national environments currently validate **different official schema packages**, and both ship unchanged in [`schemas/`](schemas/SOURCES.md):

| `layout` | Schemas | Used by default for |
|---|---|---|
| `production-2026-02` | `esquemas-xsd-v1.01-20260209.zip` | `environment: 'production'` |
| `rtc-2026-11` | `esquemas-xsd-producao-restrita-20261124.zip` (tax-reform fields `finNFSe`, `indDest`, alphanumeric CNPJ) | `environment: 'homologation'` |

When the reform layout reaches production, pass `layout: 'rtc-2026-11'`, or update the default.

One quirk of the 2026-02-09 package: the series pattern is written `^0{0,4}\d{1,5}$`. XSD regexes have no anchors, so strict validators (libxml2) read `^` and `$` as literal characters and reject every series. The test suite strips them in memory to validate everything else; the shipped files are untouched.

## Usage

```ts
import { readFileSync } from 'node:fs'
import { loadCertificate, NfseIssuer, SefinClient } from '@bcm/nfse'

const certificate = loadCertificate(readFileSync('certificado.pfx'), process.env.PFX_PASSWORD!)
const issuer = new NfseIssuer(new SefinClient({ environment: 'homologation', certificate }), certificate)

const nfse = await issuer.issue({
  environment: 'homologation',
  issuedAt: new Date(Date.now() - 30_000),       // the Sefin rejects times in the future
  series: '1',
  number: await nextDpsNumber(),                   // yours to keep: unique, never reused
  issuingMunicipalityCode: '3550308',              // IBGE
  provider: { document: certificate.holderDocument!, simplesNacional: { kind: 'me_epp' } },
  taker: { document: '529.982.247-25', name: 'Ana Souza', email: 'ana@example.com' },
  service: { municipalityCode: '3550308', nationalTaxCode: '040101', description: 'Sessão de fisioterapia' },
  values: { serviceCents: 15000, issRatePercent: 2, totalTaxes: { kind: 'simples_nacional', percent: 6 } }
})

nfse.accessKey   // chave de acesso (50 characters)
nfse.nfseXml     // the legal document: store it
nfse.signedDps   // what was sent, for audit

const pdf = await new SefinClient({ environment: 'homologation', certificate }).getDanfse(nfse.accessKey)
```

Cancelling:

```ts
await issuer.cancel({
  environment: 'homologation',
  accessKey: nfse.accessKey,
  authorDocument: certificate.holderDocument!,
  reason: 'issue_error',                           // issue_error | service_not_provided | other
  justification: 'Valor informado errado na nota',
  at: new Date(Date.now() - 30_000)
})
```

The building blocks are exported too (`buildDps`, `buildCancellation`, `signXml`, `SefinClient`), so you can queue the signed XML, sign elsewhere or plug in your own HTTP transport.

## Errors

`NfseError.kind` tells you what to do:

| kind | Meaning | Action |
|---|---|---|
| `rejected` | the Sefin refused the DPS; `errors` holds the official codes and messages | fix the data, then send with a **new** DPS number |
| `auth` | the certificate was refused (expired, revoked, wrong holder) | check the certificate |
| `unavailable` | network error, timeout or 5xx, and the DPS was confirmed not processed | retry the same input later |
| `uncertain` | the send failed **and** checking whether it went through failed too | retry with `issue(sameInput, { resume: true })`; never with a new DPS number |

`DpsValidationError` (thrown before anything is sent) names the offending field. `daysUntilExpiry(certificate)` helps you warn about renewal before the certificate stops working.

## What is verified, and how

| Claim | How it is tested |
|---|---|
| The DPS and the cancellation request match the official layouts | validated against **both official XSD packages** (downloaded from gov.br/nfse, shipped in `schemas/`) with libxml2, in the test suite |
| The signature is valid | verified by **xml-crypto**, an independent XMLDSig implementation; tampering with any signed value makes it fail |
| The canonical form is right | the serialiser's output is compared byte for byte with **libxml2's C14N** of the same document |
| The XMLDSig profile follows the national standard | algorithms checked against the Manual Integrado do Sistema Nacional NFS-e (item 6.1.4: RSA-SHA1, SHA-1, C14N, enveloped, end-entity certificate only) |
| Mutual TLS works | a local HTTPS server that requires client certificates accepts the certificate (including from a legacy RC2-40 PFX) and refuses a different one |
| API paths | taken from the contributors' API manual: `POST /nfse`, `GET /nfse/{chave}`, `GET /dps/{id}`, `POST /nfse/{chave}/eventos`, `GET /danfse/{chave}` |

**Not verified, so check these against your environment before going live:**

- **No request has reached the Sefin from this package.** Passing the XSD means the document is well-formed for the layout, not that the Sefin accepts it: its business rules (municipal parameters, the CNC, the Simples Nacional register) and its acceptance of the SHA-1 signature the manual prescribes were never exercised.
- **The JSON property names** (`dpsXmlGZipB64`, `chaveAcesso`, `nfseXmlGZipB64`, `pedidoRegistroEventoXmlGZipB64`, `eventoXmlGZipB64`) **and the hosts** in `DEFAULT_ENDPOINTS` are assumptions. The manuals leave them to the Swagger, which only opens with an ICP-Brasil certificate. Both are overridable (`fields`, `endpoints`).

Run [`examples/nfse-cli`](../../examples/nfse-cli) in *produção restrita* with your certificate to settle all three.

## Things the standard expects from you

- **DPS numbers are yours to manage.** Keep a sequence per provider and series in your database, and never reuse a number, even after a rejection.
- **Times in the future are rejected.** Pass an `issuedAt` a few seconds in the past to absorb clock drift.
- **Municipal parameters matter.** Rates, special regimes and whether the provider must be registered in the national register (CNC) depend on the municipality. A rejection's `errors` usually says which.
- The output follows the manual's formatting rules: UTF-8 declaration, no namespace prefixes, no whitespace between tags, no leading zeros in numbers.

## Example

[`examples/nfse-cli`](../../examples/nfse-cli) issues an NFS-e in *produção restrita* with your certificate, or with `--dry-run` only writes the signed DPS.

## License

MIT. The XSD files in `schemas/` are the public layouts published on gov.br/nfse for the Sistema Nacional NFS-e, unchanged (see `schemas/SOURCES.md`).
