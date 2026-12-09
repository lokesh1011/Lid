import {
  ARBITRUM_ONE_CHAIN_ID,
  ARBITRUM_ONE_EXPLORER_URL,
  ARBITRUM_ONE_USDC_ADDRESS,
  ARBITRUM_ONE_USDC_BRIDGED_ADDRESS,
  BASE_MAINNET_CHAIN_ID,
  BASE_MAINNET_EXPLORER_URL,
  BASE_MAINNET_USDC_ADDRESS,
  LidError,
} from 'lid-protocol';
import { createPublicClient, http, verifyMessage } from 'viem';
import { base } from 'viem/chains';

const ERC20_TRANSFER_TOPIC =
  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

interface UsdcChainSpec {
  chainId: number;
  chainIdHex: string;
  chainName: string;
  defaultRpcUrl: string;
  rpcEnvVar: string;
  usdcAddresses: string[];
  explorerUrl: string;
}

const SUPPORTED_USDC_CHAINS: Record<number, UsdcChainSpec> = {
  [BASE_MAINNET_CHAIN_ID]: {
    chainId: BASE_MAINNET_CHAIN_ID,
    chainIdHex: '0x2105',
    chainName: 'Base Mainnet',
    defaultRpcUrl: 'https://mainnet.base.org',
    rpcEnvVar: 'LID_BASE_RPC_URL',
    usdcAddresses: [BASE_MAINNET_USDC_ADDRESS],
    explorerUrl: BASE_MAINNET_EXPLORER_URL,
  },
  [ARBITRUM_ONE_CHAIN_ID]: {
    chainId: ARBITRUM_ONE_CHAIN_ID,
    chainIdHex: '0xa4b1',
    chainName: 'Arbitrum One',
    defaultRpcUrl: 'https://arb1.arbitrum.io/rpc',
    rpcEnvVar: 'LID_ARBITRUM_RPC_URL',
    usdcAddresses: [ARBITRUM_ONE_USDC_ADDRESS, ARBITRUM_ONE_USDC_BRIDGED_ADDRESS],
    explorerUrl: ARBITRUM_ONE_EXPLORER_URL,
  },
};

export interface VerifiedBaseUsdcTransfer {
  txHash: string;
  chainId: number;
  blockNumber: number;
  usdcAddress: string;
  from: string;
  to: string;
  amountAtomic: bigint;
  explorerUrl: string;
}

export interface VerifyBaseUsdcParams {
  txHash: string;
  expectedRecipient: string;
  expectedMinAtomicUsdc: bigint;
  chainId?: number;
  rpcUrl?: string;
  fetchFn?: typeof fetch;
}

export type BaseUsdcVerifierFn = (
  params: VerifyBaseUsdcParams,
) => Promise<VerifiedBaseUsdcTransfer>;

export interface VerifyWalletSignatureParams {
  address: string;
  message: string;
  signature: string;
  rpcUrl?: string;
}

export type WalletSignatureVerifierFn = (
  params: VerifyWalletSignatureParams,
) => Promise<boolean>;

/**
 * Cryptographically verifies an Ethereum personal_sign / SIWE signature.
 * 1. Fast local ECDSA secp256k1 verification for standard EOA wallets (MetaMask, Rabby, Phantom, etc.).
 * 2. Automatic Base Mainnet RPC fallback for EIP-1271 / EIP-6492 Smart Contract Wallets (e.g. Coinbase Smart Wallet).
 */
export async function verifyWalletAuthSignature(
  params: VerifyWalletSignatureParams,
): Promise<boolean> {
  if (!/^0x[a-fA-F0-9]{40}$/.test(params.address)) return false;
  if (!/^0x[a-fA-F0-9]+$/.test(params.signature) || params.signature.length < 130) return false;

  const address = params.address as `0x${string}`;
  const signature = params.signature as `0x${string}`;

  try {
    const eoaOk = await verifyMessage({
      address,
      message: params.message,
      signature,
    });
    if (eoaOk) return true;
  } catch {
    // Fall through to EIP-1271/EIP-6492 check (e.g. Coinbase Smart Wallet signatures are longer than 65 bytes)
  }

  try {
    const rpcUrl = params.rpcUrl ?? process.env.LID_BASE_RPC_URL ?? 'https://mainnet.base.org';
    const client = createPublicClient({
      chain: base,
      transport: http(rpcUrl),
    });
    return await client.verifyMessage({
      address,
      message: params.message,
      signature,
    });
  } catch {
    return false;
  }
}

