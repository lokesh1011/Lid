import {
  apiRequest,
  copyToClipboard,
  dollarsToMinor,
  escapeHtml,
  formatCents,
  formatTimeRemaining,
  friendlyStatus,
  renderKeyValuesHtml,
  showToast,
} from '../api.js';
import { loadSession, type PrincipalSession } from '../state.js';
import {
  disconnectBaseWallet,
  getConnectedWallet,
  refreshWalletBalances,
  sendBaseMainnetUsdc,
  shortAddress,
} from '../wallet.js';

interface TrustSummary {
  trustScore: number;
  tier: 'TRUSTED' | 'VERIFIED' | 'NEW' | 'FLAGGED';
  completedTasks: number;
  injectionIncidents: number;
  averageRating: number | null;
  ratingCount: number;
}

interface OrgTask {
  id: string;
  roleSlug: string;
  title: string;
  description: string;
  participantKind: string;
  dependsOn: string[];
  status: string;
  payoutMinor: number;
  currency: string;
  workerLinkToken?: string | null;
  principalOtpCode?: string | null;
  approvedParticipantId?: string | null;
  principalRating?: {
    rating: number;
    comment: string;
    participantId: string;
    createdAt: string;
  } | null;
  expiresAt: string;
  acceptance: {
    requirePrincipalApproval: boolean;
    minTrustScore?: number;
    holdback?: { bps: number; durationSeconds: number };
    geoOtp?: { targetLat: number; targetLng: number; maxDistanceMeters: number };
  };
  submissions?: Array<{
    id: string;
    participantId: string;
    participantName?: string;
    participantWalletAddress?: string | null;
    status: string;
    untrustedPayload: Record<string, unknown>;
    proofMetadata: Record<string, unknown>;
    contentHash: string;
    quarantineFlags: string[];
    participantReputation?: TrustSummary;
    gateResult: {
      decision: string;
      checks: Array<{ gate: string; passed: boolean; reason: string }>;
    };
    submittedAt: string;
  }>;
}

interface OrgSummary {
  id: string;
  title: string;
  status: string;
  budgetCapMinor: number;
  currency: string;
  createdAt: string;
}

interface OrgDetailResponse {
  organization: {
    id: string;
    principalId: string;
    title: string;
    description: string;
    currency: string;
    budgetCapMinor: number;
    status: string;
    expiresAt: string;
    dagOrder: string[];
    tasks: OrgTask[];
    balances: {
      lockedMinor: number;
      releasedMinor: number;
      holdbackHeldMinor: number;
      disputedMinor: number;
      refundedMinor: number;
      availableEscrowMinor: number;
      balanced: boolean;
    };
    ledger: Array<{
      id: string;
      taskId: string | null;
      entryType: string;
      amountMinor: number;
      currency: string;
      actorType: string;
      actorId: string;
      reason: string;
      parentEntryId?: string | null;
      createdAt: string;
    }>;
    auditEvents: Array<{
      id: string;
      eventType: string;
      severity: string;
      actorType: string;
      actorId: string;
      details: Record<string, unknown>;
      createdAt: string;
    }>;
  };
}

interface PrincipalDetailResponse {
  principal: {
    id: string;
    name: string;
    budgetCapMinor: number;
    currency: string;
  };
  budgetSummary: {
    budgetCapMinor: number;
    committedMinor: number;
    remainingCapMinor: number;
  };
  organizations: OrgSummary[];
}

function statusBadgeClass(status: string): string {
  switch (status) {
    case 'COMPLETED':
    case 'APPROVED':
    case 'VERIFIED':
    case 'RELEASE':
      return 'badge-completed';
    case 'OPEN':
      return 'badge-open';
    case 'AWAITING_PRINCIPAL_APPROVAL':
    case 'CLAIMED':
    case 'HOLDBACK':
      return 'badge-awaiting';
    case 'REJECTED':
    case 'DISPUTE_HOLD':
    case 'SECURITY_ALERT':
      return 'badge-rejected';
    default:
      return 'badge-blocked';
  }
}

let authTab: 'create' | 'signin' = 'create';

