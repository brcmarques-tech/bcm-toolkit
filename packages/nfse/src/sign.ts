import { createHash, createSign } from 'node:crypto'

import type { Certificate } from './certificate.js'
import { el, serialize, XML_DECLARATION, type XmlElement } from './xml.js'

const DSIG = 'http://www.w3.org/2000/09/xmldsig#'
const C14N = 'http://www.w3.org/TR/2001/REC-xml-c14n-20010315'
const ENVELOPED = 'http://www.w3.org/2000/09/xmldsig#enveloped-signature'

/**
 * The Manual Integrado do Sistema Nacional NFS-e (item 6.1.4) prescribes
 * RSA-SHA1 with a SHA-1 digest. SHA-256 is offered for when the standard moves.
 */
export type SignatureAlgorithm = 'rsa-sha1' | 'rsa-sha256'

const ALGORITHMS = {
  'rsa-sha1': { signature: `${DSIG}rsa-sha1`, digest: `${DSIG}sha1`, hash: 'sha1' },
  'rsa-sha256': {
    signature: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',
    digest: 'http://www.w3.org/2001/04/xmlenc#sha256',
    hash: 'sha256'
  }
} as const

/**
 * Signs `root` (a DPS or pedRegEvento) with an enveloped XMLDSig over its
 * first child (infDPS / infPedReg), referenced by its Id attribute, and
 * returns the whole document with the XML declaration, ready to compress
 * and send.
 *
 * The root carries the default namespace; inclusive C14N renders that
 * inherited declaration on the signed child, so the digest is taken over
 * the child with the namespace added, exactly as a verifier will see it.
 */
export function signXml(root: XmlElement, certificate: Pick<Certificate, 'privateKeyPem' | 'certificateBase64'>, algorithm: SignatureAlgorithm = 'rsa-sha1'): string {
  const target = root.children?.[0]
  if (!target || typeof target === 'string') throw new Error('root element must have the element to sign as its first child')
  const id = target.attrs?.find(([k]) => k === 'Id')?.[1]
  if (!id) throw new Error(`<${target.name}> has no Id attribute`)
  const namespace = root.attrs?.find(([k]) => k === 'xmlns')?.[1]
  const alg = ALGORITHMS[algorithm]

  const canonicalTarget = serialize(withNamespace(target, namespace))
  const digest = createHash(alg.hash).update(canonicalTarget, 'utf8').digest('base64')

  const signedInfo = el(
    'SignedInfo',
    undefined,
    el('CanonicalizationMethod', [['Algorithm', C14N]]),
    el('SignatureMethod', [['Algorithm', alg.signature]]),
    el(
      'Reference',
      [['URI', `#${id}`]],
      el('Transforms', undefined, el('Transform', [['Algorithm', ENVELOPED]]), el('Transform', [['Algorithm', C14N]])),
      el('DigestMethod', [['Algorithm', alg.digest]]),
      el('DigestValue', undefined, digest)
    )
  )
  // SignedInfo inherits xmlns from <Signature>; C14N renders it on SignedInfo itself.
  const canonicalSignedInfo = serialize(withNamespace(signedInfo, DSIG))
  const signatureValue = createSign(alg.hash === 'sha1' ? 'RSA-SHA1' : 'RSA-SHA256')
    .update(canonicalSignedInfo, 'utf8')
    .sign(certificate.privateKeyPem, 'base64')

  const signature = el(
    'Signature',
    [['xmlns', DSIG]],
    signedInfo,
    el('SignatureValue', undefined, signatureValue),
    el('KeyInfo', undefined, el('X509Data', undefined, el('X509Certificate', undefined, certificate.certificateBase64)))
  )

  const signed: XmlElement = { ...root, children: [...(root.children ?? []), signature] }
  return XML_DECLARATION + serialize(signed)
}

function withNamespace(node: XmlElement, namespace: string | undefined): XmlElement {
  if (!namespace || node.attrs?.some(([k]) => k === 'xmlns')) return node
  return { ...node, attrs: [['xmlns', namespace], ...(node.attrs ?? [])] }
}
