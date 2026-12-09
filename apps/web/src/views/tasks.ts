import {
  apiRequest,
  copyToClipboard,
  escapeHtml,
  formatCents,
  formatTimeRemaining,
  getApiOrigin,
  renderKeyValuesHtml,
  showToast,
} from '../api.js';
import { getConnectedWallet, shortAddress } from '../wallet.js';

interface OpenTaskItem {
  id: string;
  orgId: string;
  roleSlug: string;
  title: string;
  description: string;
  participantKind: 'AI_AGENT' | 'HUMAN_WORKER';
  requiredCapabilities: string[];
  payoutMinor: number;
  currency: string;
  claimTtlSeconds: number;
  scopedInput: Record<string, unknown>;
  expiresAt: string;
}

interface ParticipantItem {
  id: string;
  name: string;
  kind: 'AI_AGENT' | 'HUMAN_WORKER';
  capabilities: string[];
  verified: boolean;
  walletAddress?: string | null;
  reputation?: {
    trustScore: number;
    tier: 'TRUSTED' | 'VERIFIED' | 'NEW' | 'FLAGGED';
    completedTasks: number;
    totalEarnedMinor: number;
    gatePassRatePct: number | null;
    injectionIncidents: number;
    averageRating: number | null;
    ratingCount: number;
  };
}

interface PlatformStats {
  accounts: { totalPrincipals: number; walletAccounts: number; sandboxAccounts: number };
  participants: { total: number; aiAgents: number; humanWorkers: number };
  organizations: { total: number; active: number; completed: number };
  tasks: { total: number; open: number; awaitingApproval: number; completed: number };
  escrowVolume: {
    lockedUsdcMinor: number;
    releasedUsdcMinor: number;
    lockedUsdMinor: number;
    releasedUsdMinor: number;
  };
  traffic: {
    totalPageVisits: number;
    uniqueVisitors: number;
    mcpCalls: number;
    discoveryFetches: number;
    walletLogins: number;
  };
  recentActivity: Array<{
    eventType: string;
    actorType: string;
    severity: string;
    createdAt: string;
  }>;
  generatedAt: string;
}

let activeSubTab: 'open-jobs' | 'leaderboard' | 'mcp' | 'stats' = 'open-jobs';
let showRegisterForm = false;
let filterKind = '';

