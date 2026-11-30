import { describe, expect, it } from 'vitest'

import {
  extractErrors,
  gunzipBase64,
  gzipBase64,
  loadCertificate,
  NfseError,
  NfseIssuer,
  SefinClient,
  type HttpRequest,
  type HttpResponse
} from '../src/index.js'
import { baseInput, makeTestPfx } from './helpers.js'

const fixture = makeTestPfx()
const certificate = loadCertificate(fixture.pfx, fixture.password)
const ACCESS_KEY = '355030' + '11222333000181' + '0'.repeat(28) + '42'

const json = (status: number, body: unknown): HttpResponse => ({ status, body: Buffer.from(JSON.stringify(body)) })

function fakeTransport(...responses: Array<HttpResponse | Error>) {
  const requests: HttpRequest[] = []
  const transport = async (req: HttpRequest) => {
    requests.push(req)
    const next = responses.shift()
    if (!next) throw new Error('unexpected request')
    if (next instanceof Error) throw next
    return next
  }
  return { requests, transport }
}

const client = (transport: (r: HttpRequest) => Promise<HttpResponse>) =>
  new SefinClient({ environment: 'homologation', certificate, transport })

describe('SefinClient', () => {
  it('sends the DPS gzip+base64 and unpacks the NFS-e', async () => {
    const t = fakeTransport(json(201, { chaveAcesso: ACCESS_KEY, nfseXmlGZipB64: gzipBase64('<NFSe/>'), idDps: 'DPS…' }))

    const result = await client(t.transport).emit('<DPS>assinada</DPS>')

    const req = t.requests[0]!
    expect(req.method).toBe('POST')
    expect(req.url).toBe('https://sefin.producaorestrita.nfse.gov.br/SefinNacional/nfse')
    expect(gunzipBase64(JSON.parse(req.body!).dpsXmlGZipB64)).toBe('<DPS>assinada</DPS>')
    expect(result).toMatchObject({ accessKey: ACCESS_KEY, nfseXml: '<NFSe/>' })
  })

  it('turns a rejection into readable errors', async () => {
    const t = fakeTransport(json(400, { erros: [{ Codigo: 'E0014', Descricao: 'Conjunto de Série e Número já existe', Complemento: 'nDPS 42' }] }))

    const err = await client(t.transport).emit('<DPS/>').catch(e => e)

    expect(err).toBeInstanceOf(NfseError)
    expect(err.kind).toBe('rejected')
    expect(err.errors).toEqual([{ code: 'E0014', description: 'Conjunto de Série e Número já existe', detail: 'nDPS 42' }])
    expect(err.message).toBe('E0014: Conjunto de Série e Número já existe')
  })

  it.each([
    [json(403, {}), 'auth'],
    [json(503, { message: 'Serviço indisponível' }), 'unavailable'],
    [new Error('ECONNRESET'), 'unavailable']
  ])('classifies failures (%#)', async (response, kind) => {
    const err = await client(fakeTransport(response).transport).getNfse(ACCESS_KEY).catch(e => e)
    expect(err.kind).toBe(kind)
  })

  it('reads errors whatever the casing', () => {
    expect(extractErrors({ erro: { codigo: 'E1', descricao: 'x' } })).toEqual([{ code: 'E1', description: 'x', detail: undefined }])
    expect(extractErrors({ message: 'boom' })).toEqual([{ code: undefined, description: 'boom', detail: undefined }])
  })

  it('looks up a DPS and treats 404 as "not issued"', async () => {
    const t = fakeTransport(json(200, { chaveAcesso: ACCESS_KEY }), json(404, {}))
    const c = client(t.transport)
    expect(await c.findAccessKeyByDps('DPS1')).toBe(ACCESS_KEY)
    expect(await c.findAccessKeyByDps('DPS2')).toBeUndefined()
    expect(t.requests[0]!.url).toMatch(/\/dps\/DPS1$/)
  })

  it('registers events and fetches the DANFSe from the ADN', async () => {
    const t = fakeTransport(
      json(201, { eventoXmlGZipB64: gzipBase64('<evento/>') }),
      { status: 200, body: Buffer.from('%PDF-1.7 …') }
    )
    const c = client(t.transport)

    expect(await c.registerEvent(ACCESS_KEY, '<pedRegEvento/>')).toBe('<evento/>')
    expect((await c.getDanfse(ACCESS_KEY)).subarray(0, 5).toString()).toBe('%PDF-')
    expect(gunzipBase64(JSON.parse(t.requests[0]!.body!).pedidoRegistroEventoXmlGZipB64)).toBe('<pedRegEvento/>')
    expect(t.requests[0]!.url).toMatch(/\/nfse\/\d+\/eventos$/)
    expect(t.requests[1]!.url).toBe(`https://adn.producaorestrita.nfse.gov.br/danfse/${ACCESS_KEY}`)
  })

  it('lets field names and hosts be overridden', async () => {
    const t = fakeTransport(json(201, { chave: ACCESS_KEY, xml: gzipBase64('<NFSe/>') }))
    const c = new SefinClient({
      environment: 'production',
      certificate,
      transport: t.transport,
      endpoints: { sefin: 'https://proxy.example/sefin' },
      fields: { dpsRequest: 'dps', accessKey: 'chave', nfseResponse: 'xml' }
    })
    await expect(c.emit('<DPS/>')).resolves.toMatchObject({ accessKey: ACCESS_KEY })
    expect(t.requests[0]!.url).toBe('https://proxy.example/sefin/nfse')
    expect(JSON.parse(t.requests[0]!.body!)).toHaveProperty('dps')
  })
})

