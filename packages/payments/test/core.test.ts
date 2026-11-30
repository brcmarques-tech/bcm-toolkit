import { describe, expect, it } from 'vitest'

import {
  allocate,
  buildSplit,
  formatBRL,
  installments,
  isValidCnpj,
  isValidCpf,
  nextStatus,
  parseDocument,
  toCents
} from '../src/index.js'

describe('toCents', () => {
  it.each([
    ['10', 1000],
    ['10.5', 1050],
    ['10,50', 1050],
    ['1.234,56', 123456],
    ['1,234.56', 123456],
    ['1.234', 123400],
    ['1.234.567', 123456700],
    ['R$ 0,01', 1],
    ['10.555,1', 1055510],
    ['-5,00', -500],
    [19.99, 1999],
    [0.1 + 0.2, 30]
  ])('%s → %i', (input, cents) => {
    expect(toCents(input)).toBe(cents)
  })

  it.each(['', 'abc', '1,2,3,4.5.6', '12.34,56', '1.2.3,456', '1.23.456', '10.5.5', '0.125', '0,125', '012.345,00', '1.2345'])('rejects %j', input => {
    expect(() => toCents(input)).toThrow(RangeError)
  })

  it('formats as BRL', () => {
    expect(formatBRL(123456).replace(/\s/g, ' ')).toBe('R$ 1.234,56')
  })
})

describe('allocate / installments', () => {
  it('always adds up to the total', () => {
    for (let total = 0; total < 500; total += 7) {
      for (const weights of [[1, 1, 1], [70, 20, 10], [33.3, 33.3, 33.4], [1, 0, 2]]) {
        const parts = allocate(total, weights)
        expect(parts.reduce((a, b) => a + b, 0)).toBe(total)
        expect(parts.every(p => Number.isInteger(p) && p >= 0)).toBe(true)
      }
    }
  })

  it('gives leftover cents to the largest fractions, ties to the first', () => {
    expect(allocate(100, [1, 1, 1])).toEqual([34, 33, 33])
    expect(allocate(10, [1, 2])).toEqual([3, 7])
  })

  it('puts the installment remainder on the first one', () => {
    expect(installments(10000, 3)).toEqual([3334, 3333, 3333])
  })
})

describe('buildSplit', () => {
  it('applies fixed and percentage rules, giving the rest and the liabilities to the primary', () => {
    const shares = buildSplit(10001, {
      primaryRecipientId: 'platform',
      rules: [
        { recipientId: 'vendor', percent: 85 },
        { recipientId: 'courier', fixedCents: 700 }
      ]
    })
    expect(shares).toEqual([
      { recipientId: 'vendor', amountCents: 8501, liable: false, chargesProcessingFee: false, chargesRemainderFee: false },
      { recipientId: 'courier', amountCents: 700, liable: false, chargesProcessingFee: false, chargesRemainderFee: false },
      { recipientId: 'platform', amountCents: 800, liable: true, chargesProcessingFee: true, chargesRemainderFee: true }
    ])
    expect(shares.reduce((s, x) => s + x.amountCents, 0)).toBe(10001)
  })

  it('refuses rules that assign more than the total', () => {
    expect(() => buildSplit(1000, { primaryRecipientId: 'p', rules: [{ recipientId: 'v', percent: 95 }, { recipientId: 'c', fixedCents: 100 }] })).toThrow(RangeError)
    expect(() => buildSplit(1000, { primaryRecipientId: 'p', rules: [{ recipientId: 'v', percent: 60 }, { recipientId: 'w', percent: 50 }] })).toThrow(RangeError)
  })
})

describe('documents', () => {
  it('validates CPF and CNPJ check digits', () => {
    expect(isValidCpf('529.982.247-25')).toBe(true)
    expect(isValidCpf('529.982.247-24')).toBe(false)
    expect(isValidCpf('111.111.111-11')).toBe(false)
    expect(isValidCnpj('11.222.333/0001-81')).toBe(true)
    expect(isValidCnpj('11.222.333/0001-80')).toBe(false)
    expect(parseDocument('11.222.333/0001-81')).toEqual({ number: '11222333000181', type: 'CNPJ' })
    expect(() => parseDocument('123')).toThrow(RangeError)
  })
})

describe('nextStatus', () => {
  it('moves forward', () => {
    expect(nextStatus('pending', 'paid')).toEqual({ status: 'paid', changed: true, ignored: false })
    expect(nextStatus('paid', 'refunded').status).toBe('refunded')
    expect(nextStatus(undefined, 'pending').changed).toBe(true)
  })

  it('ignores late or impossible events', () => {
    expect(nextStatus('paid', 'pending')).toEqual({ status: 'paid', changed: false, ignored: true })
    expect(nextStatus('refunded', 'paid').ignored).toBe(true)
    expect(nextStatus('canceled', 'paid').ignored).toBe(true)
  })

  it('treats a repeated status as a no-op, except repeated partial refunds', () => {
    expect(nextStatus('paid', 'paid')).toEqual({ status: 'paid', changed: false, ignored: false })
    expect(nextStatus('partially_refunded', 'partially_refunded').changed).toBe(true)
  })
})
