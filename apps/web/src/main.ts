import './polyfills.js';
import './styles.css';
import { apiRequest, showToast } from './api.js';
import { loadSession, saveSession, type PrincipalSession } from './state.js';
import {
  getConnectedWallet,
  onWalletBalanceUpdated,
  onWalletSessionUpdated,
  openWalletPickerModal,
  restoreWalletSession,
  shortAddress,
} from './wallet.js';
import { renderPrincipalView } from './views/principal.js';
import { renderCreateOrgView } from './views/create-org.js';
import { renderTasksAndAgentsView } from './views/tasks.js';
import { renderWorkerView } from './views/worker.js';

type ActiveRoute =
  | { kind: 'principal' }
  | { kind: 'create' }
  | { kind: 'tasks' }
  | { kind: 'task'; taskId: string }
  | { kind: 'worker'; token: string | null };

function parseRoute(): ActiveRoute {
  const hash = window.location.hash;
  if (hash.startsWith('#task/')) {
    const taskId = decodeURIComponent(hash.slice('#task/'.length));
    if (taskId) return { kind: 'task', taskId };
  }
  if (hash.startsWith('#worker')) {
    const parts = hash.split('/');
    return { kind: 'worker', token: parts[1] ? decodeURIComponent(parts[1]) : null };
  }
  if (hash === '#create') return { kind: 'create' };
  if (hash === '#tasks') return { kind: 'tasks' };
  if (hash === '#principal') return { kind: 'principal' };

  const path = window.location.pathname;
  if (path.startsWith('/task/')) {
    const taskId = decodeURIComponent(path.slice('/task/'.length));
    if (taskId) return { kind: 'task', taskId };
  }
  if (path.startsWith('/worker/')) {
    return { kind: 'worker', token: decodeURIComponent(path.slice('/worker/'.length)) };
  }
  if (path === '/worker') return { kind: 'worker', token: null };
  if (path === '/create') return { kind: 'create' };
  if (path === '/tasks') return { kind: 'tasks' };
  return { kind: 'principal' };
}

function navigate(hash: string) {
  if (window.location.pathname !== '/') {
    window.history.pushState({}, '', `/${hash}`);
    void render();
  } else {
    window.location.hash = hash;
  }
}

let session: PrincipalSession | null = loadSession();
restoreWalletSession(session?.walletAddress);

function setSession(next: PrincipalSession | null) {
  session = next;
  saveSession(next);
}

const root = document.querySelector<HTMLDivElement>('#app')!;

let isSeedingDemo = false;

const DEMO_BUTTON_SELECTOR =
  '#btn-top-seed, #btn-hero-demo, #btn-seed-empty-acct, #btn-retry-seed, #btn-seed-from-worker';

function setDemoButtonsBusy(busy: boolean): void {
  root.querySelectorAll<HTMLButtonElement>(DEMO_BUTTON_SELECTOR).forEach((btn) => {
    if (busy) {
      if (!btn.dataset.originalLabel) {
        btn.dataset.originalLabel = btn.textContent?.trim() || 'Try Live Demo';
      }
      btn.disabled = true;
      btn.setAttribute('aria-busy', 'true');
      btn.textContent = 'Launching Demo...';
    } else {
      btn.disabled = false;
      btn.removeAttribute('aria-busy');
      if (btn.dataset.originalLabel) {
        btn.textContent = btn.dataset.originalLabel;
        delete btn.dataset.originalLabel;
      } else if (btn.textContent?.trim() === 'Launching Demo...') {
        btn.textContent = 'Try Live Demo';
      }
    }
  });
}