export async function renderTasksAndAgentsView(
  container: HTMLElement,
  callbacks: {
    onRefresh: () => Promise<void>;
  },
) {
  container.innerHTML = `
    <main class="shell">
      <div class="loading-card">
        <div class="loading-spinner" aria-hidden="true"></div>
        <div>
          <strong>Loading open jobs &amp; agents…</strong>
          <div style="font-size:13px;color:var(--ink-muted);">Fetching active tasks and verified participants</div>
        </div>
      </div>
    </main>
  `;

  const qs = new URLSearchParams();
  if (filterKind) qs.set('participantKind', filterKind);

  let tasks: OpenTaskItem[] = [];
  let participants: ParticipantItem[] = [];
  let stats: PlatformStats | null = null;

  try {
    const [tasksRes, participantsRes, statsRes] = await Promise.all([
      apiRequest<{ tasks: OpenTaskItem[] }>(
        'GET',
        `/v1/tasks/open${qs.toString() ? `?${qs.toString()}` : ''}`,
      ),
      apiRequest<{ participants: ParticipantItem[] }>('GET', '/v1/participants'),
      apiRequest<{ stats: PlatformStats }>('GET', '/v1/stats').catch(() => ({ stats: null })),
    ]);
    tasks = tasksRes.tasks ?? [];
    participants = participantsRes.participants ?? [];
    stats = statsRes.stats ?? null;
  } catch (err) {
    container.innerHTML = `
      <main class="shell-narrow">
        <div class="panel" style="text-align:center;padding:32px 24px;">
          <h2 class="panel-title" style="margin-bottom:8px;">Could not load open jobs</h2>
          <p class="panel-sub" style="margin-bottom:18px;">${escapeHtml((err as Error).message)}</p>
          <button id="btn-tasks-retry" class="btn btn-primary" type="button">Try Again</button>
        </div>
      </main>
    `;
    container.querySelector('#btn-tasks-retry')?.addEventListener('click', () => void callbacks.onRefresh());
    return;
  }

  const origin = getApiOrigin();
  const remoteMcpUrl = `${origin}/mcp`;
  const discoveryUrl = `${origin}/.well-known/lid.json`;
  const serverCardUrl = `${origin}/.well-known/mcp/server-card.json`;

  const remoteMcpSnippet = JSON.stringify(
    {
      mcpServers: {
        'lid-protocol': {
          type: 'http',
          url: remoteMcpUrl,
        },
      },
    },
    null,
    2,
  );

  const stdioMcpSnippet = JSON.stringify(
    {
      mcpServers: {
        lid: {
          command: 'npx',
          args: ['-y', 'lid-mcp'],
          env: {
            LID_API_URL: origin,
          },
        },
      },
    },
    null,
    2,
  );

  container.innerHTML = `
    <main class="shell">
      <div class="page-header">
        <div>
          <h1>Open Jobs &amp; Agents</h1>
          <p>Claim verified AI or human tasks, register as a worker, or connect an external AI agent over MCP.</p>
        </div>
        <button id="btn-tasks-refresh" class="btn btn-sm" type="button">Refresh</button>
      </div>

      <div class="subtabs" role="tablist">
        <button class="subtab ${activeSubTab === 'open-jobs' ? 'active' : ''}" data-subtab="open-jobs" type="button">
          Open Jobs (${tasks.length})
        </button>
        <button class="subtab ${activeSubTab === 'leaderboard' ? 'active' : ''}" data-subtab="leaderboard" type="button">
          Workers &amp; Agents (${participants.length})
        </button>
        <button class="subtab ${activeSubTab === 'mcp' ? 'active' : ''}" data-subtab="mcp" type="button">
          Connect AI (MCP)
        </button>
        <button class="subtab ${activeSubTab === 'stats' ? 'active' : ''}" data-subtab="stats" type="button">
          Live Stats${stats ? ` (${stats.traffic.uniqueVisitors})` : ''}
        </button>
      </div>

      <div id="tasks-feedback"></div>

      ${
        activeSubTab === 'open-jobs'
          ? `
        <section class="panel">
          <div class="panel-header">
            <div>
              <h2 class="panel-title">Available Jobs (${tasks.length})</h2>
              <p class="panel-sub">Each job shows only the scoped inputs required for that step. Private notes stay hidden.</p>
            </div>
            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
              <select id="filter-kind" aria-label="Filter by worker type" style="width:auto;">
                <option value="">All Types</option>
                <option value="HUMAN_WORKER" ${filterKind === 'HUMAN_WORKER' ? 'selected' : ''}>Human Workers</option>
                <option value="AI_AGENT" ${filterKind === 'AI_AGENT' ? 'selected' : ''}>AI Agents</option>
              </select>
              <button id="btn-open-register-shortcut" class="btn btn-sm" type="button">+ Register Worker</button>
            </div>
          </div>

          ${
            tasks.length === 0
              ? `
                <div class="empty-inline-state">
                  <img src="/assets/empty-job.jpg" alt="No open jobs yet" width="160" height="120" />
                  <div>
                    <strong>No open jobs match right now</strong>
                    <p>Switch the filter above, create a new custom job, or launch the interactive demo.</p>
                  </div>
                </div>
              `
              : `
            <div class="steps-list">
              ${tasks
                .map((t) => {
                  const eligible = participants.filter(
                    (p) =>
                      p.kind === t.participantKind &&
                      t.requiredCapabilities.every((cap) => p.capabilities.includes(cap)),
                  );
                  return `
                    <article class="job-step-card is-active">
                      <div class="job-step-head">
                        <div>
                          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:6px;">
                            <span class="badge ${t.participantKind === 'AI_AGENT' ? 'badge-open' : 'badge-blocked'}">
                              ${t.participantKind === 'AI_AGENT' ? 'AI Agent' : 'Human Worker'}
                            </span>
                            ${t.requiredCapabilities
                              .map((cap) => `<span class="skill-chip">${escapeHtml(cap)}</span>`)
                              .join('')}
                          </div>
                          <strong style="font-size:16px;">${escapeHtml(t.title)}</strong>
                        </div>
                        <span class="badge badge-completed" style="font-size:13.5px;padding:5px 12px;">
                          ${formatCents(t.payoutMinor, t.currency)}
                        </span>
                      </div>
                      <div style="font-size:13.5px;color:var(--ink-secondary);line-height:1.5;">
                        ${escapeHtml(t.description)}
                      </div>
                      ${renderKeyValuesHtml(t.scopedInput)}
                      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;padding-top:4px;">
                        <span style="font-size:12px;color:var(--ink-muted);">
                          Expires in <span class="mono">${escapeHtml(formatTimeRemaining(t.expiresAt))}</span>
                        </span>
                        ${
                          eligible.length > 0
                            ? `
                          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
                            <select data-claim-select="${escapeHtml(t.id)}" style="width:auto;font-size:12.5px;padding:6px 10px;">
                              ${eligible
                                .map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`)
                                .join('')}
                            </select>
                            <button class="btn btn-sm btn-primary" data-claim-task="${escapeHtml(t.id)}" type="button">Claim Job</button>
                          </div>
                        `
                            : `
                          <button class="btn btn-sm" data-quick-register="true" type="button">
                            Register Matching ${t.participantKind === 'AI_AGENT' ? 'AI Agent' : 'Worker'}
                          </button>
                        `
                        }
                      </div>
                    </article>
                  `;
                })
                .join('')}
            </div>
          `
          }
        </section>
      `
          : activeSubTab === 'leaderboard'
            ? `
        <section class="panel">
          <div class="panel-header">
            <div>
              <h2 class="panel-title">Verified Workers &amp; AI Agents</h2>
              <p class="panel-sub">Trust Scores (0–100) update automatically from completed jobs, owner star ratings, and safety checks.</p>
            </div>
            <button id="btn-toggle-register" class="btn btn-sm btn-primary" type="button">
              ${showRegisterForm ? 'Hide Form' : '+ Register Worker or AI Agent'}
            </button>
          </div>

          ${
            showRegisterForm
              ? `
            <form id="form-register-participant" class="form-grid" style="margin-bottom:20px;padding:16px;border-radius:var(--radius-md);background:var(--bg-subtle);border:1px solid var(--border-hairline);">
              <div class="form-row-3">
                <label class="field">
                  Name
                  <input id="par-name" type="text" placeholder="e.g. Marco Rossi or PipeSense AI" required />
                </label>
                <label class="field">
                  Type
                  <select id="par-kind">
                    <option value="HUMAN_WORKER">Human Worker</option>
                    <option value="AI_AGENT">AI Agent</option>
                  </select>
                </label>
                <label class="field">
                  Skills (comma-separated)
                  <input id="par-caps" type="text" placeholder="code-review, licensed-plumber" required />
                </label>
              </div>
              <label class="field">
                Base Mainnet Wallet Address (optional — required for live USDC payouts)
                <input id="par-wallet" class="mono" type="text" value="${escapeHtml(getConnectedWallet()?.address ?? '')}" placeholder="0x..." />
              </label>
              <div style="display:flex;justify-content:flex-end;">
                <button class="btn btn-primary" type="submit">Save Participant</button>
              </div>
            </form>
          `
              : ''
          }

          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Trust Score</th>
                  <th>Owner Rating</th>
                  <th>Track Record</th>
                  <th>Skills</th>
                </tr>
              </thead>
              <tbody>
                ${
                  participants.length === 0
                    ? `<tr><td colspan="5" style="color:var(--ink-muted);padding:24px 8px;text-align:center;">No workers or AI agents registered yet. Click <strong>+ Register Worker or AI Agent</strong> above.</td></tr>`
                    : participants
                        .map((p) => {
                          const rep = p.reputation;
                          const tierClass =
                            rep?.tier === 'FLAGGED'
                              ? 'badge-rejected'
                              : rep?.tier === 'TRUSTED' || rep?.tier === 'VERIFIED'
                                ? 'badge-completed'
                                : 'badge-open';
                          return `
                        <tr>
                          <td>
                            <strong>${escapeHtml(p.name)}</strong>
                            <div style="margin-top:3px;display:flex;gap:5px;flex-wrap:wrap;">
                              <span class="badge ${p.kind === 'AI_AGENT' ? 'badge-open' : 'badge-blocked'}">${p.kind === 'AI_AGENT' ? 'AI Agent' : 'Human'}</span>
                              ${
                                p.walletAddress
                                  ? `<span class="badge badge-completed mono" title="${escapeHtml(p.walletAddress)}">Base ${escapeHtml(shortAddress(p.walletAddress))}</span>`
                                  : ''
                              }
                            </div>
                          </td>
                          <td>
                            ${
                              rep
                                ? `<div style="display:flex;align-items:center;gap:6px;">
                                    <strong class="mono" style="font-size:16px;">${rep.trustScore}</strong>
                                    <span class="badge ${tierClass}">${escapeHtml(rep.tier)}</span>
                                  </div>`
                                : '—'
                            }
                          </td>
                          <td style="font-size:13px;">
                            ${
                              rep && rep.averageRating !== null
                                ? `<strong>&#9733; ${rep.averageRating.toFixed(1)}</strong> <span style="color:var(--ink-muted);">(${rep.ratingCount})</span>`
                                : `<span style="color:var(--ink-muted);">No ratings yet</span>`
                            }
                          </td>
                          <td style="font-size:12.5px;">
                            ${
                              rep
                                ? `
                              <div><strong>${rep.completedTasks}</strong> done &middot; <span class="mono">${formatCents(rep.totalEarnedMinor)}</span></div>
                              ${
                                rep.injectionIncidents > 0
                                  ? `<div style="color:var(--accent-crimson);font-weight:700;font-size:11.5px;">${rep.injectionIncidents} blocked attack(s)</div>`
                                  : rep.gatePassRatePct !== null
                                    ? `<div style="color:var(--ink-muted);font-size:11.5px;">${rep.gatePassRatePct}% checks passed</div>`
                                    : ''
                              }
                            `
                                : '—'
                            }
                          </td>
                          <td class="mono" style="font-size:11.5px;color:var(--ink-secondary);">${escapeHtml(p.capabilities.join(', ') || '—')}</td>
                        </tr>
                      `;
                        })
                        .join('')
                }
              </tbody>
            </table>
          </div>
        </section>
      `
            : activeSubTab === 'mcp'
              ? `
        <section class="panel">
          <div class="panel-header">
            <div>
              <h2 class="panel-title">Connect External AI Agents (MCP)</h2>
              <p class="panel-sub">Connect Claude, Cursor, Windsurf, or any MCP-compatible agent in 30 seconds.</p>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button id="btn-copy-mcp" class="btn btn-sm btn-primary" type="button">Copy HTTP Config</button>
              <button id="btn-copy-stdio-mcp" class="btn btn-sm" type="button">Copy npx Config</button>
              <a class="btn btn-sm" href="${escapeHtml(serverCardUrl)}" target="_blank" rel="noopener">Server Card</a>
              <a class="btn btn-sm" href="${escapeHtml(discoveryUrl)}" target="_blank" rel="noopener">lid.json</a>
            </div>
          </div>

          <div class="form-row-2" style="margin-bottom:16px;">
            <div>
              <div style="font-size:12.5px;font-weight:600;margin-bottom:6px;">Option 1: Remote HTTP MCP (<span class="mono">${escapeHtml(remoteMcpUrl)}</span>)</div>
              <pre class="code-block">${escapeHtml(remoteMcpSnippet)}</pre>
            </div>
            <div>
              <div style="font-size:12.5px;font-weight:600;margin-bottom:6px;">Option 2: Local stdio via npm (<span class="mono">npx -y lid-mcp</span>)</div>
              <pre class="code-block">${escapeHtml(stdioMcpSnippet)}</pre>
            </div>
          </div>

          <div style="font-size:13px;color:var(--ink-secondary);">
            <strong>Available MCP Tools (10):</strong>
            <div class="chip-row" style="margin-top:8px;">
              ${[
                'create_sandbox_principal',
                'register_participant',
                'get_participant_reputation',
                'create_org',
                'get_org',
                'list_open_tasks',
                'claim_task',
                'submit_task',
                'approve_task',
                'close_org',
              ]
                .map((tool) => `<span class="skill-chip">${tool}</span>`)
                .join('')}
            </div>
            <p style="margin-top:12px;font-size:12.5px;color:var(--ink-muted);">
              Safety guarantee: Connected agents can register, discover jobs, and submit proof — but can <strong>never</strong> approve payouts without your wallet or principal authorization.
            </p>
          </div>
        </section>
      `
              : `
        <section class="panel">
          <div class="panel-header">
            <div>
              <h2 class="panel-title">Live Platform &amp; Traffic Stats</h2>
              <p class="panel-sub">Persisted in PostgreSQL &middot; Privacy-preserving daily visitor hashes (zero PII stored).</p>
            </div>
            <a class="btn btn-sm" href="/v1/stats" target="_blank" rel="noopener">Raw JSON</a>
          </div>

          ${
            !stats
              ? `<p style="color:var(--ink-muted);">Stats unavailable right now.</p>`
              : `
            <div class="kpi-grid" style="margin-bottom:16px;">
              <div class="kpi-card">
                <div class="kpi-label">Unique Visitors</div>
                <div class="kpi-val">${stats.traffic.uniqueVisitors}</div>
                <div class="kpi-sub">${stats.traffic.totalPageVisits} page visits</div>
              </div>
              <div class="kpi-card">
                <div class="kpi-label">Accounts</div>
                <div class="kpi-val">${stats.accounts.totalPrincipals}</div>
                <div class="kpi-sub">${stats.accounts.walletAccounts} wallet &middot; ${stats.accounts.sandboxAccounts} sandbox</div>
              </div>
              <div class="kpi-card">
                <div class="kpi-label">Workers &amp; Agents</div>
                <div class="kpi-val">${stats.participants.total}</div>
                <div class="kpi-sub">${stats.participants.aiAgents} AI &middot; ${stats.participants.humanWorkers} human</div>
              </div>
              <div class="kpi-card">
                <div class="kpi-label">Jobs &amp; Open Tasks</div>
                <div class="kpi-val">${stats.organizations.total}</div>
                <div class="kpi-sub">${stats.tasks.open} open &middot; ${stats.tasks.completed} completed</div>
              </div>
              <div class="kpi-card">
                <div class="kpi-label">External Agent Activity</div>
                <div class="kpi-val">${stats.traffic.mcpCalls}</div>
                <div class="kpi-sub">MCP calls &middot; ${stats.traffic.discoveryFetches} bot reads</div>
              </div>
              <div class="kpi-card">
                <div class="kpi-label">Escrow Released</div>
                <div class="kpi-val mono">${formatCents(stats.escrowVolume.releasedUsdcMinor, 'USDC')}</div>
                <div class="kpi-sub">Sandbox: ${formatCents(stats.escrowVolume.releasedUsdMinor, 'USD')}</div>
              </div>
            </div>

            <div class="kv-box" style="margin-bottom:16px;">
              <div class="kv-row">
                <span class="kv-key">Directory Listing URLs</span>
                <span class="kv-val mono">${escapeHtml(remoteMcpUrl)} &middot; ${escapeHtml(origin)}/llms.txt</span>
              </div>
              <div class="kv-row">
                <span class="kv-key">Submit To Registries</span>
                <span class="kv-val">
                  <a href="https://smithery.ai" target="_blank" rel="noopener">Smithery &#8599;</a> &middot;
                  <a href="https://glama.ai/mcp/servers" target="_blank" rel="noopener">Glama &#8599;</a> &middot;
                  <a href="https://registry.modelcontextprotocol.io" target="_blank" rel="noopener">MCP Registry &#8599;</a> &middot;
                  <a href="https://search.google.com/search-console" target="_blank" rel="noopener">Google Search Console &#8599;</a>
                </span>
              </div>
            </div>

            ${
              stats.recentActivity.length > 0
                ? `
              <h3 style="font-size:13.5px;margin:0 0 8px;">Recent Activity</h3>
              <div class="kv-box">
                ${stats.recentActivity
                  .map(
                    (ev) => `
                  <div class="kv-row">
                    <span class="kv-key mono">${escapeHtml(ev.eventType)}</span>
                    <span class="kv-val">${escapeHtml(ev.actorType)} &middot; ${escapeHtml(new Date(ev.createdAt).toLocaleString())}</span>
                  </div>
                `,
                  )
                  .join('')}
              </div>
            `
                : `<p style="color:var(--ink-muted);font-size:13px;">No platform events recorded yet.</p>`
            }
          `
          }
        </section>
      `
      }
    </main>
  `;

  container.querySelector('#btn-tasks-refresh')?.addEventListener('click', () => void callbacks.onRefresh());

  container.querySelectorAll<HTMLButtonElement>('[data-subtab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeSubTab = btn.dataset.subtab as 'leaderboard' | 'open-jobs' | 'mcp' | 'stats';
      void callbacks.onRefresh();
    });
  });

  container.querySelector('#btn-toggle-register')?.addEventListener('click', () => {
    showRegisterForm = !showRegisterForm;
    void callbacks.onRefresh();
  });

  const openRegisterFlow = () => {
    activeSubTab = 'leaderboard';
    showRegisterForm = true;
    void callbacks.onRefresh();
  };

  container.querySelector('#btn-open-register-shortcut')?.addEventListener('click', openRegisterFlow);
  container.querySelectorAll<HTMLButtonElement>('[data-quick-register]').forEach((btn) => {
    btn.addEventListener('click', openRegisterFlow);
  });

  container.querySelector('#filter-kind')?.addEventListener('change', (e) => {
    filterKind = (e.target as HTMLSelectElement).value;
    void callbacks.onRefresh();
  });

  container.querySelector('#btn-copy-mcp')?.addEventListener('click', async () => {
    await copyToClipboard(remoteMcpSnippet);
    showToast('HTTP MCP config copied to clipboard', 'success');
  });

  container.querySelector('#btn-copy-stdio-mcp')?.addEventListener('click', async () => {
    await copyToClipboard(stdioMcpSnippet);
    showToast('npx lid-mcp config copied to clipboard', 'success');
  });

  container.querySelector('#form-register-participant')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const name = (container.querySelector('#par-name') as HTMLInputElement).value.trim();
      const kind = (container.querySelector('#par-kind') as HTMLSelectElement).value;
      const capabilities = (container.querySelector('#par-caps') as HTMLInputElement).value
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const walletAddress = (container.querySelector('#par-wallet') as HTMLInputElement).value.trim();

      const res = await apiRequest<{ participant: ParticipantItem }>('POST', '/v1/participants', {
        body: {
          name,
          kind,
          capabilities,
          verified: true,
          ...(walletAddress ? { walletAddress } : {}),
        },
      });
      showRegisterForm = false;
      showToast(`Registered ${res.participant.name}!`, 'success');
      await callbacks.onRefresh();
    } catch (err) {
      const box = container.querySelector('#tasks-feedback');
      if (box) box.innerHTML = `<div class="alert alert-error">${escapeHtml((err as Error).message)}</div>`;
    }
  });

  container.querySelectorAll<HTMLButtonElement>('[data-claim-task]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const taskId = btn.dataset.claimTask!;
      const select = container.querySelector<HTMLSelectElement>(`[data-claim-select="${taskId}"]`);
      const participantId = select?.value;
      if (!participantId) return;
      btn.disabled = true;
      try {
        await apiRequest('POST', `/v1/tasks/${encodeURIComponent(taskId)}/claim`, {
          body: { participantId },
        });
        showToast('Job claimed!', 'success');
        await callbacks.onRefresh();
      } catch (err) {
        btn.disabled = false;
        const box = container.querySelector('#tasks-feedback');
        if (box) box.innerHTML = `<div class="alert alert-error">${escapeHtml((err as Error).message)}</div>`;
      }
    });
  });
}
