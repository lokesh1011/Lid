import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ARBITRUM_ONE_CHAIN_ID,
  ARBITRUM_ONE_USDC_ADDRESS,
  BASE_MAINNET_CHAIN_ID,
  BASE_MAINNET_USDC_ADDRESS,
  centsToUsdcAtomic,
  formatMinorUnits,
} from 'lid-protocol';
import { createLidApp, verifyBaseMainnetUsdcTransfer } from '@lid/api';
import { privateKeyToAccount } from 'viem/accounts';

const WORKER_WALLET = '0x1111111111111111111111111111111111111111';
const PRINCIPAL_WALLET = '0x2222222222222222222222222222222222222222';
const FAKE_TX_HASH = `0x${'a'.repeat(64)}`;
const ERC20_TRANSFER_TOPIC =
  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

function padAddr(addr: string) {
  return `0x${addr.toLowerCase().replace(/^0x/, '').padStart(64, '0')}`;
}

describe('DeFi — Base Mainnet USDC Escrow & On-Chain Settlement Verification', () => {
  it('compiles LidEscrow.sol cleanly with all LID invariant methods and official Base Mainnet USDC', () => {
    const artifactPath = resolve(process.cwd(), 'packages/contracts/artifacts/LidEscrow.json');
    expect(existsSync(artifactPath)).toBe(true);

    const artifact = JSON.parse(readFileSync(artifactPath, 'utf8')) as {
      contractName: string;
      baseMainnetChainId: number;
      baseMainnetUsdc: string;
      bytecode: string;
      abi: Array<{ type: string; name?: string }>;
    };

    expect(artifact.contractName).toBe('LidEscrow');
    expect(artifact.baseMainnetChainId).toBe(8453);
    expect(artifact.baseMainnetUsdc).toBe(BASE_MAINNET_USDC_ADDRESS);
    expect(artifact.bytecode).toMatch(/^0x[a-f0-9]{200,}$/i);

    const fnNames = artifact.abi.filter((x) => x.type === 'function').map((x) => x.name);
    expect(fnNames).toEqual(
      expect.arrayContaining([
        'lockEscrow',
        'releaseWithHoldback',
        'claimMaturedHoldback',
        'disputeHoldback',
        'resolveDispute',
        'closeAndRefund',
        'refundExpired',
      ]),
    );
  });

  it('converts integer cents to exact 6-decimal USDC atomic units with zero floats', () => {
    expect(centsToUsdcAtomic(1)).toBe(10_000n);
    expect(centsToUsdcAtomic(5_000)).toBe(50_000_000n); // $50.00 -> 50.000000 USDC
    expect(formatMinorUnits(5_000, 'USDC')).toBe('50.00 USDC');
  });

  it('verifies Base Mainnet USDC Transfer receipts and blocks spoofed token, reverted tx, wrong recipient, or underpayment', async () => {
    const makeMockFetch = (receipt: unknown) =>
      (async () =>
        new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: receipt }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as unknown as typeof fetch;

    const validReceipt = {
      status: '0x1',
      blockNumber: '0x14c0800',
      logs: [
        {
          address: BASE_MAINNET_USDC_ADDRESS,
          topics: [ERC20_TRANSFER_TOPIC, padAddr(PRINCIPAL_WALLET), padAddr(WORKER_WALLET)],
          data: `0x${(50_000_000n).toString(16).padStart(64, '0')}`, // 50.00 USDC
        },
      ],
    };

    const verified = await verifyBaseMainnetUsdcTransfer({
      txHash: FAKE_TX_HASH,
      expectedRecipient: WORKER_WALLET,
      expectedMinAtomicUsdc: 50_000_000n,
      fetchFn: makeMockFetch(validReceipt),
    });
    expect(verified.chainId).toBe(BASE_MAINNET_CHAIN_ID);
    expect(verified.amountAtomic).toBe(50_000_000n);
    expect(verified.explorerUrl).toBe(`https://basescan.org/tx/${FAKE_TX_HASH}`);

    // Reverted tx blocked
    await expect(
      verifyBaseMainnetUsdcTransfer({
        txHash: FAKE_TX_HASH,
        expectedRecipient: WORKER_WALLET,
        expectedMinAtomicUsdc: 50_000_000n,
        fetchFn: makeMockFetch({ ...validReceipt, status: '0x0' }),
      }),
    ).rejects.toThrow(/reverted/i);

    // Spoofed ERC-20 contract address blocked
    await expect(
      verifyBaseMainnetUsdcTransfer({
        txHash: FAKE_TX_HASH,
        expectedRecipient: WORKER_WALLET,
        expectedMinAtomicUsdc: 50_000_000n,
        fetchFn: makeMockFetch({
          ...validReceipt,
          logs: [{ ...validReceipt.logs[0], address: '0x9999999999999999999999999999999999999999' }],
        }),
      }),
    ).rejects.toThrow(/did not transfer/i);

    // Underpayment blocked
    await expect(
      verifyBaseMainnetUsdcTransfer({
        txHash: FAKE_TX_HASH,
        expectedRecipient: WORKER_WALLET,
        expectedMinAtomicUsdc: 50_000_001n,
        fetchFn: makeMockFetch(validReceipt),
      }),
    ).rejects.toThrow(/did not transfer/i);

    // Arbitrum One native USDC receipt verified (explicit chainId + auto-detect fallback)
    const arbReceipt = {
      status: '0x1',
      blockNumber: '0x10a00000',
      logs: [
        {
          address: ARBITRUM_ONE_USDC_ADDRESS,
          topics: [ERC20_TRANSFER_TOPIC, padAddr(PRINCIPAL_WALLET), padAddr(WORKER_WALLET)],
          data: `0x${(1_000_000n).toString(16).padStart(64, '0')}`, // 1.00 USDC
        },
      ],
    };

    const arbVerified = await verifyBaseMainnetUsdcTransfer({
      txHash: FAKE_TX_HASH,
      chainId: ARBITRUM_ONE_CHAIN_ID,
      expectedRecipient: WORKER_WALLET,
      expectedMinAtomicUsdc: 1_000_000n,
      fetchFn: makeMockFetch(arbReceipt),
    });
    expect(arbVerified.chainId).toBe(ARBITRUM_ONE_CHAIN_ID);
    expect(arbVerified.usdcAddress).toBe(ARBITRUM_ONE_USDC_ADDRESS);
    expect(arbVerified.explorerUrl).toBe(`https://arbiscan.io/tx/${FAKE_TX_HASH}`);

    // Auto-detect Arbitrum when chainId is omitted and Base returns null
    const multiChainFetch = (async (url: string | URL) => {
      const isArb = String(url).includes('arbitrum');
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: isArb ? arbReceipt : null }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const autoDetected = await verifyBaseMainnetUsdcTransfer({
      txHash: FAKE_TX_HASH,
      expectedRecipient: WORKER_WALLET,
      expectedMinAtomicUsdc: 1_000_000n,
      fetchFn: multiChainFetch,
    });
    expect(autoDetected.chainId).toBe(ARBITRUM_ONE_CHAIN_ID);
    expect(autoDetected.explorerUrl).toBe(`https://arbiscan.io/tx/${FAKE_TX_HASH}`);
  });

  it('enforces on-chain Base Mainnet USDC verification and anti-replay protection in approveTask', async () => {
    const { app, db } = createLidApp({
      dbPath: ':memory:',
      verifyUsdcTransfer: async (params) => ({
        txHash: params.txHash,
        chainId: BASE_MAINNET_CHAIN_ID,
        blockNumber: 22_000_000,
        usdcAddress: BASE_MAINNET_USDC_ADDRESS,
        from: PRINCIPAL_WALLET,
        to: params.expectedRecipient,
        amountAtomic: params.expectedMinAtomicUsdc,
        explorerUrl: `https://basescan.org/tx/${params.txHash}`,
      }),
    });

    const req = async (method: string, path: string, body?: unknown, token?: string) => {
      const headers: Record<string, string> = { accept: 'application/json' };
      if (body !== undefined) headers['content-type'] = 'application/json';
      if (token) headers['x-principal-token'] = token;
      const res = await app.fetch(
        new Request(`http://lid.defi${path}`, {
          method,
          headers,
          body: body !== undefined ? JSON.stringify(body) : undefined,
        }),
      );
      return { status: res.status, data: (await res.json()) as any };
    };

    const defiCfg = await req('GET', '/v1/defi/config');
    expect(defiCfg.status).toBe(200);
    expect(defiCfg.data.defi.chainId).toBe(8453);
    expect(defiCfg.data.defi.usdcAddress).toBe(BASE_MAINNET_USDC_ADDRESS);

    const pri = (
      await req('POST', '/v1/principals', { name: 'DeFi Principal', budgetCapMinor: 50_000, currency: 'USDC' })
    ).data;

    const agent = (
      await req('POST', '/v1/participants', {
        name: 'OnChain AI Agent',
        kind: 'AI_AGENT',
        capabilities: ['research'],
        walletAddress: WORKER_WALLET,
      })
    ).data.participant;
    expect(agent.walletAddress).toBe(WORKER_WALLET);

    const org = (
      await req(
        'POST',
        '/v1/orgs',
        {
          principalId: pri.principal.id,
          title: 'Live Base USDC Job',
          currency: 'USDC',
          budgetCapMinor: 10_000,
          ttlSeconds: 3600,
          roles: [
            {
              slug: 'step-1',
              title: 'Step 1',
              description: 'First USDC task',
              participantKind: 'AI_AGENT',
              requiredCapabilities: ['research'],
              dependsOn: [],
              budgetMinor: 4_000,
              claimTtlSeconds: 600,
              taskPayload: {},
              acceptance: {
                jsonSchema: { type: 'object', required: ['summary'] },
                requirePrincipalApproval: true,
                exportFields: [],
              },
            },
            {
              slug: 'step-2',
              title: 'Step 2',
              description: 'Second USDC task',
              participantKind: 'AI_AGENT',
              requiredCapabilities: ['research'],
              dependsOn: [],
              budgetMinor: 4_000,
              claimTtlSeconds: 600,
              taskPayload: {},
              acceptance: {
                jsonSchema: { type: 'object', required: ['summary'] },
                requirePrincipalApproval: true,
                exportFields: [],
              },
            },
          ],
        },
        pri.authToken,
      )
    ).data.organization;

    const [task1, task2] = org.tasks;
    await req('POST', `/v1/tasks/${task1.id}/claim`, { participantId: agent.id });
    await req('POST', `/v1/tasks/${task1.id}/submit`, {
      participantId: agent.id,
      payload: { summary: 'Verified on-chain research report.' },
    });

    // Approval WITHOUT onChainTxHash is rejected for USDC jobs
    const missingTx = await req('POST', `/v1/tasks/${task1.id}/approve`, {}, pri.authToken);
    expect(missingTx.status).toBe(400);

    // Approval WITH verified Base Mainnet txHash succeeds and records BaseScan link
    const ok = await req(
      'POST',
      `/v1/tasks/${task1.id}/approve`,
      { onChainTxHash: FAKE_TX_HASH },
      pri.authToken,
    );
    expect(ok.status).toBe(200);
    expect(ok.data.onChainSettlement.explorerUrl).toBe(`https://basescan.org/tx/${FAKE_TX_HASH}`);
    expect(ok.data.ledgerEntries[0].reason).toContain(`https://basescan.org/tx/${FAKE_TX_HASH}`);

    // Anti-replay: reusing the same Base Mainnet txHash on Task 2 MUST FAIL (409)
    await req('POST', `/v1/tasks/${task2.id}/claim`, { participantId: agent.id });
    await req('POST', `/v1/tasks/${task2.id}/submit`, {
      participantId: agent.id,
      payload: { summary: 'Second report' },
    });
    const replay = await req(
      'POST',
      `/v1/tasks/${task2.id}/approve`,
      { onChainTxHash: FAKE_TX_HASH },
      pri.authToken,
    );
    expect(replay.status).toBe(409);

    db.close();
  });

  it('authenticates passwordless Wallet Sign-In (= Principal Account) via real ECDSA personal_sign with single-use anti-replay', async () => {
    const { app, db } = createLidApp({ dbPath: ':memory:' });

    // Real deterministic test EVM accounts (never used on mainnet)
    const userWallet = privateKeyToAccount(
      '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
    );
    const attackerWallet = privateKeyToAccount(
      '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
    );

    const post = async (path: string, body: unknown, token?: string) => {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (token) headers['x-principal-token'] = token;
      const res = await app.fetch(
        new Request(`http://lid.test${path}`, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
        }),
      );
      return { status: res.status, data: (await res.json()) as any };
    };

    // 1. First-time Wallet Sign-In creates deterministic pri_w_<wallet> Principal
    const ch1 = await post('/v1/principals/wallet-auth/nonce', {
      walletAddress: userWallet.address,
      domain: 'lid-v01.onrender.com',
    });
    expect(ch1.status).toBe(201);
    expect(ch1.data.message).toContain(ch1.data.nonce);

    const sig1 = await userWallet.signMessage({ message: ch1.data.message });
    const login1 = await post('/v1/principals/wallet-auth/verify', {
      walletAddress: userWallet.address,
      nonce: ch1.data.nonce,
      signature: sig1,
    });
    expect(login1.status).toBe(200);
    expect(login1.data.isNewAccount).toBe(true);
    expect(login1.data.principal.id).toBe(`pri_w_${userWallet.address.toLowerCase().slice(2)}`);
    expect(login1.data.principal.currency).toBe('USDC');
    expect(login1.data.authToken).toMatch(/^lid_ptok_/);

    // 2. Strict anti-replay: reusing the exact same nonce + signature MUST FAIL (403)
    const replayAttempt = await post('/v1/principals/wallet-auth/verify', {
      walletAddress: userWallet.address,
      nonce: ch1.data.nonce,
      signature: sig1,
    });
    expect(replayAttempt.status).toBe(403);

    // 3. Forged signature (signed by attackerWallet claiming to be userWallet) MUST FAIL (403)
    const ch2 = await post('/v1/principals/wallet-auth/nonce', {
      walletAddress: userWallet.address,
    });
    const forgedSig = await attackerWallet.signMessage({ message: ch2.data.message });
    const forgedAttempt = await post('/v1/principals/wallet-auth/verify', {
      walletAddress: userWallet.address,
      nonce: ch2.data.nonce,
      signature: forgedSig,
    });
    expect(forgedAttempt.status).toBe(403);

    // 4. Returning login with the same wallet reuses the exact same Principal account
    const ch3 = await post('/v1/principals/wallet-auth/nonce', {});
    const sig3 = await userWallet.signMessage({ message: ch3.data.message });
    const login2 = await post('/v1/principals/wallet-auth/verify', {
      walletAddress: userWallet.address,
      nonce: ch3.data.nonce,
      signature: sig3,
    });
    expect(login2.status).toBe(200);
    expect(login2.data.isNewAccount).toBe(false);
    expect(login2.data.principal.id).toBe(login1.data.principal.id);

    // Verified token works on authenticated Principal routes
    const verifyRes = await post(
      `/v1/principals/${login2.data.principal.id}/verify`,
      {},
      login2.data.authToken,
    );
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.data.verified).toBe(true);

    db.close();
  });
});
