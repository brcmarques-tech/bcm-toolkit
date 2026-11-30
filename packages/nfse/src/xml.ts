/**
 * Minimal XML builder whose output is already in Canonical XML 1.0 form
 * (inclusive C14N) for the documents this package produces: no
 * declarations other than a default namespace, no comments, attributes in
 * a deterministic order, empty elements written as start/end pairs and
 * text escaped the way C14N escapes it. That lets us compute XMLDSig
 * digests without a general-purpose canonicaliser, and the tests verify the
 * result with an independent XMLDSig implementation.
 */
export interface XmlElement {
  name: string
  /** Attributes in output order. C14N wants namespace declarations first, then attributes sorted by name. */
  attrs?: Array<[string, string]>
  children?: Array<XmlElement | string>
}

export const el = (name: string, attrs: Array<[string, string]> | undefined, ...children: Array<XmlElement | string | undefined | null | false>): XmlElement => ({
  name,
  attrs,
  children: children.filter((c): c is XmlElement | string => c !== undefined && c !== null && c !== false)
})

/** Element with text content, or undefined when the value is absent (optional field). */
export const leaf = (name: string, value: string | number | undefined | null): XmlElement | undefined =>
  value === undefined || value === null || value === '' ? undefined : el(name, undefined, String(value))

export function escapeText(value: string): string {
  return normalizeNewlines(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export function escapeAttr(value: string): string {
  return normalizeNewlines(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/"/g, '&quot;')
    .replace(/\t/g, '&#x9;')
    .replace(/\n/g, '&#xA;')
}

/** XML parsers turn \r\n and \r into \n; doing it up front keeps the signed bytes stable. */
function normalizeNewlines(value: string): string {
  return value.replace(/\r\n?/g, '\n')
}

// eslint-disable-next-line no-control-regex -- rejecting characters XML 1.0 forbids
const FORBIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/

export function serialize(node: XmlElement | string): string {
  if (typeof node === 'string') {
    if (FORBIDDEN.test(node)) throw new RangeError('text contains characters not allowed in XML')
    return escapeText(node)
  }
  const attrs = (node.attrs ?? []).map(([k, v]) => ` ${k}="${escapeAttr(v)}"`).join('')
  const inner = (node.children ?? []).map(serialize).join('')
  return `<${node.name}${attrs}>${inner}</${node.name}>`
}

export const XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>'