async function seedDemo(): Promise<void> {
  if (isSeedingDemo) return;
  isSeedingDemo = true;
  setDemoButtonsBusy(true);
  try {
    const seeded = await apiRequest<{
      principal: { id: string; name: string };
      principalAuthToken: string;
      organization: { id: string };
      participants: { plumber: { id: string } };
      plumberWorkerLinkToken: string | null;
      samplePhotoSha256: string;
    }>('POST', '/v1/maintenance/seed-burst-pipe');

    setSession({
      principalId: seeded.principal.id,
      principalAuthToken: seeded.principalAuthToken,
      principalName: seeded.principal.name,
      activeOrgId: seeded.organization.id,
      plumberParticipantId: seeded.participants.plumber.id,
      plumberWorkerLinkToken: seeded.plumberWorkerLinkToken ?? undefined,
      samplePhotoSha256: seeded.samplePhotoSha256,
    });
    isSeedingDemo = false;
    showToast('Burst Pipe ($650) live demo ready!', 'success');
    navigate('#principal');
    await render();
  } catch (err) {
    showToast((err as Error).message, 'error');
  } finally {
    isSeedingDemo = false;
    setDemoButtonsBusy(false);
  }
}

async function render(): Promise<void> {
  const route = parseRoute();

  const wallet = getConnectedWallet();

  root.innerHTML = `
    <header class="topbar">
      <div class="topbar-inner">
        <div id="brand-home" class="brand" role="button" tabindex="0">
          <div class="brand-mark">LID</div>
          <div>
            <div class="brand-title">LID</div>
            <div class="brand-sub">Safe AI + Human Escrow</div>
          </div>
        </div>

        <nav class="nav-tabs" aria-label="Main Navigation">
          <button id="tab-principal" class="nav-tab ${route.kind === 'principal' ? 'active' : ''}" type="button">
            My Jobs
          </button>
          <button id="tab-create" class="nav-tab ${route.kind === 'create' ? 'active' : ''}" type="button">
            Create Job
          </button>
          <button id="tab-tasks" class="nav-tab ${route.kind === 'tasks' || route.kind === 'task' ? 'active' : ''}" type="button">
            Open Jobs &amp; Agents
          </button>
        </nav>

        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <button id="btn-connect-wallet" class="btn btn-sm" type="button">
            ${
              wallet
                ? `${shortAddress(wallet.address)} &middot; ${wallet.usdcBalanceFormatted}`
                : 'Connect Wallet'
            }
          </button>
          <button id="btn-top-seed" class="btn btn-sm btn-approve" type="button" ${isSeedingDemo ? 'disabled aria-busy="true"' : ''}>
            ${isSeedingDemo ? 'Launching Demo...' : 'Try Live Demo'}
          </button>
        </div>
      </div>
    </header>
    <div id="view-outlet"></div>
  `;

  root.querySelector('#brand-home')?.addEventListener('click', () => navigate('#principal'));
  root.querySelector('#tab-principal')?.addEventListener('click', () => navigate('#principal'));
  root.querySelector('#tab-create')?.addEventListener('click', () => navigate('#create'));
  root.querySelector('#tab-tasks')?.addEventListener('click', () => navigate('#tasks'));
  root.querySelector('#btn-top-seed')?.addEventListener('click', () => void seedDemo());
  const handleConnectWallet = async () => {
    const before = getConnectedWallet();
    const after = await openWalletPickerModal(() => {
      void render();
    });
    if (after?.principalSession) {
      setSession({
        principalId: after.principalSession.principalId,
        principalAuthToken: after.principalSession.principalAuthToken,
        principalName: after.principalSession.principalName,
        walletAddress: after.principalSession.walletAddress,
        activeOrgId: session?.activeOrgId ?? after.principalSession.activeOrgId,
      });
      showToast(
        !before
          ? after.principalSession.isNewAccount
            ? `Signed in with ${shortAddress(after.address)} — ready to create a job!`
            : `Welcome back, ${shortAddress(after.address)}`
          : `Wallet session verified for ${shortAddress(after.address)}`,
        'success',
      );
      await render();
    } else if (before && !after) {
      if (session?.walletAddress || session?.principalId.startsWith('pri_w_')) {
        setSession(null);
      }
      showToast('Wallet disconnected.', 'info');
      await render();
    }
  };

  const handleReverifyWallet = async () => {
    const after = await openWalletPickerModal(undefined, {
      forceReconnect: true,
      promptTitle: 'Re-Verify Wallet Session',
      promptSubtitle: 'Sign a free gasless message to unlock submitted work and 1-tap approval.',
    });
    if (after?.principalSession) {
      setSession({
        principalId: after.principalSession.principalId,
        principalAuthToken: after.principalSession.principalAuthToken,
        principalName: after.principalSession.principalName,
        walletAddress: after.principalSession.walletAddress,
        activeOrgId: session?.activeOrgId ?? after.principalSession.activeOrgId,
      });
      showToast('Wallet session refreshed!', 'success');
      await render();
    }
  };

  root.querySelector('#btn-connect-wallet')?.addEventListener('click', () => {
    void handleConnectWallet();
  });

  const outlet = root.querySelector<HTMLElement>('#view-outlet')!;

  if (route.kind === 'worker' || route.kind === 'task') {
    const target =
      route.kind === 'task'
        ? { kind: 'taskId' as const, taskId: route.taskId }
        : (route.token ?? session?.plumberWorkerLinkToken)
          ? { kind: 'token' as const, token: (route.token ?? session?.plumberWorkerLinkToken)! }
          : null;
    await renderWorkerView(outlet, target, session, {
      onBackToPrincipal: () => navigate('#principal'),
      onBackToOpenJobs: () => navigate('#tasks'),
      onSetWorkerToken: (token) => navigate(`#worker/${encodeURIComponent(token)}`),
      onSeedDemo: seedDemo,
    });
  } else if (route.kind === 'create') {
    renderCreateOrgView(outlet, session, {
      onOrgCreated: (orgId) => {
        if (session) setSession({ ...session, activeOrgId: orgId });
        navigate('#principal');
      },
      onGoToPrincipal: () => navigate('#principal'),
    });
  } else if (route.kind === 'tasks') {
    await renderTasksAndAgentsView(outlet, {
      onRefresh: render,
      onOpenTask: (taskId) => navigate(`#task/${encodeURIComponent(taskId)}`),
    });
  } else {
    await renderPrincipalView(outlet, session, {
      onSetSession: setSession,
      onConnectWallet: handleConnectWallet,
      onReverifyWallet: handleReverifyWallet,
      onSeedDemo: seedDemo,
      onOpenWorkerLink: (token) => navigate(`#worker/${encodeURIComponent(token)}`),
      onNavigateCreateOrg: () => navigate('#create'),
      onBrowseOpenJobs: () => navigate('#tasks'),
      onRefresh: render,
    });
  }
}

