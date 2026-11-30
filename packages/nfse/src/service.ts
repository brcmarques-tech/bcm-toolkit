import type { Certificate } from './certificate.js'
import { NfseError, SefinClient, type EmissionResult } from './client.js'
import { buildDps, type DpsInput } from './dps.js'
import { buildCancellation, type CancellationInput } from './events.js'
import { signXml, type SignatureAlgorithm } from './sign.js'

export interface IssueResult extends EmissionResult {
  dpsId: string
  /** The signed DPS that was sent. Keep it with the NFS-e for audit. */
  signedDps: string
  /** True when a timeout happened and the NFS-e was found by its DPS id instead of being re-sent. */
  recovered: boolean
}

/**
 * The whole flow in one call: build → sign → send, with a safe recovery
 * when the connection drops after sending. A DPS number may only be used
 * once, so after a timeout it looks the DPS up instead of re-sending, and
 * never issues the same service twice.
 */
export class NfseIssuer {
  constructor(
    private readonly client: SefinClient,
    private readonly certificate: Pick<Certificate, 'privateKeyPem' | 'certificateBase64'>,
    private readonly algorithm: SignatureAlgorithm = 'rsa-sha1'
  ) {}

  /**
   * `resume: true` first asks the Sefin whether this DPS already produced an
   * NFS-e and only sends it if not. Use it whenever you retry an `issue`
   * that failed with kind 'uncertain' (or crashed mid-way), with the same input.
   */
  async issue(input: DpsInput, options: { resume?: boolean } = {}): Promise<IssueResult> {
    const dps = buildDps(input)
    const signedDps = signXml(dps.element, this.certificate, this.algorithm)

    if (options.resume) {
      const existing = await this.recover(dps.id, signedDps)
      if (existing) return existing
    }

    try {
      const result = await this.client.emit(signedDps)
      return { ...result, dpsId: dps.id, signedDps, recovered: false }
    } catch (err) {
      if (!(err instanceof NfseError) || err.kind !== 'unavailable') throw err
      // The request may have been processed before the failure: check before anyone retries.
      let existing: IssueResult | undefined
      try {
        existing = await this.recover(dps.id, signedDps)
      } catch (lookupError) {
        throw new NfseError(
          'uncertain',
          `Sending DPS ${dps.id} failed and its status could not be checked. Retry with issue(sameInput, { resume: true }); do not use a new DPS number.`,
          [],
          undefined,
          { cause: lookupError }
        )
      }
      if (existing) return existing
      throw err
    }
  }

  private async recover(dpsId: string, signedDps: string): Promise<IssueResult | undefined> {
    const accessKey = await this.client.findAccessKeyByDps(dpsId)
    if (!accessKey) return undefined
    const nfseXml = await this.client.getNfse(accessKey)
    return { accessKey, nfseXml, response: {}, dpsId, signedDps, recovered: true }
  }

  async cancel(input: CancellationInput): Promise<string> {
    const event = buildCancellation(input)
    return this.client.registerEvent(input.accessKey, signXml(event.element, this.certificate, this.algorithm))
  }
}
