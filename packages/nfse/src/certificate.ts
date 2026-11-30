import forge from 'node-forge'

/** An ICP-Brasil A1 certificate loaded from its .pfx/.p12 file. */
export interface Certificate {
  /** PEM private key, for signing. */
  privateKeyPem: string
  /** PEM end-entity certificate. */
  certificatePem: string
  /** PEM end-entity certificate followed by the rest of the chain found in the file, for mutual TLS. */
  chainPem: string
  /** DER certificate in base64, as XMLDSig's X509Certificate expects (no PEM armour). */
  certificateBase64: string
  /** The original PKCS#12 file and its password. */
  pfx: Buffer
  passphrase: string
  subject: string
  /** CNPJ or CPF found in the certificate subject (ICP-Brasil puts it after a colon in the CN), if any. */
  holderDocument?: string
  notBefore: Date
  notAfter: Date
}

export class CertificateError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'CertificateError'
  }
}

/** Reads a PKCS#12 (.pfx/.p12) file. Throws CertificateError on a wrong password or a file without a key. */
export function loadCertificate(pfx: Buffer, passphrase: string): Certificate {
  let p12: forge.pkcs12.Pkcs12Pfx
  try {
    const asn1 = forge.asn1.fromDer(forge.util.createBuffer(pfx.toString('binary')))
    p12 = forge.pkcs12.pkcs12FromAsn1(asn1, false, passphrase)
  } catch (err) {
    throw new CertificateError('Could not open the certificate: wrong password or not a PKCS#12 file', { cause: err })
  }

  const shrouded = forge.pki.oids.pkcs8ShroudedKeyBag!
  const plain = forge.pki.oids.keyBag!
  const certOid = forge.pki.oids.certBag!
  const keyBag = p12.getBags({ bagType: shrouded })[shrouded]?.[0] ?? p12.getBags({ bagType: plain })[plain]?.[0]
  const key = keyBag?.key as forge.pki.rsa.PrivateKey | undefined
  if (!key) throw new CertificateError('The certificate file has no private key')

  // Pick the end-entity certificate: the one whose public key matches the private key.
  const certs = (p12.getBags({ bagType: certOid })[certOid] ?? [])
    .map((bag: forge.pkcs12.Bag) => bag.cert)
    .filter((c: forge.pki.Certificate | undefined): c is forge.pki.Certificate => Boolean(c))
  const cert = certs.find((c: forge.pki.Certificate) => (c.publicKey as forge.pki.rsa.PublicKey).n?.equals(key.n)) ?? certs[0]
  if (!cert) throw new CertificateError('The certificate file has no certificate')

  const der = forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes()
  const subject = cert.subject.attributes.map((a: forge.pki.CertificateField) => `${a.shortName ?? a.name}=${String(a.value)}`).join(', ')
  const cn = String(cert.subject.getField('CN')?.value ?? '')
  const doc = cn.match(/:(\d{14}|\d{11})\b/)?.[1]

  return {
    privateKeyPem: forge.pki.privateKeyToPem(key),
    certificatePem: forge.pki.certificateToPem(cert),
    // Many A1 files use legacy RC2-40 encryption that OpenSSL 3 refuses; TLS therefore gets PEM, not the PFX.
    chainPem: [cert, ...certs.filter((c: forge.pki.Certificate) => c !== cert)].map((c: forge.pki.Certificate) => forge.pki.certificateToPem(c)).join(''),
    certificateBase64: forge.util.encode64(der),
    pfx,
    passphrase,
    subject,
    holderDocument: doc,
    notBefore: cert.validity.notBefore,
    notAfter: cert.validity.notAfter
  }
}

/** Days until the certificate expires (negative when expired). Useful for renewal alerts. */
export function daysUntilExpiry(cert: Pick<Certificate, 'notAfter'>, now = new Date()): number {
  return Math.floor((cert.notAfter.getTime() - now.getTime()) / 86_400_000)
}