onWalletSessionUpdated((ps) => {
  setSession({
    principalId: ps.principalId,
    principalAuthToken: ps.principalAuthToken,
    principalName: ps.principalName,
    walletAddress: ps.walletAddress,
    activeOrgId: session?.activeOrgId ?? ps.activeOrgId,
  });
});

onWalletBalanceUpdated(() => {
  const w = getConnectedWallet();
  if (!w) return;
  const btn = root.querySelector<HTMLButtonElement>('#btn-connect-wallet');
  if (btn) {
    btn.textContent = `${shortAddress(w.address)} · ${w.usdcBalanceFormatted}`;
  }
  const balEl = root.querySelector<HTMLElement>('#account-wallet-balance');
  if (balEl) {
    balEl.textContent = `${w.usdcBalanceFormatted} · ${w.ethBalanceFormatted}`;
  }
});

// Auto-recover cleanly if a browser tab tries to load a stale JS chunk right after a deploy
window.addEventListener('vite:preloadError', () => {
  try {
    if (!sessionStorage.getItem('lid_chunk_reloaded')) {
      sessionStorage.setItem('lid_chunk_reloaded', '1');
      window.location.reload();
    }
  } catch {
    window.location.reload();
  }
});

window.addEventListener('hashchange', () => {
  void render();
});
window.addEventListener('popstate', () => {
  void render();
});

// Privacy-preserving visit beacon (once per browser session; zero PII stored)
try {
  if (!sessionStorage.getItem('lid_visit_logged')) {
    sessionStorage.setItem('lid_visit_logged', '1');
    void fetch('/v1/stats/visit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: window.location.pathname || '/' }),
    }).catch(() => {});
  }
} catch {
  // ignore storage errors
}

void render();
