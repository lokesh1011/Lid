import { LidError } from './errors.js';

/**
 * Validates that a value is a safe integer in minor units (e.g., USD cents).
 * LID v0.1 prohibits floating-point currency math to prevent rounding drift.
 */
export function assertMinorUnits(
  amountMinor: number,
  label = 'amountMinor',
  opts: { allowZero?: boolean } = {},
): number {
  if (!Number.isSafeInteger(amountMinor)) {
    throw new LidError(
      'VALIDATION_ERROR',
      `${label} must be a safe integer in minor units, received ${String(amountMinor)}`,
      400,
    );
  }
  const min = opts.allowZero ? 0 : 1;
  if (amountMinor < min) {
    throw new LidError(
      'VALIDATION_ERROR',
      `${label} must be >= ${min}, received ${amountMinor}`,
      400,
    );
  }
  return amountMinor;
}

/**
 * Splits a minor-unit amount into immediate release and holdback amounts using
 * basis points (0..10000). Guarantees exact conservation:
 *   immediateMinor + holdbackMinor === totalMinor
 */
export function computeHoldbackSplit(
  totalMinor: number,
  holdbackBps: number,
): { immediateMinor: number; holdbackMinor: number } {
  assertMinorUnits(totalMinor, 'totalMinor');
  if (!Number.isInteger(holdbackBps) || holdbackBps < 0 || holdbackBps > 10_000) {
    throw new LidError(
      'VALIDATION_ERROR',
      `holdbackBps must be an integer between 0 and 10000, received ${holdbackBps}`,
      400,
    );
  }
  const holdbackMinor = Math.floor((totalMinor * holdbackBps) / 10_000);
  const immediateMinor = totalMinor - holdbackMinor;
  return { immediateMinor, holdbackMinor };
}

export const BASE_MAINNET_CHAIN_ID = 8453;
export const BASE_MAINNET_USDC_ADDRESS = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
export const BASE_MAINNET_EXPLORER_URL = 'https://basescan.org';

export const ARBITRUM_ONE_CHAIN_ID = 42161;
export const ARBITRUM_ONE_USDC_ADDRESS = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
export const ARBITRUM_ONE_USDC_BRIDGED_ADDRESS = '0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8';
export const ARBITRUM_ONE_EXPLORER_URL = 'https://arbiscan.io';

/**
 * Exact integer conversion from LID minor units (cents, 2 decimals) to
 * ERC-20 USDC atomic units (6 decimals): 1 cent = 10,000 micro-USDC.
 */
export function centsToUsdcAtomic(amountMinor: number): bigint {
  assertMinorUnits(amountMinor, 'amountMinor');
  return BigInt(amountMinor) * 10_000n;
}

/**
 * Formats integer minor units as human-readable currency (e.g., 65000 USD -> "$650.00", 65000 USDC -> "650.00 USDC").
 */
export function formatMinorUnits(amountMinor: number, currency = 'USD'): string {
  const sign = amountMinor < 0 ? '-' : '';
  const abs = Math.abs(amountMinor);
  const major = Math.floor(abs / 100);
  const minor = String(abs % 100).padStart(2, '0');
  if (currency === 'USD') {
    return `${sign}$${major.toLocaleString('en-US')}.${minor}`;
  }
  if (currency === 'USDC') {
    return `${sign}${major.toLocaleString('en-US')}.${minor} USDC`;
  }
  return `${sign}${currency} ${major.toLocaleString('en-US')}.${minor}`;
}
