import { apiRequest, dollarsToMinor, escapeHtml, formatCents, showToast } from '../api.js';
import type { PrincipalSession } from '../state.js';

interface RoleDraft {
  slug: string;
  title: string;
  description: string;
  participantKind: 'AI_AGENT' | 'HUMAN_WORKER';
  capabilitiesCsv: string;
  dependsOn: string[];
  budgetDollars: number;
  claimTtlMinutes: number;
  requirePrincipalApproval: boolean;
  enableGeoOtp: boolean;
  targetLat: number;
  targetLng: number;
  maxDistanceMeters: number;
  holdbackPercent: number;
  holdbackHours: number;
  minTrustScore: number;
  exportFieldsCsv: string;
  taskPayloadJson: string;
  jsonSchemaText: string;
}

type TemplateId = 'blank' | 'code-review' | 'burst-pipe' | 'electrical';

interface OrgDraft {
  templateId: TemplateId;
  currency: 'USD' | 'USDC';
  title: string;
  description: string;
  budgetCapDollars: number;
  ttlHours: number;
  autoCloseOnComplete: boolean;
  principalPrivateNotes: string;
  roles: RoleDraft[];
}

function getTemplate(kind: TemplateId): OrgDraft {
  if (kind === 'burst-pipe') {
    return {
      templateId: 'burst-pipe',
      currency: 'USD',
      title: 'Burst Pipe Fix & Insurance Claim',
      description: 'AI triages leak, licensed plumber repairs on site, AI builds insurance claim.',
      budgetCapDollars: 650,
      ttlHours: 48,
      autoCloseOnComplete: true,
      principalPrivateNotes: '',
      roles: [
        {
          slug: 'diagnostic-ai',
          title: 'Diagnostic AI Triage',
          description: 'Identify pipe type, shutoff valve, and parts list.',
          participantKind: 'AI_AGENT',
          capabilitiesCsv: 'plumbing-diagnostics',
          dependsOn: [],
          budgetDollars: 50,
          claimTtlMinutes: 30,
          requirePrincipalApproval: false,
          enableGeoOtp: false,
          targetLat: 37.7749,
          targetLng: -122.4194,
          maxDistanceMeters: 150,
          holdbackPercent: 0,
          holdbackHours: 24,
          minTrustScore: 0,
          exportFieldsCsv: 'pipeType, severity, shutoffValveLocation, recommendedParts',
          taskPayloadJson: JSON.stringify({ propertyZone: 'Kitchen Sink Cold Line' }, null, 2),
          jsonSchemaText: JSON.stringify(
            {
              type: 'object',
              required: ['pipeType', 'severity', 'shutoffValveLocation', 'recommendedParts'],
              properties: {
                pipeType: { type: 'string', minLength: 3 },
                severity: { type: 'string', enum: ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] },
                shutoffValveLocation: { type: 'string', minLength: 3 },
                recommendedParts: { type: 'array', minItems: 1, items: { type: 'string' } },
              },
            },
            null,
            2,
          ),
        },
        {
          slug: 'verified-plumber',
          title: 'Verified Licensed Plumber Repair',
          description: 'Replace ruptured copper tee, pressure-test, submit GPS + photo + on-site code.',
          participantKind: 'HUMAN_WORKER',
          capabilitiesCsv: 'licensed-plumber',
          dependsOn: ['diagnostic-ai'],
          budgetDollars: 450,
          claimTtlMinutes: 120,
          requirePrincipalApproval: true,
          enableGeoOtp: true,
          targetLat: 37.7749,
          targetLng: -122.4194,
          maxDistanceMeters: 150,
          holdbackPercent: 20,
          holdbackHours: 24,
          minTrustScore: 0,
          exportFieldsCsv: 'repairSummary, partsInstalled, invoiceNumber',
          taskPayloadJson: JSON.stringify({ serviceAddress: '742 Valencia St, San Francisco, CA' }, null, 2),
          jsonSchemaText: JSON.stringify(
            {
              type: 'object',
              required: ['repairSummary', 'partsInstalled', 'pressureTestPassed', 'invoiceNumber'],
              properties: {
                repairSummary: { type: 'string', minLength: 10 },
                partsInstalled: { type: 'array', minItems: 1, items: { type: 'string' } },
                pressureTestPassed: { type: 'boolean', const: true },
                invoiceNumber: { type: 'string', minLength: 4 },
              },
            },
            null,
            2,
          ),
        },
        {
          slug: 'claim-ai',
          title: 'Insurance Claim Packet AI',
          description: 'Compile structured insurance claim from diagnostic & plumber invoice.',
          participantKind: 'AI_AGENT',
          capabilitiesCsv: 'insurance-claims',
          dependsOn: ['diagnostic-ai', 'verified-plumber'],
          budgetDollars: 100,
          claimTtlMinutes: 30,
          requirePrincipalApproval: true,
          enableGeoOtp: false,
          targetLat: 37.7749,
          targetLng: -122.4194,
          maxDistanceMeters: 150,
          holdbackPercent: 0,
          holdbackHours: 24,
          minTrustScore: 0,
          exportFieldsCsv: 'incidentSummary, claimedTotalMinor, invoiceReference',
          taskPayloadJson: JSON.stringify({ carrier: 'Pacific Home Mutual' }, null, 2),
          jsonSchemaText: JSON.stringify(
            {
              type: 'object',
              required: ['incidentSummary', 'claimedTotalMinor', 'invoiceReference', 'readyToFile'],
              properties: {
                incidentSummary: { type: 'string', minLength: 10 },
                claimedTotalMinor: { type: 'integer', minimum: 1000 },
                invoiceReference: { type: 'string', minLength: 4 },
                readyToFile: { type: 'boolean', const: true },
              },
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  if (kind === 'electrical') {
    return {
      templateId: 'electrical',
      currency: 'USD',
      title: 'Electrical Panel Repair & Permit Summary',
      description: 'Licensed electrician fixes tripped breaker on site; AI prepares permit compliance packet.',
      budgetCapDollars: 500,
      ttlHours: 24,
      autoCloseOnComplete: true,
      principalPrivateNotes: '',
      roles: [
        {
          slug: 'licensed-electrician',
          title: 'Licensed Electrician Repair',
          description: 'Inspect subpanel, replace 20A AFCI breaker, submit photo + GPS + on-site code.',
          participantKind: 'HUMAN_WORKER',
          capabilitiesCsv: 'licensed-electrician',
          dependsOn: [],
          budgetDollars: 380,
          claimTtlMinutes: 90,
          requirePrincipalApproval: true,
          enableGeoOtp: true,
          targetLat: 37.7749,
          targetLng: -122.4194,
          maxDistanceMeters: 200,
          holdbackPercent: 15,
          holdbackHours: 48,
          minTrustScore: 0,
          exportFieldsCsv: 'workPerformed, breakerModel, inspectionPassed',
          taskPayloadJson: JSON.stringify({ panelLocation: 'Garage East Wall' }, null, 2),
          jsonSchemaText: JSON.stringify(
            {
              type: 'object',
              required: ['workPerformed', 'breakerModel', 'inspectionPassed'],
              properties: {
                workPerformed: { type: 'string', minLength: 10 },
                breakerModel: { type: 'string', minLength: 3 },
                inspectionPassed: { type: 'boolean', const: true },
              },
            },
            null,
            2,
          ),
        },
        {
          slug: 'compliance-ai',
          title: 'Permit Compliance Summary AI',
          description: 'Generate compliance summary from electrician report.',
          participantKind: 'AI_AGENT',
          capabilitiesCsv: 'permit-compliance',
          dependsOn: ['licensed-electrician'],
          budgetDollars: 70,
          claimTtlMinutes: 30,
          requirePrincipalApproval: false,
          enableGeoOtp: false,
          targetLat: 37.7749,
          targetLng: -122.4194,
          maxDistanceMeters: 150,
          holdbackPercent: 0,
          holdbackHours: 24,
          minTrustScore: 0,
          exportFieldsCsv: 'certificateSummary, compliant',
          taskPayloadJson: JSON.stringify({ jurisdiction: 'City Building Dept' }, null, 2),
          jsonSchemaText: JSON.stringify(
            {
              type: 'object',
              required: ['certificateSummary', 'compliant'],
              properties: {
                certificateSummary: { type: 'string', minLength: 10 },
                compliant: { type: 'boolean', const: true },
              },
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  if (kind === 'code-review') {
    return {
      templateId: 'code-review',
      currency: 'USD',
      title: 'AI Security PR Triage & Human Sign-Off',
      description: 'AI agent audits PR diff for bugs/injections; human maintainer reviews and signs off.',
      budgetCapDollars: 25,
      ttlHours: 48,
      autoCloseOnComplete: true,
      principalPrivateNotes: '',
      roles: [
        {
          slug: 'security-triage-ai',
          title: 'AI Security & Code Triage',
          description: 'Analyze code diff and return structured severity, findings, and merge recommendation.',
          participantKind: 'AI_AGENT',
          capabilitiesCsv: 'code-review',
          dependsOn: [],
          budgetDollars: 5,
          claimTtlMinutes: 30,
          requirePrincipalApproval: false,
          enableGeoOtp: false,
          targetLat: 37.7749,
          targetLng: -122.4194,
          maxDistanceMeters: 150,
          holdbackPercent: 0,
          holdbackHours: 24,
          minTrustScore: 0,
          exportFieldsCsv: 'severity, findings, safeToMerge',
          taskPayloadJson: JSON.stringify({ repo: 'lokesh1011/Lid', focus: 'auth and escrow invariants' }, null, 2),
          jsonSchemaText: JSON.stringify(
            {
              type: 'object',
              required: ['severity', 'findings', 'safeToMerge'],
              properties: {
                severity: { type: 'string', enum: ['none', 'low', 'medium', 'high', 'critical'] },
                findings: { type: 'array', items: { type: 'string' } },
                safeToMerge: { type: 'boolean' },
              },
            },
            null,
            2,
          ),
        },
        {
          slug: 'maintainer-signoff',
          title: 'Human Maintainer Sign-Off',
          description: 'Review quarantined AI triage findings and submit final release recommendation.',
          participantKind: 'HUMAN_WORKER',
          capabilitiesCsv: 'maintainer-review',
          dependsOn: ['security-triage-ai'],
          budgetDollars: 15,
          claimTtlMinutes: 120,
          requirePrincipalApproval: true,
          enableGeoOtp: false,
          targetLat: 37.7749,
          targetLng: -122.4194,
          maxDistanceMeters: 150,
          holdbackPercent: 0,
          holdbackHours: 24,
          minTrustScore: 0,
          exportFieldsCsv: 'approvedSummary',
          taskPayloadJson: JSON.stringify({ checklist: ['Verify tests pass', 'Verify safety invariants'] }, null, 2),
          jsonSchemaText: JSON.stringify(
            {
              type: 'object',
              required: ['approvedSummary'],
              properties: {
                approvedSummary: { type: 'string', minLength: 5 },
              },
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  return {
    templateId: 'blank',
    currency: 'USD',
    title: '',
    description: '',
    budgetCapDollars: 10,
    ttlHours: 24,
    autoCloseOnComplete: true,
    principalPrivateNotes: '',
    roles: [
      {
        slug: 'step-1',
        title: '',
        description: '',
        participantKind: 'AI_AGENT',
        capabilitiesCsv: 'general',
        dependsOn: [],
        budgetDollars: 5,
        claimTtlMinutes: 60,
        requirePrincipalApproval: true,
        enableGeoOtp: false,
        targetLat: 37.7749,
        targetLng: -122.4194,
        maxDistanceMeters: 200,
        holdbackPercent: 0,
        holdbackHours: 24,
        minTrustScore: 0,
        exportFieldsCsv: 'summary',
        taskPayloadJson: '{}',
        jsonSchemaText: JSON.stringify(
          {
            type: 'object',
            required: ['summary'],
            properties: {
              summary: { type: 'string', minLength: 5 },
            },
          },
          null,
          2,
        ),
      },
    ],
  };
}

function toKebabSlug(value: string, fallbackIndex: number): string {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  if (/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(cleaned) && cleaned.length >= 2) {
    return cleaned;
  }
  return `step-${fallbackIndex + 1}`;
}

let draft: OrgDraft = getTemplate('blank');

export function renderCreateOrgView(
  container: HTMLElement,
  session: PrincipalSession | null,
  callbacks: {
    onOrgCreated: (orgId: string) => void;
    onGoToPrincipal: () => void;
  },
) {
  if (!session) {
    container.innerHTML = `
      <main class="shell-narrow">
        <div class="hero-card">
          <h1 style="font-size:24px;">Create an Account First</h1>
          <p>Sign in or create a free account with your max budget cap before launching a job.</p>
          <button id="btn-go-login" class="btn btn-lg btn-primary" type="button">Go to Start</button>
        </div>
      </main>
    `;
    container.querySelector('#btn-go-login')?.addEventListener('click', callbacks.onGoToPrincipal);
    return;
  }

  const draw = () => {
    const capMinor = Math.round((draft.budgetCapDollars || 0) * 100);
    const totalRolesMinor = draft.roles.reduce((s, r) => s + Math.round((r.budgetDollars || 0) * 100), 0);
    const contingencyMinor = capMinor - totalRolesMinor;
    const pct = capMinor > 0 ? Math.min(100, Math.round((totalRolesMinor / capMinor) * 100)) : 100;
    const overBudget = totalRolesMinor > capMinor;

    container.innerHTML = `
      <main class="shell">
        <div class="page-header">
          <div>
            <h1>Create a Job</h1>
            <p>Build any custom AI or human job from scratch, or pick a starter template below. Unused budget refunds automatically.</p>
          </div>
        </div>

        <div class="template-grid">
          <button class="template-card ${draft.templateId === 'blank' ? 'selected' : ''}" data-template="blank" type="button">
            <strong>Custom Job (Start from Scratch)</strong>
            <span>Any title, steps, or budget (from \$0.01) &middot; AI or Human</span>
          </button>
          <button class="template-card ${draft.templateId === 'code-review' ? 'selected' : ''}" data-template="code-review" type="button">
            <strong>AI Code Review + Human Sign-Off</strong>
            <span>\$25 cap &middot; 2 steps (AI Triage &rarr; Maintainer)</span>
          </button>
          <button class="template-card ${draft.templateId === 'burst-pipe' ? 'selected' : ''}" data-template="burst-pipe" type="button">
            <strong>Burst Pipe + Insurance Claim</strong>
            <span>\$650 cap &middot; 3 steps (AI &rarr; Plumber &rarr; AI)</span>
          </button>
          <button class="template-card ${draft.templateId === 'electrical' ? 'selected' : ''}" data-template="electrical" type="button">
            <strong>Electrical Panel Repair</strong>
            <span>\$500 cap &middot; 2 steps (Electrician &rarr; Permit AI)</span>
          </button>
        </div>

        <div id="create-org-feedback"></div>

        <form id="form-create-org">
          <section class="panel">
            <h2 class="panel-title" style="margin-bottom:12px;">1. Basics &amp; Payment Mode</h2>
            <div class="subtabs" style="margin-bottom:14px;">
              <button class="subtab ${draft.currency === 'USDC' ? 'active' : ''}" data-pay-mode="USDC" type="button">
                Live Money &mdash; Base Mainnet USDC
              </button>
              <button class="subtab ${draft.currency === 'USD' ? 'active' : ''}" data-pay-mode="USD" type="button">
                Sandbox &mdash; Simulated USD
              </button>
            </div>
            ${
              draft.currency === 'USDC'
                ? `<div class="alert alert-warn" style="margin-bottom:14px;"><strong>Live Base Mainnet USDC:</strong> When you tap Approve, your connected Web3 wallet sends real USDC (Chain ID 8453) directly to the worker's verified <span class="mono">0x…</span> address and LID verifies the on-chain receipt before marking the step paid.</div>`
                : ''
            }
            <div class="form-grid">
              <div class="form-row-2">
                <label class="field">
                  Job Title
                  <input id="org-title" type="text" value="${escapeHtml(draft.title)}" placeholder="e.g. Research Top AI Frameworks or Audit API Route" minlength="3" required />
                </label>
                <div class="form-row-2">
                  <label class="field">
                    Max Budget Cap (${draft.currency})
                    <input id="org-cap" type="number" min="0.01" step="0.01" value="${draft.budgetCapDollars}" required />
                  </label>
                  <label class="field">
                    Auto-Expire After (Hours)
                    <input id="org-ttl" type="number" min="1" max="2160" value="${draft.ttlHours}" required />
                  </label>
                </div>
              </div>

              <label class="field">
                What needs to be done?
                <input id="org-desc" type="text" value="${escapeHtml(draft.description)}" placeholder="Describe the goal and deliverables for your job..." />
              </label>

              <div>
                <div style="display:flex;justify-content:space-between;font-size:12.5px;font-weight:600;flex-wrap:wrap;gap:6px;">
                  <span id="budget-steps-label">Steps total: <span class="mono">${formatCents(totalRolesMinor)}</span> of <span class="mono">${formatCents(capMinor)}</span></span>
                  <span id="budget-buffer-label" style="color:${overBudget ? 'var(--accent-crimson)' : 'var(--accent-emerald)'};">
                    ${overBudget ? `Over cap by ${formatCents(Math.abs(contingencyMinor))}` : `${formatCents(contingencyMinor)} safety buffer (auto-refunds)`}
                  </span>
                </div>
                <div class="budget-meter">
                  <div id="budget-meter-fill" class="budget-meter-fill ${overBudget ? 'over' : ''}" style="width:${pct}%"></div>
                </div>
              </div>
            </div>
          </section>

          <section class="panel">
            <div class="panel-header">
              <div>
                <h2 class="panel-title">2. Steps (${draft.roles.length})</h2>
                <p class="panel-sub">Choose who completes each step and what checks are required before payment.</p>
              </div>
              <button id="btn-add-role" class="btn btn-sm" type="button">+ Add Step</button>
            </div>

            <div class="steps-list">
              ${draft.roles
                .map((role, idx) => {
                  const otherSlugs = draft.roles.map((r) => r.slug).filter((s) => s !== role.slug);
                  return `
                    <div class="job-step-card is-active">
                      <div class="job-step-head">
                        <div class="job-step-title-wrap">
                          <div class="job-step-num">${idx + 1}</div>
                          <strong>${escapeHtml(role.title || `Step ${idx + 1}`)}</strong>
                        </div>
                        ${
                          draft.roles.length > 1
                            ? `<button class="btn btn-sm btn-danger" data-remove-role="${idx}" type="button">Remove</button>`
                            : ''
                        }
                      </div>

                      <div class="form-row-3">
                        <label class="field">
                          Step Name
                          <input data-rf="title" data-idx="${idx}" type="text" value="${escapeHtml(role.title)}" placeholder="e.g. Research & Summarize" minlength="2" required />
                        </label>
                        <label class="field">
                          Who Does It?
                          <select data-rf="participantKind" data-idx="${idx}">
                            <option value="AI_AGENT" ${role.participantKind === 'AI_AGENT' ? 'selected' : ''}>AI Agent</option>
                            <option value="HUMAN_WORKER" ${role.participantKind === 'HUMAN_WORKER' ? 'selected' : ''}>Human Worker</option>
                          </select>
                        </label>
                        <label class="field">
                          Pay for This Step (${draft.currency})
                          <input data-rf="budgetDollars" data-idx="${idx}" type="number" min="0.01" step="0.01" value="${role.budgetDollars}" required />
                        </label>
                      </div>

                      <label class="field">
                        Instructions
                        <input data-rf="description" data-idx="${idx}" type="text" value="${escapeHtml(role.description)}" placeholder="Tell the AI agent or human worker exactly what to deliver..." required />
                      </label>

                      <div class="chip-row">
                        <label class="check-pill">
                          <input type="checkbox" data-rf="requirePrincipalApproval" data-idx="${idx}" ${role.requirePrincipalApproval ? 'checked' : ''} />
                          Require my 1-tap approval before paying
                        </label>
                        <label class="check-pill">
                          <input type="checkbox" data-rf="enableGeoOtp" data-idx="${idx}" ${role.enableGeoOtp ? 'checked' : ''} />
                          Require GPS + Photo + Secret On-Site Code
                        </label>
                      </div>

                      <details class="sub-drawer">
                        <summary>Advanced Settings (Trust Score Gate, Dependencies, Warranty Hold, JSON Schema)</summary>
                        <div class="form-grid" style="margin-top:12px;">
                          <div class="form-row-3">
                            <label class="field">
                              Step ID (slug)
                              <input data-rf="slug" data-idx="${idx}" type="text" value="${escapeHtml(role.slug)}" required />
                            </label>
                            <label class="field">
                              Required Skill Tag
                              <input data-rf="capabilitiesCsv" data-idx="${idx}" type="text" value="${escapeHtml(role.capabilitiesCsv)}" />
                            </label>
                            <label class="field">
                              Min Trust Score (0–100)
                              <input data-rf="minTrustScore" data-idx="${idx}" type="number" min="0" max="100" value="${role.minTrustScore}" />
                            </label>
                          </div>

                          <div class="form-row-3">
                            <label class="field">
                              Warranty Hold (%)
                              <input data-rf="holdbackPercent" data-idx="${idx}" type="number" min="0" max="90" value="${role.holdbackPercent}" />
                            </label>
                            <label class="field">
                              Hold Duration (Hours)
                              <input data-rf="holdbackHours" data-idx="${idx}" type="number" min="1" value="${role.holdbackHours}" />
                            </label>
                            <label class="field">
                              Claim Timeout (Minutes)
                              <input data-rf="claimTtlMinutes" data-idx="${idx}" type="number" min="1" value="${role.claimTtlMinutes}" />
                            </label>
                          </div>

                          ${
                            role.enableGeoOtp
                              ? `
                            <div class="form-row-3">
                              <label class="field">
                                Site Latitude
                                <input data-rf="targetLat" data-idx="${idx}" type="number" step="0.000001" value="${role.targetLat}" />
                              </label>
                              <label class="field">
                                Site Longitude
                                <input data-rf="targetLng" data-idx="${idx}" type="number" step="0.000001" value="${role.targetLng}" />
                              </label>
                              <label class="field">
                                Max Distance (Meters)
                                <input data-rf="maxDistanceMeters" data-idx="${idx}" type="number" min="10" value="${role.maxDistanceMeters}" />
                              </label>
                            </div>
                          `
                              : ''
                          }

                          ${
                            otherSlugs.length > 0
                              ? `
                            <div>
                              <div style="font-size:12px;font-weight:600;color:var(--ink-secondary);margin-bottom:5px;">Wait for Earlier Steps</div>
                              <div class="chip-row">
                                ${otherSlugs
                                  .map(
                                    (slug) => `
                                  <label class="check-pill">
                                    <input type="checkbox" data-dep-idx="${idx}" data-dep-slug="${escapeHtml(slug)}" ${role.dependsOn.includes(slug) ? 'checked' : ''} />
                                    <span class="mono">${escapeHtml(slug)}</span>
                                  </label>
                                `,
                                  )
                                  .join('')}
                              </div>
                            </div>
                          `
                              : ''
                          }

                          <div class="form-row-2">
                            <label class="field">
                              Scoped Input Data (JSON)
                              <textarea class="mono" style="font-size:12px;" data-rf="taskPayloadJson" data-idx="${idx}">${escapeHtml(role.taskPayloadJson)}</textarea>
                            </label>
                            <label class="field">
                              Required Output Format (JSON Schema)
                              <textarea class="mono" style="font-size:12px;" data-rf="jsonSchemaText" data-idx="${idx}">${escapeHtml(role.jsonSchemaText)}</textarea>
                            </label>
                          </div>
                        </div>
                      </details>
                    </div>
                  `;
                })
                .join('')}
            </div>

            <div style="display:flex;justify-content:flex-end;gap:10px;margin-top:18px;">
              <button id="btn-cancel-create" class="btn" type="button">Cancel</button>
              <button id="btn-submit-org" class="btn btn-lg btn-primary" type="submit" ${overBudget ? 'disabled' : ''}>
                Launch Job &amp; Lock ${formatCents(capMinor)}
              </button>
            </div>
          </section>
        </form>
      </main>
    `;

    const syncAllInputs = () => {
      draft.title = (container.querySelector('#org-title') as HTMLInputElement).value;
      draft.description = (container.querySelector('#org-desc') as HTMLInputElement).value;
      draft.budgetCapDollars = Number((container.querySelector('#org-cap') as HTMLInputElement).value) || 0;
      draft.ttlHours = Number((container.querySelector('#org-ttl') as HTMLInputElement).value) || 24;

      container
        .querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('[data-rf]')
        .forEach((el) => {
          const idx = Number(el.dataset.idx);
          const field = el.dataset.rf as keyof RoleDraft;
          const role = draft.roles[idx];
          if (!role) return;
          if (el instanceof HTMLInputElement && el.type === 'checkbox') {
            (role as unknown as Record<string, unknown>)[field] = el.checked;
          } else if (el instanceof HTMLInputElement && el.type === 'number') {
            (role as unknown as Record<string, unknown>)[field] = Number(el.value) || 0;
          } else {
            (role as unknown as Record<string, unknown>)[field] = el.value;
          }
        });
    };

    const updateBudgetMeter = () => {
      syncAllInputs();
      const nextCapMinor = Math.round((draft.budgetCapDollars || 0) * 100);
      const nextTotalRolesMinor = draft.roles.reduce(
        (s, r) => s + Math.round((r.budgetDollars || 0) * 100),
        0,
      );
      const nextContingency = nextCapMinor - nextTotalRolesMinor;
      const nextPct =
        nextCapMinor > 0 ? Math.min(100, Math.round((nextTotalRolesMinor / nextCapMinor) * 100)) : 100;
      const nextOver = nextTotalRolesMinor > nextCapMinor;

      const stepsLabel = container.querySelector('#budget-steps-label');
      if (stepsLabel) {
        stepsLabel.innerHTML = `Steps total: <span class="mono">${formatCents(nextTotalRolesMinor)}</span> of <span class="mono">${formatCents(nextCapMinor)}</span>`;
      }
      const bufLabel = container.querySelector<HTMLElement>('#budget-buffer-label');
      if (bufLabel) {
        bufLabel.style.color = nextOver ? 'var(--accent-crimson)' : 'var(--accent-emerald)';
        bufLabel.textContent = nextOver
          ? `Over cap by ${formatCents(Math.abs(nextContingency))}`
          : `${formatCents(nextContingency)} safety buffer (auto-refunds)`;
      }
      const fill = container.querySelector<HTMLElement>('#budget-meter-fill');
      if (fill) {
        fill.style.width = `${nextPct}%`;
        fill.classList.toggle('over', nextOver);
      }
      const submitBtn = container.querySelector<HTMLButtonElement>('#btn-submit-org');
      if (submitBtn && !submitBtn.hasAttribute('aria-busy')) {
        submitBtn.disabled = nextOver || nextCapMinor <= 0;
        submitBtn.textContent = `Launch Job & Lock ${formatCents(nextCapMinor)}`;
      }
    };

    container.querySelector('#org-cap')?.addEventListener('input', updateBudgetMeter);

    container.querySelectorAll<HTMLButtonElement>('[data-pay-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        syncAllInputs();
        const mode = btn.dataset.payMode as 'USD' | 'USDC';
        draft.currency = mode;
        if (mode === 'USDC') {
          // For real Base Mainnet USDC, default every step to require Principal wallet approval
          for (const r of draft.roles) r.requirePrincipalApproval = true;
        }
        draw();
      });
    });

    container.querySelectorAll<HTMLButtonElement>('[data-template]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const prevCurrency = draft.currency;
        draft = getTemplate(btn.dataset.template as TemplateId);
        draft.currency = prevCurrency;
        if (prevCurrency === 'USDC') {
          for (const r of draft.roles) r.requirePrincipalApproval = true;
        }
        draw();
      });
    });

    container.querySelector('#btn-add-role')?.addEventListener('click', () => {
      syncAllInputs();
      const n = draft.roles.length + 1;
      const usedDollars = draft.roles.reduce((s, r) => s + (r.budgetDollars || 0), 0);
      const remainingDollars = Math.max(0, Math.round((draft.budgetCapDollars - usedDollars) * 100) / 100);
      const defaultStepDollars = remainingDollars >= 1 ? Math.min(remainingDollars, 5) : 1;
      if (usedDollars + defaultStepDollars > draft.budgetCapDollars) {
        draft.budgetCapDollars = Math.round((usedDollars + defaultStepDollars) * 100) / 100;
      }
      draft.roles.push({
        slug: `step-${n}`,
        title: `Step ${n}`,
        description: 'Complete work and submit summary.',
        participantKind: 'AI_AGENT',
        capabilitiesCsv: 'general',
        dependsOn: [],
        budgetDollars: defaultStepDollars,
        claimTtlMinutes: 60,
        requirePrincipalApproval: true,
        enableGeoOtp: false,
        targetLat: 37.7749,
        targetLng: -122.4194,
        maxDistanceMeters: 150,
        holdbackPercent: 0,
        holdbackHours: 24,
        minTrustScore: 0,
        exportFieldsCsv: 'summary',
        taskPayloadJson: '{}',
        jsonSchemaText: JSON.stringify(
          { type: 'object', required: ['summary'], properties: { summary: { type: 'string', minLength: 5 } } },
          null,
          2,
        ),
      });
      draw();
    });

    container.querySelectorAll<HTMLButtonElement>('[data-remove-role]').forEach((btn) => {
      btn.addEventListener('click', () => {
        syncAllInputs();
        const idx = Number(btn.dataset.removeRole);
        const removedSlug = draft.roles[idx]?.slug;
        draft.roles.splice(idx, 1);
        for (const r of draft.roles) {
          r.dependsOn = r.dependsOn.filter((d) => d !== removedSlug);
        }
        draw();
      });
    });

    container.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('[data-rf]').forEach((el) => {
      if (el instanceof HTMLInputElement && el.dataset.rf === 'budgetDollars') {
        el.addEventListener('input', updateBudgetMeter);
      }
      el.addEventListener('change', () => {
        syncAllInputs();
        const idx = Number(el.dataset.idx);
        const field = el.dataset.rf as keyof RoleDraft;
        const role = draft.roles[idx];
        if (!role) return;

        if (el instanceof HTMLInputElement && el.type === 'checkbox') {
          (role as unknown as Record<string, unknown>)[field] = el.checked;
          if (field === 'enableGeoOtp') draw();
        } else if (el instanceof HTMLInputElement && el.type === 'number') {
          (role as unknown as Record<string, unknown>)[field] = Number(el.value);
          if (field === 'budgetDollars') updateBudgetMeter();
        } else {
          const prevSlug = role.slug;
          (role as unknown as Record<string, unknown>)[field] = el.value;
          if (field === 'slug' && prevSlug !== el.value) {
            for (const other of draft.roles) {
              other.dependsOn = other.dependsOn.map((d) => (d === prevSlug ? el.value : d));
            }
            draw();
          }
        }
      });
    });

    container.querySelectorAll<HTMLInputElement>('[data-dep-idx]').forEach((cb) => {
      cb.addEventListener('change', () => {
        const idx = Number(cb.dataset.depIdx);
        const slug = cb.dataset.depSlug!;
        const role = draft.roles[idx];
        if (!role) return;
        if (cb.checked) {
          if (!role.dependsOn.includes(slug)) role.dependsOn.push(slug);
        } else {
          role.dependsOn = role.dependsOn.filter((d) => d !== slug);
        }
      });
    });

    container.querySelector('#btn-cancel-create')?.addEventListener('click', callbacks.onGoToPrincipal);

    let isSubmittingOrg = false;
    container.querySelector('#form-create-org')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (isSubmittingOrg) return;
      syncAllInputs();
      const feedback = container.querySelector<HTMLElement>('#create-org-feedback');
      const submitBtn = container.querySelector<HTMLButtonElement>('#form-create-org button[type="submit"]');
      const originalSubmitText = submitBtn?.textContent?.trim() || 'Create Job';
      const setErr = (msg: string) => {
        if (feedback) {
          feedback.innerHTML = `<div class="alert alert-error">${escapeHtml(msg)}</div>`;
          feedback.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
        showToast(msg, 'error');
      };

      isSubmittingOrg = true;
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.setAttribute('aria-busy', 'true');
        submitBtn.textContent = 'Launching Job...';
      }

      try {
        const usedSlugs = new Set<string>();
        const roles = draft.roles.map((r, idx) => {
          const taskPayload = r.taskPayloadJson.trim() ? JSON.parse(r.taskPayloadJson) : {};
          const jsonSchema = r.jsonSchemaText.trim() ? JSON.parse(r.jsonSchemaText) : undefined;
          let slug = toKebabSlug(r.slug.trim() || r.title.trim(), idx);
          while (usedSlugs.has(slug)) {
            slug = `${slug}-${idx + 1}`;
          }
          usedSlugs.add(slug);
          return {
            slug,
            title: r.title.trim(),
            description: r.description.trim(),
            participantKind: r.participantKind,
            requiredCapabilities: r.capabilitiesCsv
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean),
            dependsOn: r.dependsOn,
            budgetMinor: dollarsToMinor(r.budgetDollars),
            claimTtlSeconds: Math.max(30, Math.round(r.claimTtlMinutes * 60)),
            taskPayload,
            acceptance: {
              ...(jsonSchema ? { jsonSchema } : {}),
              ...(r.enableGeoOtp
                ? {
                    geoOtp: {
                      targetLat: r.targetLat,
                      targetLng: r.targetLng,
                      maxDistanceMeters: r.maxDistanceMeters,
                      requirePhotoProof: true,
                      requireOtp: true,
                      maxLocationAgeSeconds: 1800,
                    },
                  }
                : {}),
              ...(r.holdbackPercent > 0
                ? {
                    holdback: {
                      bps: Math.round(r.holdbackPercent * 100),
                      durationSeconds: Math.max(60, Math.round(r.holdbackHours * 3600)),
                    },
                  }
                : {}),
              requirePrincipalApproval: r.requirePrincipalApproval,
              ...(r.minTrustScore > 0 ? { minTrustScore: r.minTrustScore } : {}),
              exportFields: r.exportFieldsCsv
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean),
            },
          };
        });

        const res = await apiRequest<{ organization: { id: string; title: string } }>('POST', '/v1/orgs', {
          principalToken: session.principalAuthToken,
          body: {
            principalId: session.principalId,
            title: draft.title.trim(),
            description: draft.description.trim(),
            currency: draft.currency,
            budgetCapMinor: dollarsToMinor(draft.budgetCapDollars),
            ttlSeconds: Math.max(60, Math.round(draft.ttlHours * 3600)),
            autoCloseOnComplete: draft.autoCloseOnComplete,
            roles,
          },
        });

        showToast(`Job "${res.organization.title}" launched!`, 'success');
        callbacks.onOrgCreated(res.organization.id);
      } catch (err) {
        setErr((err as Error).message);
      } finally {
        isSubmittingOrg = false;
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.removeAttribute('aria-busy');
          submitBtn.textContent = originalSubmitText;
        }
      }
    });
  };

  draw();
}