export async function renderPrincipalView(
  container: HTMLElement,
  session: PrincipalSession | null,
  callbacks: {
    onSetSession: (session: PrincipalSession | null) => void;
    onConnectWallet: () => Promise<void>;
    onReverifyWallet: () => Promise<void>;
    onSeedDemo: () => Promise<void>;
    onOpenWorkerLink: (token: string) => void;
    onNavigateCreateOrg: () => void;
    onBrowseOpenJobs: () => void;
    onRefresh: () => Promise<void>;
  },
) {
  if (!session) {
    renderSimpleStartScreen(container, callbacks);
    return;
  }

  container.innerHTML = `
    <main class="shell">
      <div class="loading-card">
        <div class="loading-spinner" aria-hidden="true"></div>
        <div>
          <strong>Loading your jobs…</strong>
          <div style="font-size:13px;color:var(--ink-muted);">Syncing account balance and active steps</div>
        </div>
      </div>
    </main>
  `;

  try {
    const [principalRes, openTasksRes] = await Promise.all([
      apiRequest<PrincipalDetailResponse>(
        'GET',
        `/v1/principals/${encodeURIComponent(session.principalId)}`,
      ),
      apiRequest<{
        tasks: Array<{
          id: string;
          title: string;
          participantKind: 'AI_AGENT' | 'HUMAN_WORKER';
          payoutMinor: number;
          currency: string;
          requiredCapabilities: string[];
        }>;
      }>('GET', '/v1/tasks/open').catch(() => ({ tasks: [] })),
    ]);

    const { principal, budgetSummary, organizations } = principalRes;
    const networkOpenTasks = openTasksRes.tasks ?? [];
    const isWalletAccount = Boolean(
      session.walletAddress || session.principalId.startsWith('pri_w_'),
    );
    const activeOrgId =
      session.activeOrgId && organizations.some((o) => o.id === session.activeOrgId)
        ? session.activeOrgId
        : organizations[0]?.id;

    if (activeOrgId !== session.activeOrgId) {
      callbacks.onSetSession({ ...session, principalName: principal.name, activeOrgId });
    }

    const orgRes = activeOrgId
      ? await apiRequest<OrgDetailResponse>(
          'GET',
          `/v1/orgs/${encodeURIComponent(activeOrgId)}`,
          { principalToken: session.principalAuthToken },
        )
      : null;

    const org = orgRes?.organization ?? null;
    const pendingTasks = org ? org.tasks.filter((t) => t.status === 'AWAITING_PRINCIPAL_APPROVAL') : [];
    const nextOpenTask = org ? org.tasks.find((t) => t.status === 'OPEN') : undefined;
    const securityAlertCount = org
      ? org.auditEvents.filter((e) => e.severity === 'SECURITY_ALERT').length
      : 0;

    const disputedTaskIds = new Set<string>();
    if (org) {
      for (const d of org.ledger.filter((e) => e.entryType === 'DISPUTE_HOLD')) {
        const settled = org.ledger
          .filter((c) => c.parentEntryId === d.id)
          .reduce((sum, c) => sum + c.amountMinor, 0);
        if (d.amountMinor - settled > 0 && d.taskId) {
          disputedTaskIds.add(d.taskId);
        }
      }
    }

    const connectedWallet = getConnectedWallet();

    container.innerHTML = `
      <main class="shell">
        <div class="account-bar">
          <div class="account-meta">
            <strong>${escapeHtml(principal.name)}</strong>
            ${
              isWalletAccount && connectedWallet
                ? `
                  <span class="badge badge-completed mono" title="Live Base Mainnet wallet balance">
                    Wallet: <span id="account-wallet-balance" style="margin-left:4px;">${escapeHtml(connectedWallet.usdcBalanceFormatted)} &middot; ${escapeHtml(connectedWallet.ethBalanceFormatted)}</span>
                  </span>
                  <button id="btn-refresh-wallet-bal" class="btn btn-sm btn-ghost" type="button" title="Refresh on-chain wallet balance" style="padding:4px 8px;">&#8635;</button>
                `
                : isWalletAccount
                  ? `<span class="badge badge-open">Wallet &middot; Base Mainnet</span>`
                  : ''
            }
            <span class="badge badge-blocked">Spending Cap: ${formatCents(budgetSummary.budgetCapMinor, principal.currency)}</span>
            <span style="color:var(--ink-secondary);font-size:12.5px;">
              Available: <strong class="mono">${formatCents(budgetSummary.remainingCapMinor, principal.currency)}</strong>
            </span>
          </div>
          <div class="account-controls">
            <button id="btn-edit-cap" class="btn btn-sm" type="button">Edit Cap</button>
            ${
              !isWalletAccount
                ? `<button id="btn-copy-creds" class="btn btn-sm" type="button">Copy Key</button>`
                : ''
            }
            <button id="btn-new-org" class="btn btn-sm btn-primary" type="button">+ New Job</button>
            <button id="btn-sign-out" class="btn btn-sm btn-ghost" type="button">Sign Out</button>
          </div>
        </div>

        ${
          session.justCreated && !isWalletAccount
            ? `
          <div class="alert alert-warn" style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;">
            <div>
              <strong>Save your secret login key.</strong> You need it to sign back in and approve payouts.
              <div class="mono" style="margin-top:4px;font-size:12px;">ID: ${escapeHtml(session.principalId)} &middot; Key: ${escapeHtml(session.principalAuthToken)}</div>
            </div>
            <div style="display:flex;gap:8px;">
              <button id="btn-banner-copy-token" class="btn btn-sm btn-primary" type="button">Copy Key</button>
              <button id="btn-dismiss-token-banner" class="btn btn-sm" type="button">Got It</button>
            </div>
          </div>
        `
            : ''
        }

        <div id="edit-cap-box" style="display:none;" class="panel">
          <form id="form-edit-cap" style="display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap;">
            <label class="field" style="max-width:220px;">
              Max Account Budget (${escapeHtml(principal.currency)})
              <input id="input-new-cap" type="number" min="1" step="1" value="${Math.round(budgetSummary.budgetCapMinor / 100)}" required />
            </label>
            <button class="btn btn-primary" type="submit">Save Budget</button>
            <button id="btn-cancel-cap" class="btn" type="button">Cancel</button>
          </form>
        </div>

        <div id="console-feedback"></div>

        ${
          organizations.length === 0
            ? `
          <section class="empty-hero-card">
            <img class="empty-hero-art" src="/assets/empty-job.jpg" alt="Task sheet with verified seal and escrow lock" width="240" height="180" />
            <div class="empty-hero-copy">
              <h1>You're signed in. Start your first job.</h1>
              <p>
                Post any custom AI or human task starting from <strong>$0.01</strong>, set a strict spending cap,
                and pay only after automatic checks or your 1-tap approval.
              </p>
              <div class="action-row">
                <button id="btn-first-org" class="btn btn-lg btn-primary" type="button">+ Create Custom Job</button>
                <button id="btn-seed-empty-acct" class="btn btn-lg btn-approve" type="button">Try $650 Interactive Demo</button>
                <button id="btn-browse-open-empty" class="btn btn-lg" type="button">Browse Open Jobs (${networkOpenTasks.length})</button>
              </div>
            </div>
          </section>

          ${
            networkOpenTasks.length > 0
              ? `
            <section class="panel" style="margin-top:20px;">
              <div class="panel-header">
                <div>
                  <h2 class="panel-title">Live Open Jobs on LID (${networkOpenTasks.length})</h2>
                  <p class="panel-sub">Real active jobs waiting for AI agents or human workers right now.</p>
                </div>
                <button id="btn-see-all-open" class="btn btn-sm" type="button">View All &rarr;</button>
              </div>
              <div class="open-preview-grid">
                ${networkOpenTasks
                  .slice(0, 4)
                  .map(
                    (t) => `
                  <div class="open-preview-card">
                    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">
                      <span class="badge ${t.participantKind === 'AI_AGENT' ? 'badge-open' : 'badge-blocked'}">
                        ${t.participantKind === 'AI_AGENT' ? 'AI Agent' : 'Human'}
                      </span>
                      <strong class="mono" style="color:var(--accent-emerald);font-size:15px;">
                        ${formatCents(t.payoutMinor, t.currency)}
                      </strong>
                    </div>
                    <strong style="font-size:14.5px;margin-top:6px;display:block;">${escapeHtml(t.title)}</strong>
                    <div class="chip-row" style="margin-top:8px;">
                      ${t.requiredCapabilities
                        .slice(0, 2)
                        .map((c) => `<span class="skill-chip">${escapeHtml(c)}</span>`)
                        .join('')}
                    </div>
                  </div>
                `,
                  )
                  .join('')}
              </div>
            </section>
          `
              : ''
          }
        `
            : org
              ? `
          <div class="page-header">
            <div>
              ${
                organizations.length > 1
                  ? `
                <div style="margin-bottom:8px;">
                  <select id="select-org" aria-label="Switch Job" style="width:auto;min-width:250px;font-weight:600;">
                    ${organizations
                      .map(
                        (o) => `
                      <option value="${escapeHtml(o.id)}" ${o.id === org.id ? 'selected' : ''}>
                        ${escapeHtml(o.title)} (${escapeHtml(friendlyStatus(o.status))} &middot; ${formatCents(o.budgetCapMinor, o.currency)})
                      </option>
                    `,
                      )
                      .join('')}
                  </select>
                </div>
              `
                  : ''
              }
              <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
                <h1>${escapeHtml(org.title)}</h1>
                <span class="badge ${statusBadgeClass(org.status)}">${escapeHtml(friendlyStatus(org.status))}</span>
                ${
                  org.currency === 'USDC'
                    ? `<span class="badge badge-open">Base Mainnet USDC &middot; Live Money</span>`
                    : `<span class="badge badge-blocked">Sandbox USD</span>`
                }
              </div>
              <p>${escapeHtml(org.description || 'Budget-capped multi-step job')} &middot; Time left: <span class="mono">${escapeHtml(formatTimeRemaining(org.expiresAt))}</span></p>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button id="btn-refresh-console" class="btn btn-sm" type="button">Refresh</button>
              ${
                org.status === 'ACTIVE'
                  ? `<button id="btn-close-org" class="btn btn-sm btn-danger" type="button">Close &amp; Refund Unused</button>`
                  : ''
              }
            </div>
          </div>

          <section class="metrics-grid" aria-label="Job Money Summary">
            <div class="metric-card">
              <div class="metric-label">Budget Locked in Escrow</div>
              <div class="metric-value">${formatCents(org.balances.lockedMinor, org.currency)}</div>
              <div class="metric-note">Hard max limit — AI can never spend more</div>
            </div>
            <div class="metric-card">
              <div class="metric-label">Paid Out</div>
              <div class="metric-value" style="color:var(--accent-emerald)">${formatCents(org.balances.releasedMinor, org.currency)}</div>
              <div class="metric-note">
                ${
                  org.balances.holdbackHeldMinor > 0
                    ? `Warranty hold: ${formatCents(org.balances.holdbackHeldMinor, org.currency)}`
                    : org.balances.disputedMinor > 0
                      ? `In dispute: ${formatCents(org.balances.disputedMinor, org.currency)}`
                      : 'Only released after proof'
                }
              </div>
            </div>
            <div class="metric-card">
              <div class="metric-label">${org.status === 'ACTIVE' ? 'Remaining (Auto-Refunds)' : 'Refunded to You'}</div>
              <div class="metric-value">${formatCents(org.status === 'ACTIVE' ? org.balances.availableEscrowMinor : org.balances.refundedMinor, org.currency)}</div>
              <div class="metric-note">${org.balances.refundedMinor > 0 ? `Refunded so far: ${formatCents(org.balances.refundedMinor, org.currency)}` : 'Unused balance returns automatically'}</div>
            </div>
          </section>

          ${
            pendingTasks.length === 0 && nextOpenTask && org.status === 'ACTIVE'
              ? `
            <div class="next-step-banner">
              <div>
                <h2>Next Step: ${escapeHtml(nextOpenTask.title)}</h2>
                <p>
                  ${
                    nextOpenTask.principalOtpCode
                      ? `Open the worker link to test or share it with your technician. Read them code <strong class="mono">${escapeHtml(nextOpenTask.principalOtpCode)}</strong> when they arrive.`
                      : nextOpenTask.participantKind === 'AI_AGENT'
                        ? `Ready for an AI agent via MCP/API — or open the step link to test it yourself.`
                        : `Ready for your worker — open or copy the job link below.`
                  }
                </p>
              </div>
              ${
                nextOpenTask.workerLinkToken
                  ? `
                <div style="display:flex;gap:8px;flex-wrap:wrap;">
                  <button class="btn btn-approve" data-worker-token="${escapeHtml(nextOpenTask.workerLinkToken)}" type="button">
                    ${nextOpenTask.participantKind === 'AI_AGENT' ? 'Open Step View' : 'Open Worker View'}
                  </button>
                  <button class="btn" data-copy-text="${escapeHtml(`${window.location.origin}/worker/${encodeURIComponent(nextOpenTask.workerLinkToken)}`)}" data-copy-label="Shareable job link copied!" type="button">
                    Copy Link
                  </button>
                </div>
              `
                  : ''
              }
            </div>
          `
              : ''
          }

          ${
            pendingTasks.length > 0
              ? `
            <section class="panel" style="border-color:#99d5cc;background:#fcfffe;">
              <div class="panel-header">
                <div>
                  <h2 class="panel-title">Waiting for Your 1-Tap Approval (${pendingTasks.length})</h2>
                  <p class="panel-sub">All automatic checks passed. Review the submitted work below before releasing payment.</p>
                </div>
              </div>
              ${pendingTasks
                .map((task) => {
                  const sub = task.submissions?.find((s) => s.status === 'AWAITING_PRINCIPAL_APPROVAL');
                  if (!sub) {
                    return `
                      <div style="border:1px solid var(--border-hairline);border-radius:var(--radius-md);padding:16px;margin-bottom:12px;background:var(--bg-surface);display:flex;justify-content:space-between;align-items:center;gap:14px;flex-wrap:wrap;">
                        <div>
                          <strong style="font-size:15px;display:block;margin-bottom:4px;">${escapeHtml(task.title)} &mdash; ${formatCents(task.payoutMinor, org.currency)}</strong>
                          <span style="font-size:13px;color:var(--ink-secondary);">
                            Your wallet session was refreshed in another login. Re-verify once (free, no gas) to view the submitted work and approve payment.
                          </span>
                        </div>
                        <button class="btn btn-primary" data-reverify-wallet="true" type="button">
                          Re-Verify Wallet to Approve
                        </button>
                      </div>
                    `;
                  }
                  const holdbackBps = task.acceptance.holdback?.bps ?? 0;
                  const holdbackMinor = Math.floor((task.payoutMinor * holdbackBps) / 10_000);
                  const immediateMinor = task.payoutMinor - holdbackMinor;
                  const rep = sub.participantReputation;
                  return `
                    <div style="border:1px solid var(--border-hairline);border-radius:var(--radius-md);padding:16px;margin-bottom:12px;background:var(--bg-surface);">
                      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap;margin-bottom:12px;">
                        <div>
                          <h3 style="margin:0 0 4px;font-size:16px;">${escapeHtml(task.title)}</h3>
                          <div style="font-size:13px;color:var(--ink-secondary);display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                            <span>Pay now: <strong class="mono">${formatCents(immediateMinor, org.currency)}</strong></span>
                            ${holdbackMinor > 0 ? `<span>&middot; ${holdbackBps / 100}% warranty hold: <strong class="mono">${formatCents(holdbackMinor, org.currency)}</strong></span>` : ''}
                            ${
                              rep
                                ? `<span class="badge ${rep.tier === 'FLAGGED' ? 'badge-rejected' : rep.tier === 'TRUSTED' || rep.tier === 'VERIFIED' ? 'badge-completed' : 'badge-open'}">
                                    Trust ${rep.trustScore}/100 (${escapeHtml(rep.tier)})${rep.averageRating !== null ? ` &middot; &#9733; ${rep.averageRating.toFixed(1)}` : ''}
                                  </span>`
                                : ''
                            }
                            ${
                              org.currency === 'USDC'
                                ? sub.participantWalletAddress
                                  ? `<span class="badge badge-open mono">To: ${escapeHtml(shortAddress(sub.participantWalletAddress))}</span>`
                                  : `<span class="badge badge-rejected">Worker missing 0x wallet</span>`
                                : ''
                            }
                          </div>
                        </div>
                        <div style="display:flex;gap:8px;flex-wrap:wrap;">
                          <button
                            class="btn btn-approve"
                            data-approve-task="${escapeHtml(task.id)}"
                            data-sub-id="${escapeHtml(sub.id)}"
                            data-currency="${escapeHtml(org.currency)}"
                            data-wallet="${escapeHtml(sub.participantWalletAddress ?? '')}"
                            data-immediate-minor="${immediateMinor}"
                            type="button"
                          >
                            ${
                              org.currency === 'USDC'
                                ? `Approve &amp; Pay ${formatCents(immediateMinor, 'USDC')}`
                                : `Approve &amp; Pay ${formatCents(immediateMinor, org.currency)}`
                            }
                          </button>
                          <button class="btn btn-danger" data-reject-task="${escapeHtml(task.id)}" data-sub-id="${escapeHtml(sub.id)}" type="button">
                            Reject
                          </button>
                        </div>
                      </div>

                      <div style="margin-bottom:10px;">
                        <div style="font-size:11.5px;font-weight:700;color:var(--accent-amber);text-transform:uppercase;margin-bottom:6px;">
                          Submitted Work (Isolated Untrusted Data)
                        </div>
                        ${renderKeyValuesHtml(sub.untrustedPayload)}
                      </div>

                      <details class="sub-drawer">
                        <summary>Verification checks (${sub.gateResult.checks.filter((c) => c.passed).length} passed)</summary>
                        <div class="gate-list">
                          ${sub.gateResult.checks
                            .map(
                              (g) => `
                            <div class="gate-item">
                              <span><strong class="mono">${escapeHtml(g.gate)}</strong> &mdash; ${escapeHtml(g.reason)}</span>
                              <span class="badge ${g.passed ? 'badge-completed' : g.gate === 'PRINCIPAL_APPROVAL' ? 'badge-awaiting' : 'badge-rejected'}">
                                ${g.passed ? 'PASS' : g.gate === 'PRINCIPAL_APPROVAL' ? 'WAITING' : 'FAIL'}
                              </span>
                            </div>
                          `,
                            )
                            .join('')}
                        </div>
                      </details>
                    </div>
                  `;
                })
                .join('')}
            </section>
          `
              : ''
          }

          <section class="panel" aria-label="Job Steps">
            <div class="panel-header">
              <div>
                <h2 class="panel-title">Job Steps (${org.tasks.filter((t) => t.status === 'COMPLETED').length} of ${org.tasks.length} done)</h2>
                <p class="panel-sub">Each step automatically unlocks the next once verified.</p>
              </div>
            </div>

            <div class="steps-list">
              ${org.tasks
                .map((task, idx) => {
                  const hasDispute = disputedTaskIds.has(task.id);
                  const isDone = task.status === 'COMPLETED';
                  const isActive = task.status === 'OPEN' || task.status === 'CLAIMED' || task.status === 'AWAITING_PRINCIPAL_APPROVAL';
                  const shareUrl = task.workerLinkToken
                    ? `${window.location.origin}/worker/${encodeURIComponent(task.workerLinkToken)}`
                    : '';
                  return `
                <article class="job-step-card ${isActive ? 'is-active' : ''}">
                  <div class="job-step-head">
                    <div class="job-step-title-wrap">
                      <div class="job-step-num ${isDone ? 'done' : ''}">${isDone ? '&#10003;' : idx + 1}</div>
                      <div>
                        <div style="font-weight:700;font-size:15px;">${escapeHtml(task.title)}</div>
                        <div style="font-size:12.5px;color:var(--ink-secondary);">
                          ${task.participantKind === 'AI_AGENT' ? 'AI Agent' : 'Human Worker'}
                          &middot; <strong class="mono">${formatCents(task.payoutMinor, task.currency)}</strong>
                          ${task.acceptance.holdback ? ` (${task.acceptance.holdback.bps / 100}% warranty hold)` : ''}
                          ${task.acceptance.minTrustScore !== undefined ? ` &middot; Min Trust ${task.acceptance.minTrustScore}+` : ''}
                        </div>
                      </div>
                    </div>
                    <span class="badge ${statusBadgeClass(task.status)}">${escapeHtml(friendlyStatus(task.status))}</span>
                  </div>

                  <div style="font-size:13.5px;color:var(--ink-secondary);">${escapeHtml(task.description)}</div>

                  ${
                    task.principalOtpCode && !isDone
                      ? `
                    <div>
                      <div class="otp-pill">
                        <span style="font-size:12px;color:var(--ink-secondary);">Your secret on-site code:</span>
                        <span class="otp-code">${escapeHtml(task.principalOtpCode)}</span>
                        <button class="btn btn-sm" data-copy-text="${escapeHtml(task.principalOtpCode)}" data-copy-label="On-site code copied!" type="button">Copy</button>
                      </div>
                    </div>
                  `
                      : ''
                  }

                  ${
                    task.workerLinkToken && (task.status === 'OPEN' || task.status === 'CLAIMED')
                      ? `
                    <div style="display:flex;gap:8px;flex-wrap:wrap;">
                      <button class="btn btn-sm btn-primary" data-worker-token="${escapeHtml(task.workerLinkToken)}" type="button">
                        ${task.participantKind === 'AI_AGENT' ? 'Open Step View' : 'Open Worker View'}
                      </button>
                      <button class="btn btn-sm" data-copy-text="${escapeHtml(shareUrl)}" data-copy-label="Job link copied!" type="button">
                        Copy Share Link
                      </button>
                    </div>
                  `
                      : ''
                  }

                  ${
                    isDone && task.approvedParticipantId
                      ? task.principalRating
                        ? `
                      <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:12.5px;">
                        <span class="badge badge-completed">
                          ${'&#9733;'.repeat(task.principalRating.rating)}${'&#9734;'.repeat(5 - task.principalRating.rating)} Rated
                        </span>
                        ${task.principalRating.comment ? `<span style="color:var(--ink-secondary);">&ldquo;${escapeHtml(task.principalRating.comment)}&rdquo;</span>` : ''}
                      </div>
                    `
                        : `
                      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding-top:6px;border-top:1px solid var(--border-hairline);">
                        <span style="font-size:12px;font-weight:600;color:var(--ink-secondary);">Rate this ${task.participantKind === 'AI_AGENT' ? 'AI Agent' : 'Worker'}:</span>
                        <select data-rate-score="${escapeHtml(task.id)}" aria-label="Star rating" style="width:auto;padding:5px 8px;font-size:12px;">
                          <option value="5">&#9733;&#9733;&#9733;&#9733;&#9733; (5)</option>
                          <option value="4">&#9733;&#9733;&#9733;&#9733; (4)</option>
                          <option value="3">&#9733;&#9733;&#9733; (3)</option>
                          <option value="2">&#9733;&#9733; (2)</option>
                          <option value="1">&#9733; (1)</option>
                        </select>
                        <input data-rate-comment="${escapeHtml(task.id)}" type="text" placeholder="Short review (optional)" style="flex:1;min-width:140px;max-width:260px;padding:5px 8px;font-size:12px;" />
                        <button class="btn btn-sm btn-primary" data-rate-task="${escapeHtml(task.id)}" type="button">Save Rating</button>
                      </div>
                    `
                      : ''
                  }

                  ${
                    isDone && task.acceptance.holdback && org.balances.holdbackHeldMinor > 0 && !hasDispute
                      ? `
                    <div>
                      <button class="btn btn-sm btn-danger" data-dispute-task="${escapeHtml(task.id)}" type="button">
                        Report Issue (Freeze Warranty Hold)
                      </button>
                    </div>
                  `
                      : ''
                  }

                  ${
                    hasDispute
                      ? `
                    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding-top:8px;border-top:1px solid var(--border-hairline);">
                      <span class="badge badge-dispute">Warranty Hold Frozen</span>
                      <button class="btn btn-sm btn-danger" data-resolve-task="${escapeHtml(task.id)}" data-resolution="REFUND_PRINCIPAL" type="button">
                        Refund Me
                      </button>
                      <button class="btn btn-sm btn-approve" data-resolve-task="${escapeHtml(task.id)}" data-resolution="RELEASE_WORKER" type="button">
                        Release to Worker
                      </button>
                    </div>
                  `
                      : ''
                  }
                </article>
              `;
                })
                .join('')}
            </div>
          </section>

          <details class="drawer">
            <summary>
              <span>Escrow Ledger &amp; Security Log</span>
              <span style="display:flex;gap:6px;align-items:center;">
                <span class="badge badge-blocked">${org.ledger.length} payments</span>
                ${
                  securityAlertCount > 0
                    ? `<span class="badge badge-rejected">${securityAlertCount} blocked attack${securityAlertCount === 1 ? '' : 's'}</span>`
                    : `<span class="badge badge-completed">0 alerts</span>`
                }
              </span>
            </summary>

            <div style="margin-top:16px;display:grid;gap:18px;">
              <div>
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;flex-wrap:wrap;gap:8px;">
                  <strong style="font-size:13.5px;">Append-Only Money Ledger (${org.balances.balanced ? 'Balanced' : 'Check'})</strong>
                  <button id="btn-run-sweep" class="btn btn-sm" type="button">Run Auto-Refund / Holdback Check</button>
                </div>
                <div class="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Action</th>
                        <th>Amount</th>
                        <th>Who</th>
                        <th>Details</th>
                      </tr>
                    </thead>
                    <tbody>
                      ${org.ledger
                        .map((e) => {
                          const explorerMatch = e.reason.match(
                            /https:\/\/(?:basescan\.org|arbiscan\.io)\/tx\/0x[a-fA-F0-9]{64}/,
                          );
                          const isArb = explorerMatch?.[0].includes('arbiscan.io') ?? false;
                          const cleanReason = explorerMatch
                            ? e.reason.replace(
                                /\s*\|\s*(?:Base Mainnet|Arbitrum One) USDC tx:\s*https:\/\/(?:basescan\.org|arbiscan\.io)\/tx\/0x[a-fA-F0-9]{64}/,
                                '',
                              )
                            : e.reason;
                          return `
                        <tr>
                          <td><span class="badge ${statusBadgeClass(e.entryType)}">${escapeHtml(e.entryType)}</span></td>
                          <td class="mono"><strong>${formatCents(e.amountMinor, e.currency)}</strong></td>
                          <td style="font-size:12px;">${escapeHtml(e.actorType)}</td>
                          <td style="font-size:12px;color:var(--ink-secondary);">
                            ${escapeHtml(cleanReason)}
                            ${
                              explorerMatch
                                ? ` <a href="${escapeHtml(explorerMatch[0])}" target="_blank" rel="noopener" style="color:var(--accent-blue);font-weight:600;">View on ${isArb ? 'Arbiscan' : 'BaseScan'} &#8599;</a>`
                                : ''
                            }
                          </td>
                        </tr>
                      `;
                        })
                        .join('')}
                    </tbody>
                  </table>
                </div>
              </div>

              <div>
                <strong style="font-size:13.5px;display:block;margin-bottom:8px;">Security &amp; Activity Log</strong>
                <div class="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Level</th>
                        <th>Event</th>
                      </tr>
                    </thead>
                    <tbody>
                      ${org.auditEvents
                        .slice()
                        .reverse()
                        .map(
                          (ev) => `
                        <tr>
                          <td><span class="badge ${ev.severity === 'SECURITY_ALERT' ? 'badge-rejected' : ev.severity === 'WARN' ? 'badge-awaiting' : 'badge-blocked'}">${escapeHtml(ev.severity === 'SECURITY_ALERT' ? 'BLOCKED' : ev.severity)}</span></td>
                          <td>
                            <div class="mono" style="font-size:12px;font-weight:600;">${escapeHtml(ev.eventType)}</div>
                            <div style="font-size:11.5px;color:var(--ink-muted);">${escapeHtml(JSON.stringify(ev.details).slice(0, 120))}</div>
                          </td>
                        </tr>
                      `,
                        )
                        .join('')}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          </details>
        `
              : ''
        }
      </main>
    `;

    const setFeedback = (type: 'success' | 'error' | 'info', msg: string) => {
      const box = container.querySelector('#console-feedback');
      if (box) box.innerHTML = `<div class="alert alert-${type}">${escapeHtml(msg)}</div>`;
    };

    container.querySelector('#btn-new-org')?.addEventListener('click', callbacks.onNavigateCreateOrg);
    container.querySelector('#btn-first-org')?.addEventListener('click', callbacks.onNavigateCreateOrg);
    container.querySelector('#btn-seed-empty-acct')?.addEventListener('click', () => void callbacks.onSeedDemo());
    container.querySelector('#btn-browse-open-empty')?.addEventListener('click', callbacks.onBrowseOpenJobs);
    container.querySelector('#btn-see-all-open')?.addEventListener('click', callbacks.onBrowseOpenJobs);
    container.querySelectorAll('.open-preview-card').forEach((card) => {
      card.addEventListener('click', callbacks.onBrowseOpenJobs);
    });

    container.querySelector('#btn-refresh-wallet-bal')?.addEventListener('click', async () => {
      const btn = container.querySelector<HTMLButtonElement>('#btn-refresh-wallet-bal');
      if (btn) btn.disabled = true;
      try {
        const updated = await refreshWalletBalances();
        if (updated) {
          showToast(
            `Wallet balance: ${updated.usdcBalanceFormatted} · ${updated.ethBalanceFormatted}`,
            'info',
          );
        }
      } catch {
        showToast('Could not fetch Base RPC balance right now', 'error');
      } finally {
        if (btn) btn.disabled = false;
      }
    });

    container.querySelector('#btn-sign-out')?.addEventListener('click', () => {
      if (isWalletAccount) {
        disconnectBaseWallet();
      }
      callbacks.onSetSession(null);
      showToast('Signed out', 'info');
      void callbacks.onRefresh();
    });

    container.querySelector('#btn-copy-creds')?.addEventListener('click', async () => {
      await copyToClipboard(`Account ID: ${session.principalId}\nSecret Key: ${session.principalAuthToken}`);
      showToast('Account ID & Secret Key copied', 'success');
    });

    container.querySelector('#btn-banner-copy-token')?.addEventListener('click', async () => {
      await copyToClipboard(`Account ID: ${session.principalId}\nSecret Key: ${session.principalAuthToken}`);
      showToast('Secret Key copied — keep it private!', 'success');
    });

    container.querySelector('#btn-dismiss-token-banner')?.addEventListener('click', () => {
      callbacks.onSetSession({ ...session, justCreated: false });
      void callbacks.onRefresh();
    });

    const editCapBox = container.querySelector<HTMLElement>('#edit-cap-box');
    container.querySelector('#btn-edit-cap')?.addEventListener('click', () => {
      if (editCapBox) editCapBox.style.display = editCapBox.style.display === 'none' ? 'block' : 'none';
    });
    container.querySelector('#btn-cancel-cap')?.addEventListener('click', () => {
      if (editCapBox) editCapBox.style.display = 'none';
    });
    container.querySelector('#form-edit-cap')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const val = Number((container.querySelector('#input-new-cap') as HTMLInputElement).value);
        const budgetCapMinor = dollarsToMinor(val);
        await apiRequest('PATCH', `/v1/principals/${encodeURIComponent(session.principalId)}/budget`, {
          principalToken: session.principalAuthToken,
          body: { budgetCapMinor },
        });
        showToast(`Budget limit updated to ${formatCents(budgetCapMinor, principal.currency)}`, 'success');
        await callbacks.onRefresh();
      } catch (err) {
        setFeedback('error', (err as Error).message);
      }
    });

    container.querySelector<HTMLSelectElement>('#select-org')?.addEventListener('change', (e) => {
      const nextOrgId = (e.target as HTMLSelectElement).value;
      callbacks.onSetSession({ ...session, activeOrgId: nextOrgId });
      void callbacks.onRefresh();
    });

    container.querySelector('#btn-refresh-console')?.addEventListener('click', () => void callbacks.onRefresh());

    container.querySelector('#btn-run-sweep')?.addEventListener('click', async () => {
      try {
        const res = await apiRequest<{ report: Record<string, unknown> }>('POST', '/v1/maintenance/sweep');
        showToast(`Auto-check complete: ${JSON.stringify(res.report)}`, 'info');
        await callbacks.onRefresh();
      } catch (err) {
        setFeedback('error', (err as Error).message);
      }
    });

    if (org) {
      container.querySelector('#btn-close-org')?.addEventListener('click', async () => {
        try {
          await apiRequest('POST', `/v1/orgs/${encodeURIComponent(org.id)}/close`, {
            principalToken: session.principalAuthToken,
            body: { reason: 'Closed by owner' },
          });
          showToast('Job closed & unused budget refunded', 'success');
          await callbacks.onRefresh();
        } catch (err) {
          setFeedback('error', (err as Error).message);
        }
      });
    }

    container.querySelectorAll<HTMLButtonElement>('[data-copy-text]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await copyToClipboard(btn.dataset.copyText ?? '');
        showToast(btn.dataset.copyLabel ?? 'Copied', 'success');
      });
    });

    container.querySelectorAll<HTMLButtonElement>('[data-worker-token]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const token = btn.dataset.workerToken;
        if (token) callbacks.onOpenWorkerLink(token);
      });
    });

    container.querySelectorAll<HTMLButtonElement>('[data-reverify-wallet]').forEach((btn) => {
      btn.addEventListener('click', () => {
        void callbacks.onReverifyWallet();
      });
    });

    container.querySelectorAll<HTMLButtonElement>('[data-approve-task]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const taskId = btn.dataset.approveTask!;
        const submissionId = btn.dataset.subId;
        const currency = btn.dataset.currency ?? 'USD';
        const workerWallet = btn.dataset.wallet ?? '';
        const immediateMinor = Number(btn.dataset.immediateMinor ?? 0);
        const originalLabel = btn.textContent?.trim() || 'Approve & Pay';
        btn.disabled = true;
        try {
          let onChainTxHash: string | undefined;
          let onChainId: number | undefined;
          let onChainName = 'Base Mainnet';
          if (currency === 'USDC') {
            if (!workerWallet) {
              throw new Error(
                'This worker has not registered a Base/Arbitrum EVM wallet address (0x...). Ask them to register with a wallet address first.',
              );
            }
            btn.textContent = 'Confirm in Wallet (USDC)...';
            const tx = await sendBaseMainnetUsdc(workerWallet, immediateMinor);
            onChainTxHash = tx.txHash;
            onChainId = tx.chainId;
            onChainName = tx.chainName;
            btn.textContent = `Verifying on ${onChainName}...`;
          }

          const latestToken = loadSession()?.principalAuthToken ?? session.principalAuthToken;
          await apiRequest('POST', `/v1/tasks/${encodeURIComponent(taskId)}/approve`, {
            principalToken: latestToken,
            body: {
              submissionId,
              note: currency === 'USDC' ? `1-Tap ${onChainName} USDC settlement` : '1-Tap approved by owner',
              ...(onChainTxHash ? { onChainTxHash } : {}),
              ...(onChainId ? { chainId: onChainId } : {}),
            },
          });
          showToast(
            currency === 'USDC'
              ? `Real ${onChainName} USDC payment verified & settled!`
              : 'Approved & payment released!',
            'success',
          );
          await callbacks.onRefresh();
        } catch (err) {
          btn.disabled = false;
          btn.textContent = originalLabel;
          const msg = (err as Error).message || 'Payment could not be completed.';
          setFeedback('error', msg);
          showToast(msg, 'error');
          container.querySelector('#console-feedback')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      });
    });

    container.querySelectorAll<HTMLButtonElement>('[data-reject-task]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const taskId = btn.dataset.rejectTask!;
        const submissionId = btn.dataset.subId;
        btn.disabled = true;
        try {
          await apiRequest('POST', `/v1/tasks/${encodeURIComponent(taskId)}/reject`, {
            principalToken: session.principalAuthToken,
            body: { submissionId, reason: 'Rejected by owner', reopenTask: true },
          });
          showToast('Work rejected & step reopened ($0 paid)', 'info');
          await callbacks.onRefresh();
        } catch (err) {
          btn.disabled = false;
          setFeedback('error', (err as Error).message);
        }
      });
    });

    container.querySelectorAll<HTMLButtonElement>('[data-dispute-task]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const taskId = btn.dataset.disputeTask!;
        btn.disabled = true;
        try {
          await apiRequest('POST', `/v1/tasks/${encodeURIComponent(taskId)}/dispute`, {
            principalToken: session.principalAuthToken,
            body: { reason: 'Issue reported during warranty window' },
          });
          showToast('Warranty hold frozen pending your resolution', 'info');
          await callbacks.onRefresh();
        } catch (err) {
          btn.disabled = false;
          setFeedback('error', (err as Error).message);
        }
      });
    });

    container.querySelectorAll<HTMLButtonElement>('[data-resolve-task]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const taskId = btn.dataset.resolveTask!;
        const resolution = btn.dataset.resolution as 'REFUND_PRINCIPAL' | 'RELEASE_WORKER';
        btn.disabled = true;
        try {
          await apiRequest('POST', `/v1/tasks/${encodeURIComponent(taskId)}/dispute/resolve`, {
            principalToken: session.principalAuthToken,
            body: {
              resolution,
              reason: resolution === 'REFUND_PRINCIPAL' ? 'Refunded to owner' : 'Released to worker',
            },
          });
          showToast(resolution === 'REFUND_PRINCIPAL' ? 'Refunded to your balance' : 'Released to worker', 'success');
          await callbacks.onRefresh();
        } catch (err) {
          btn.disabled = false;
          setFeedback('error', (err as Error).message);
        }
      });
    });

    container.querySelectorAll<HTMLButtonElement>('[data-rate-task]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const taskId = btn.dataset.rateTask!;
        const scoreEl = container.querySelector<HTMLSelectElement>(`[data-rate-score="${taskId}"]`);
        const commentEl = container.querySelector<HTMLInputElement>(`[data-rate-comment="${taskId}"]`);
        const rating = Number(scoreEl?.value ?? 5);
        const comment = commentEl?.value.trim() ?? '';
        btn.disabled = true;
        try {
          const res = await apiRequest<{ reputation: { trustScore: number; tier: string } }>(
            'POST',
            `/v1/tasks/${encodeURIComponent(taskId)}/rate`,
            {
              principalToken: session.principalAuthToken,
              body: { rating, comment },
            },
          );
          showToast(`Saved ${rating}★ rating — Trust Score is now ${res.reputation.trustScore}/100`, 'success');
          await callbacks.onRefresh();
        } catch (err) {
          btn.disabled = false;
          setFeedback('error', (err as Error).message);
        }
      });
    });
  } catch (err) {
    container.innerHTML = `
      <main class="shell-narrow">
        <div class="alert alert-error">
          Could not load your jobs (${escapeHtml((err as Error).message)}).
        </div>
        <div style="display:flex;gap:10px;flex-wrap:wrap;">
          <button id="btn-retry-principal" class="btn btn-primary" type="button">Retry</button>
          <button id="btn-clear-stale" class="btn" type="button">Sign Out</button>
          <button id="btn-retry-seed" class="btn" type="button">Try Live Demo ($650)</button>
        </div>
      </main>
    `;
    container.querySelector('#btn-retry-principal')?.addEventListener('click', () => void callbacks.onRefresh());
    container.querySelector('#btn-clear-stale')?.addEventListener('click', () => {
      callbacks.onSetSession(null);
      void callbacks.onRefresh();
    });
    container.querySelector('#btn-retry-seed')?.addEventListener('click', () => void callbacks.onSeedDemo());
  }
}

function renderSimpleStartScreen(
  container: HTMLElement,
  callbacks: {
    onSetSession: (session: PrincipalSession | null) => void;
    onConnectWallet: () => Promise<void>;
    onSeedDemo: () => Promise<void>;
    onBrowseOpenJobs: () => void;
    onRefresh: () => Promise<void>;
  },
) {
  const draw = () => {
    container.innerHTML = `
      <main class="shell">
        <section class="editorial-hero">
          <div class="editorial-hero-copy">
            <h1>Pay AI agents &amp; humans only when work is verified.</h1>
            <p class="hero-lead">
              Set a hard spending cap, let AI agents and humans complete each step, and release payment
              only after automatic proof checks or your 1-tap approval.
            </p>
            <div class="action-row">
              <button id="btn-hero-wallet" class="btn btn-lg btn-primary" type="button">
                Connect Wallet
              </button>
              <button id="btn-hero-demo" class="btn btn-lg btn-approve" type="button">
                Try Interactive Demo
              </button>
            </div>
            <div class="hero-footnote">
              <span>Gasless wallet sign-in &middot; Base USDC or Sandbox USD</span>
              <button id="btn-hero-browse" class="link-btn" type="button">Browse Open Jobs &rarr;</button>
            </div>
          </div>
          <div class="editorial-hero-media">
            <img
              src="/assets/hero-escrow.jpg"
              alt="AI agent and human verification bridged by an escrow shield"
              width="640"
              height="360"
            />
          </div>
        </section>

        <section class="how-strip" aria-label="How LID works">
          <div class="how-item">
            <span class="how-num">01</span>
            <div>
              <strong>Lock a strict budget</strong>
              <p>Post any custom job from $0.01 with a hard spending cap and auto-refund timer.</p>
            </div>
          </div>
          <div class="how-item">
            <span class="how-num">02</span>
            <div>
              <strong>Verify every step</strong>
              <p>Checks run automatically via JSON schemas, GPS, photo hashes, and on-site codes.</p>
            </div>
          </div>
          <div class="how-item">
            <span class="how-num">03</span>
            <div>
              <strong>Approve in 1 tap</strong>
              <p>Agents never move money on their own. You approve payouts and keep unused funds.</p>
            </div>
          </div>
        </section>

        <details class="drawer" style="margin-top:20px;">
          <summary>
            <span>No crypto wallet? Use Sandbox USD Mode</span>
            <span style="font-size:12px;color:var(--ink-muted);font-weight:500;">Instant test balance</span>
          </summary>
          <div style="margin-top:16px;">
            <div class="subtabs">
              <button id="auth-tab-create" class="subtab ${authTab === 'create' ? 'active' : ''}" type="button">
                Create Sandbox Account
              </button>
              <button id="auth-tab-signin" class="subtab ${authTab === 'signin' ? 'active' : ''}" type="button">
                Sign In with Key
              </button>
            </div>

            <div id="onboarding-feedback"></div>

            ${
              authTab === 'create'
                ? `
              <form id="form-create-principal" class="form-grid">
                <div class="form-row-2">
                  <label class="field">
                    Your Name
                    <input id="reg-name" type="text" placeholder="e.g. Elena Vance" required />
                  </label>
                  <label class="field">
                    Max Spending Limit (USD)
                    <input id="reg-cap" type="number" min="10" step="1" value="1500" required />
                  </label>
                </div>
                <button class="btn btn-primary" type="submit">Create Sandbox Account</button>
              </form>
            `
                : `
              <form id="form-signin-principal" class="form-grid">
                <div class="form-row-2">
                  <label class="field">
                    Account ID
                    <input id="login-id" type="text" placeholder="pri_..." required />
                  </label>
                  <label class="field">
                    Secret Key
                    <input id="login-token" type="password" placeholder="lid_ptok_..." required />
                  </label>
                </div>
                <button class="btn btn-primary" type="submit">Sign In</button>
              </form>
            `
            }
          </div>
        </details>
      </main>
    `;

    const setError = (msg: string) => {
      const box = container.querySelector('#onboarding-feedback');
      if (box) box.innerHTML = `<div class="alert alert-error">${escapeHtml(msg)}</div>`;
    };

    container.querySelector('#btn-hero-wallet')?.addEventListener('click', () => {
      void callbacks.onConnectWallet();
    });
    container.querySelector('#btn-hero-demo')?.addEventListener('click', () => void callbacks.onSeedDemo());
    container.querySelector('#btn-hero-browse')?.addEventListener('click', callbacks.onBrowseOpenJobs);
    container.querySelector('#auth-tab-create')?.addEventListener('click', () => {
      authTab = 'create';
      draw();
      const details = container.querySelector('details');
      if (details) details.open = true;
    });
    container.querySelector('#auth-tab-signin')?.addEventListener('click', () => {
      authTab = 'signin';
      draw();
      const details = container.querySelector('details');
      if (details) details.open = true;
    });

    container.querySelector('#form-create-principal')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const name = (container.querySelector('#reg-name') as HTMLInputElement).value.trim();
        const capDollars = Number((container.querySelector('#reg-cap') as HTMLInputElement).value);
        const res = await apiRequest<{
          principal: { id: string; name: string };
          authToken: string;
        }>('POST', '/v1/principals', {
          body: { name, budgetCapMinor: dollarsToMinor(capDollars), currency: 'USD' },
        });
        callbacks.onSetSession({
          principalId: res.principal.id,
          principalAuthToken: res.authToken,
          principalName: res.principal.name,
          justCreated: true,
        });
        showToast(`Welcome, ${res.principal.name}!`, 'success');
        await callbacks.onRefresh();
      } catch (err) {
        setError((err as Error).message);
      }
    });

    container.querySelector('#form-signin-principal')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const principalId = (container.querySelector('#login-id') as HTMLInputElement).value.trim();
        const token = (container.querySelector('#login-token') as HTMLInputElement).value.trim();
        const res = await apiRequest<{
          principal: { id: string; name: string };
          organizations: OrgSummary[];
        }>('POST', `/v1/principals/${encodeURIComponent(principalId)}/verify`, {
          principalToken: token,
        });
        callbacks.onSetSession({
          principalId: res.principal.id,
          principalAuthToken: token,
          principalName: res.principal.name,
          activeOrgId: res.organizations[0]?.id,
        });
        showToast(`Signed in as ${res.principal.name}`, 'success');
        await callbacks.onRefresh();
      } catch (err) {
        setError((err as Error).message);
      }
    });
  };

  draw();
}