export function getBaseDefiConfig() {
  const rpcUrl = process.env.LID_BASE_RPC_URL ?? 'https://mainnet.base.org';
  const arbitrumRpcUrl = process.env.LID_ARBITRUM_RPC_URL ?? 'https://arb1.arbitrum.io/rpc';
  const escrowContract = process.env.LID_BASE_ESCROW_CONTRACT ?? null;
  const walletConnectProjectId = process.env.LID_WALLETCONNECT_PROJECT_ID ?? null;
  return {
    chainId: BASE_MAINNET_CHAIN_ID,
    chainIdHex: '0x2105',
    chainName: 'Base',
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrl,
    usdcAddress: BASE_MAINNET_USDC_ADDRESS,
    usdcDecimals: 6,
    explorerUrl: BASE_MAINNET_EXPLORER_URL,
    supportedChains: [
      {
        chainId: BASE_MAINNET_CHAIN_ID,
        chainIdHex: '0x2105',
        chainName: 'Base Mainnet',
        rpcUrl,
        usdcAddress: BASE_MAINNET_USDC_ADDRESS,
        explorerUrl: BASE_MAINNET_EXPLORER_URL,
      },
      {
        chainId: ARBITRUM_ONE_CHAIN_ID,
        chainIdHex: '0xa4b1',
        chainName: 'Arbitrum One',
        rpcUrl: arbitrumRpcUrl,
        usdcAddress: ARBITRUM_ONE_USDC_ADDRESS,
        bridgedUsdcAddress: ARBITRUM_ONE_USDC_BRIDGED_ADDRESS,
        explorerUrl: ARBITRUM_ONE_EXPLORER_URL,
      },
    ],
    escrowContract,
    walletConnectProjectId,
    mode: escrowContract ? ('SMART_CONTRACT_ESCROW' as const) : ('DIRECT_BASE_USDC' as const),
  };
}

interface EthReceiptResult {
  status?: string;
  blockNumber?: string;
  logs?: Array<{
    address?: string;
    topics?: string[];
    data?: string;
  }>;
}

async function fetchReceiptForChain(
  spec: UsdcChainSpec,
  txHash: string,
  rpcUrlOverride: string | undefined,
  fetchFn: typeof fetch,
): Promise<EthReceiptResult | null> {
  const rpcUrl = rpcUrlOverride ?? process.env[spec.rpcEnvVar] ?? spec.defaultRpcUrl;
  const rpcRes = await fetchFn(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_getTransactionReceipt',
      params: [txHash],
    }),
  });

  if (!rpcRes.ok) {
    throw new LidError(
      'GATE_FAILED',
      `${spec.chainName} RPC error (${rpcRes.status}) while verifying tx ${txHash}`,
      502,
    );
  }

  const rpcJson = (await rpcRes.json()) as {
    error?: { message?: string };
    result?: EthReceiptResult | null;
  };

  if (rpcJson.error) {
    throw new LidError(
      'GATE_FAILED',
      `${spec.chainName} RPC returned error: ${rpcJson.error.message ?? 'unknown error'}`,
      502,
    );
  }

  return rpcJson.result ?? null;
}