describe('NfseIssuer', () => {
  it('builds, signs and sends in one call', async () => {
    const t = fakeTransport(json(201, { chaveAcesso: ACCESS_KEY, nfseXmlGZipB64: gzipBase64('<NFSe/>') }))
    const issuer = new NfseIssuer(client(t.transport), certificate)

    const result = await issuer.issue(baseInput())

    expect(result).toMatchObject({ accessKey: ACCESS_KEY, recovered: false, dpsId: 'DPS355030821122233300018100001000000000000042' })
    const sent = gunzipBase64(JSON.parse(t.requests[0]!.body!).dpsXmlGZipB64)
    expect(sent).toBe(result.signedDps)
    expect(sent).toContain('<SignatureValue>')
  })

  it('after a timeout, finds the NFS-e by DPS id instead of issuing it twice', async () => {
    const t = fakeTransport(
      new Error('timeout after 60000ms'),
      json(200, { chaveAcesso: ACCESS_KEY }),
      json(200, { nfseXmlGZipB64: gzipBase64('<NFSe>recuperada</NFSe>') })
    )
    const issuer = new NfseIssuer(client(t.transport), certificate)

    const result = await issuer.issue(baseInput())

    expect(result).toMatchObject({ accessKey: ACCESS_KEY, nfseXml: '<NFSe>recuperada</NFSe>', recovered: true })
    expect(t.requests.map(r => `${r.method} ${new URL(r.url).pathname.split('/').slice(2, 3)}`)).toEqual(['POST nfse', 'GET dps', 'GET nfse'])
  })

  it('reports an uncertain outcome when the check after a timeout also fails', async () => {
    const t = fakeTransport(new Error('timeout'), new Error('ECONNRESET'))
    const err = await new NfseIssuer(client(t.transport), certificate).issue(baseInput()).catch(e => e)
    expect(err).toMatchObject({ kind: 'uncertain' })
    expect(err.message).toMatch(/resume: true/)
  })

  it('resume returns the NFS-e already generated instead of sending again', async () => {
    const t = fakeTransport(json(200, { chaveAcesso: ACCESS_KEY }), json(200, { nfseXmlGZipB64: gzipBase64('<NFSe>existente</NFSe>') }))
    const result = await new NfseIssuer(client(t.transport), certificate).issue(baseInput(), { resume: true })
    expect(result).toMatchObject({ recovered: true, nfseXml: '<NFSe>existente</NFSe>' })
    expect(t.requests.some(r => r.method === 'POST')).toBe(false)
  })

  it('resume sends normally when the DPS was never processed', async () => {
    const t = fakeTransport(json(404, {}), json(201, { chaveAcesso: ACCESS_KEY, nfseXmlGZipB64: gzipBase64('<NFSe/>') }))
    const result = await new NfseIssuer(client(t.transport), certificate).issue(baseInput(), { resume: true })
    expect(result.recovered).toBe(false)
    expect(t.requests.map(r => r.method)).toEqual(['GET', 'POST'])
  })

  it('rethrows the outage when the DPS was not processed', async () => {
    const t = fakeTransport(new Error('ECONNRESET'), json(404, {}))
    const err = await new NfseIssuer(client(t.transport), certificate).issue(baseInput()).catch(e => e)
    expect(err).toMatchObject({ kind: 'unavailable' })
  })

  it('does not look anything up after a rejection', async () => {
    const t = fakeTransport(json(400, { erros: [{ Codigo: 'E1', Descricao: 'x' }] }))
    await expect(new NfseIssuer(client(t.transport), certificate).issue(baseInput())).rejects.toMatchObject({ kind: 'rejected' })
    expect(t.requests).toHaveLength(1)
  })

  it('cancels with a signed event', async () => {
    const t = fakeTransport(json(201, { eventoXmlGZipB64: gzipBase64('<evento/>') }))
    await new NfseIssuer(client(t.transport), certificate).cancel({
      environment: 'homologation',
      accessKey: ACCESS_KEY,
      authorDocument: '11222333000181',
      reason: 'issue_error',
      justification: 'Valor informado errado na nota',
      at: new Date('2026-12-01T10:00:00Z')
    })
    const sent = gunzipBase64(JSON.parse(t.requests[0]!.body!).pedidoRegistroEventoXmlGZipB64)
    expect(sent).toContain('<e101101><xDesc>Cancelamento de NFS-e</xDesc><cMotivo>1</cMotivo>')
    expect(sent).toContain('<Signature xmlns="http://www.w3.org/2000/09/xmldsig#">')
  })
})

