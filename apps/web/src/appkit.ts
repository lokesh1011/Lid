import './polyfills.js';
import type { AppKit } from '@reown/appkit';
import type { Eip1193Provider } from './wallet.js';

let appKitInstance: AppKit | null = null;
let appKitProjectId: string | null = null;

export interface AppKitConnectionResult {
  address: string;
  walletName: string;
  provider: Eip1193Provider;
  disconnect: () => Promise<void>;
}

/**
 * Lazily initializes the exact open-source @reown/appkit modal (used by Hyperliquid)
 * with the "All Wallets" 400+ searchable grid, WalletConnect Certified toggle,
 * native mobile wallet deep-link pairing, and desktop QR code on Base Mainnet (8453).
 */
async function ensureAppKit(projectId: string): Promise<AppKit> {
  if (appKitInstance && appKitProjectId === projectId) {
    return appKitInstance;
  }

  const [{ createAppKit }, { base, arbitrum }, { WagmiAdapter }] = await Promise.all([
    import('@reown/appkit'),
    import('@reown/appkit/networks'),
    import('@reown/appkit-adapter-wagmi'),
  ]);

  const wagmiAdapter = new WagmiAdapter({
    projectId,
    networks: [base, arbitrum],
  });

  appKitInstance = createAppKit({
    adapters: [wagmiAdapter],
    networks: [base, arbitrum],
    defaultNetwork: base,
    projectId,
    metadata: {
      name: 'LID v0.1 Protocol',
      description: 'Agent-First Task, Verification & Base Mainnet USDC Escrow Protocol',
      url: window.location.origin,
      icons: [],
    },
    allWallets: 'SHOW',
    themeMode: 'dark',
    themeVariables: {
      '--w3m-accent': '#50d2c1',
      '--w3m-border-radius-master': '2px',
    },
    features: {
      analytics: false,
      email: false,
      socials: false,
    },
  });

  appKitProjectId = projectId;
  return appKitInstance;
}

/**
 * Opens the native open-source Reown AppKit modal ("Connect Wallet" / "All Wallets" 400+ grid)
 * and resolves once a wallet connects (returning its live EIP-1193 provider for signing & USDC transfers),
 * or resolves to null if the user closes the modal without connecting.
 */
export async function openReownAppKitModal(
  projectId: string,
  view: 'Connect' | 'AllWallets' = 'Connect',
): Promise<AppKitConnectionResult | null> {
  const modal = await ensureAppKit(projectId);

  // If already connected in AppKit, return immediately
  const existingAddress = modal.getAddress('eip155');
  const existingProvider = modal.getWalletProvider() as Eip1193Provider | undefined;
  if (existingAddress && existingProvider) {
    const info = modal.getWalletInfo?.('eip155');
    return {
      address: existingAddress,
      walletName: info?.name || 'WalletConnect',
      provider: existingProvider,
      disconnect: () => modal.disconnect('eip155'),
    };
  }

  return new Promise<AppKitConnectionResult | null>((resolve) => {
    let settled = false;
    let unsubAccount: (() => void) | null = null;
    let unsubState: (() => void) | null = null;
    let wasOpened = false;

    const finish = (result: AppKitConnectionResult | null) => {
      if (settled) return;
      settled = true;
      unsubAccount?.();
      unsubState?.();
      resolve(result);
    };

    const tryResolveConnected = () => {
      const addr = modal.getAddress('eip155');
      const provider = modal.getWalletProvider() as Eip1193Provider | undefined;
      if (addr && provider) {
        const info = modal.getWalletInfo?.('eip155');
        void modal.close();
        finish({
          address: addr,
          walletName: info?.name || 'WalletConnect',
          provider,
          disconnect: () => modal.disconnect('eip155'),
        });
      }
    };

    unsubAccount = modal.subscribeAccount((account) => {
      if (account.isConnected && account.address) {
        // Slight micro-delay to ensure provider controller finishes attaching provider
        setTimeout(tryResolveConnected, 80);
      }
    }, 'eip155');

    unsubState = modal.subscribeState((state) => {
      if (state.open) {
        wasOpened = true;
      } else if (wasOpened && !state.open) {
        setTimeout(() => {
          tryResolveConnected();
          if (!settled) finish(null);
        }, 180);
      }
    });

    void modal.open({ view });
  });
}