function validateReceiptForChain(
  spec: UsdcChainSpec,
  receipt: EthReceiptResult,
  params: VerifyBaseUsdcParams,
): VerifiedBaseUsdcTransfer {
  if (receipt.status !== '0x1') {
    throw new LidError(
      'GATE_FAILED',
      `Transaction ${params.txHash} reverted on ${spec.chainName} (status=${String(receipt.status)})`,
      400,
    );
  }

  const allowedUsdc = new Map<string, string>(
    spec.usdcAddresses.map((addr) => [addr.toLowerCase(), addr]),
  );
  const recipientHex = params.expectedRecipient.toLowerCase().replace(/^0x/, '');

  for (const log of receipt.logs ?? []) {
    const matchedUsdc = allowedUsdc.get((log.address ?? '').toLowerCase());
    if (!matchedUsdc) continue;
    const topics = log.topics ?? [];
    if (topics.length < 3) continue;
    if ((topics[0] ?? '').toLowerCase() !== ERC20_TRANSFER_TOPIC) continue;

    const fromTopic = (topics[1] ?? '').toLowerCase().replace(/^0x/, '');
    const toTopic = (topics[2] ?? '').toLowerCase().replace(/^0x/, '');
    const toAddrHex = toTopic.slice(-40);
    if (toAddrHex !== recipientHex) continue;

    const amountAtomic = BigInt(log.data ?? '0x0');
    if (amountAtomic >= params.expectedMinAtomicUsdc) {
      const fromAddr = `0x${fromTopic.slice(-40)}`;
      const toAddr = `0x${toAddrHex}`;
      return {
        txHash: params.txHash,
        chainId: spec.chainId,
        blockNumber: parseInt(receipt.blockNumber ?? '0x0', 16),
        usdcAddress: matchedUsdc,
        from: fromAddr,
        to: toAddr,
        amountAtomic,
        explorerUrl: `${spec.explorerUrl}/tx/${params.txHash}`,
      };
    }
  }

  throw new LidError(
    'GATE_FAILED',
    `${spec.chainName} tx ${params.txHash} did not transfer at least ${params.expectedMinAtomicUsdc.toString()} micro-USDC to ${params.expectedRecipient} on official ${spec.chainName} USDC (${spec.usdcAddresses[0]})`,
    400,
  );
}

/**
 * Independently verifies a confirmed ERC-20 USDC Transfer on Base Mainnet (8453)
 * or Arbitrum One (42161).
 *
 * Checks:
 * 1. Transaction receipt exists on the target chain and status === '0x1' (not reverted)
 * 2. Receipt logs contain an ERC-20 Transfer(from, to, value) emitted by official USDC
 *    - Base Mainnet: 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913
 *    - Arbitrum One: 0xaf88d065e77c8cC2239327C5EDb3A432268e5831 (native) or 0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8 (USDC.e)
 * 3. Recipient `to` matches expectedRecipient exactly
 * 4. Transferred atomic micro-USDC >= expectedMinAtomicUsdc
 */
export async function verifyBaseMainnetUsdcTransfer(
  params: VerifyBaseUsdcParams,
): Promise<VerifiedBaseUsdcTransfer> {
  const fetchFn = params.fetchFn ?? fetch;

  if (params.chainId !== undefined) {
    const spec = SUPPORTED_USDC_CHAINS[params.chainId];
    if (!spec) {
      throw new LidError(
        'VALIDATION_ERROR',
        `Unsupported USDC settlement chainId ${params.chainId}. Supported chains: Base Mainnet (8453), Arbitrum One (42161).`,
        400,
      );
    }
    const receipt = await fetchReceiptForChain(spec, params.txHash, params.rpcUrl, fetchFn);
    if (!receipt) {
      throw new LidError(
        'GATE_FAILED',
        `Transaction ${params.txHash} is not yet confirmed on ${spec.chainName}. Wait a few seconds and retry.`,
        400,
      );
    }
    return validateReceiptForChain(spec, receipt, params);
  }

  // If caller provided an explicit rpcUrl without chainId (e.g. unit tests), verify on Base only
  const baseSpec = SUPPORTED_USDC_CHAINS[BASE_MAINNET_CHAIN_ID]!;
  if (params.rpcUrl) {
    const receipt = await fetchReceiptForChain(baseSpec, params.txHash, params.rpcUrl, fetchFn);
    if (!receipt) {
      throw new LidError(
        'GATE_FAILED',
        `Transaction ${params.txHash} is not yet confirmed on ${baseSpec.chainName}. Wait a few seconds and retry.`,
        400,
      );
    }
    return validateReceiptForChain(baseSpec, receipt, params);
  }

  // Auto-detect chain when chainId is omitted: check Base Mainnet first, then Arbitrum One
  const arbSpec = SUPPORTED_USDC_CHAINS[ARBITRUM_ONE_CHAIN_ID]!;
  const baseReceipt = await fetchReceiptForChain(baseSpec, params.txHash, undefined, fetchFn);
  if (baseReceipt) {
    return validateReceiptForChain(baseSpec, baseReceipt, params);
  }
  const arbReceipt = await fetchReceiptForChain(arbSpec, params.txHash, undefined, fetchFn);
  if (arbReceipt) {
    return validateReceiptForChain(arbSpec, arbReceipt, params);
  }

  throw new LidError(
    'GATE_FAILED',
    `Transaction ${params.txHash} is not yet confirmed on Base Mainnet or Arbitrum One. Wait a few seconds and retry.`,
    400,
  );
}