describe('mutualTlsTransport', () => {
  it('presents the PFX as the client certificate', async () => {
    const { createServer } = await import('node:https')
    const { mutualTlsTransport } = await import('../src/index.js')
    const server = createServer(
      { pfx: fixture.pfx, passphrase: fixture.password, requestCert: true, rejectUnauthorized: true, ca: fixture.certificatePem },
      (req, res) => {
        const peer = (req.socket as import('node:tls').TLSSocket).getPeerCertificate()
        res.end(JSON.stringify({ cn: peer.subject?.CN }))
      }
    )
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
    const { port } = server.address() as import('node:net').AddressInfo
    const tlsOptions = { ca: fixture.certificatePem, checkServerIdentity: () => undefined }
    try {
      const withCert = mutualTlsTransport(certificate, 5000, tlsOptions)
      const res = await withCert({ method: 'GET', url: `https://127.0.0.1:${port}/`, headers: {} })
      expect(JSON.parse(res.body.toString())).toEqual({ cn: 'EMPRESA TESTE LTDA:11222333000181' })

      // Real A1 files often use legacy RC2-40 encryption, which OpenSSL 3 won't open as a PFX;
      // the transport uses the PEM key and chain extracted by node-forge instead.
      const { execFileSync } = await import('node:child_process')
      const { mkdtempSync, writeFileSync, readFileSync } = await import('node:fs')
      const { tmpdir } = await import('node:os')
      const { join } = await import('node:path')
      const dir = mkdtempSync(join(tmpdir(), 'nfse-'))
      writeFileSync(join(dir, 'key.pem'), certificate.privateKeyPem)
      writeFileSync(join(dir, 'cert.pem'), certificate.certificatePem)
      execFileSync('openssl', ['pkcs12', '-export', '-legacy', '-inkey', join(dir, 'key.pem'), '-in', join(dir, 'cert.pem'), '-out', join(dir, 'legacy.pfx'), '-passout', 'pass:legacy'], { stdio: 'ignore' })
      const legacy = loadCertificate(readFileSync(join(dir, 'legacy.pfx')), 'legacy')
      const viaLegacy = await mutualTlsTransport(legacy, 5000, tlsOptions)({ method: 'GET', url: `https://127.0.0.1:${port}/`, headers: {} })
      expect(JSON.parse(viaLegacy.body.toString())).toEqual({ cn: 'EMPRESA TESTE LTDA:11222333000181' })

      const other = loadCertificate(makeTestPfx('x', 'OUTRA EMPRESA:99999999000191').pfx, 'x')
      await expect(mutualTlsTransport(other, 5000, tlsOptions)({ method: 'GET', url: `https://127.0.0.1:${port}/`, headers: {} })).rejects.toThrow()
    } finally {
      server.close()
    }
  })
})
