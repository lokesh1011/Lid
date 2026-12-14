import { describe, expect, it } from 'vitest';
import { computeHoldbackSplit, formatMinorUnits, LidError } from 'lid-protocol';

describe('computeHoldbackSplit — integer conservation', () => {
  it.each([
    [1, 0],
    [1, 1],
    [1, 333],
    [1, 2000],
    [1, 9999],
    [3, 1],
    [3, 333],
    [99, 1],
    [99, 9999],
    [101, 333],
    [101, 2000],
    [999_999, 1],
    [999_999, 333],
    [999_999, 9999],
    [45_001, 2000],
  ])('keeps total %i cents at %i bps', (totalMinor, holdbackBps) => {
    const { immediateMinor, holdbackMinor } = computeHoldbackSplit(totalMinor, holdbackBps);

    expect(immediateMinor + holdbackMinor).toBe(totalMinor);
    expect(holdbackMinor).toBe(Math.floor((totalMinor * holdbackBps) / 10_000));
    expect(Number.isSafeInteger(immediateMinor)).toBe(true);
    expect(Number.isSafeInteger(holdbackMinor)).toBe(true);
  });

  it('gives the whole amount to the immediate leg at 0 bps', () => {
    expect(computeHoldbackSplit(999_999, 0)).toEqual({
      immediateMinor: 999_999,
      holdbackMinor: 0,
    });
  });

  it('gives the whole amount to the holdback leg at 10000 bps', () => {
    expect(computeHoldbackSplit(999_999, 10_000)).toEqual({
      immediateMinor: 0,
      holdbackMinor: 999_999,
    });
  });

  it('rounds the holdback down and keeps the remainder in the immediate leg', () => {
    // 101 * 333 / 10000 = 3.3633 -> 3 cents held back, 98 cents released.
    expect(computeHoldbackSplit(101, 333)).toEqual({
      immediateMinor: 98,
      holdbackMinor: 3,
    });
  });

  it.each([
    ['zero', 0],
    ['a negative amount', -1],
    ['a negative amount well below zero', -100],
    ['a fractional amount', 1.5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['an unsafe integer', Number.MAX_SAFE_INTEGER + 1],
  ])('rejects %s for totalMinor', (_label, totalMinor) => {
    expect(() => computeHoldbackSplit(totalMinor, 100)).toThrow(LidError);
    try {
      computeHoldbackSplit(totalMinor, 100);
    } catch (err) {
      expect((err as LidError).code).toBe('VALIDATION_ERROR');
    }
  });

  it.each([
    ['a negative rate', -1],
    ['a rate above 10000', 10_001],
    ['a fractional rate', 1.5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
  ])('rejects %s for holdbackBps', (_label, holdbackBps) => {
    expect(() => computeHoldbackSplit(100, holdbackBps)).toThrow(LidError);
    try {
      computeHoldbackSplit(100, holdbackBps);
    } catch (err) {
      expect((err as LidError).code).toBe('VALIDATION_ERROR');
    }
  });
});

describe('formatMinorUnits — USD and USDC', () => {
  it.each([
    [0, 'USD', '$0.00'],
    [1, 'USD', '$0.01'],
    [99, 'USD', '$0.99'],
    [100, 'USD', '$1.00'],
    [65_000, 'USD', '$650.00'],
    [999_999, 'USD', '$9,999.99'],
    [-1, 'USD', '-$0.01'],
    [-123_456, 'USD', '-$1,234.56'],
    [0, 'USDC', '$0.00 USDC'],
    [65_000, 'USDC', '$650.00 USDC'],
    [-123_456, 'USDC', '-$1,234.56 USDC'],
  ])('formats %i cents as %s', (amountMinor, currency, expected) => {
    expect(formatMinorUnits(amountMinor, currency)).toBe(expected);
  });

  it('defaults to USD and accepts other currency codes', () => {
    expect(formatMinorUnits(65_000)).toBe('$650.00');
    expect(formatMinorUnits(100, 'EUR')).toBe('EUR 1.00');
  });
});
