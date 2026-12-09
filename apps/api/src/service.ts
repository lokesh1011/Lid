import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  LidError,
  OrgSpecSchema,
  CreatePrincipalRequestSchema,
  UpdatePrincipalBudgetRequestSchema,
  CreateParticipantRequestSchema,
  ClaimTaskRequestSchema,
  SubmitTaskRequestSchema,
  ApproveTaskRequestSchema,
  RejectTaskRequestSchema,
  DisputeTaskRequestSchema,
  ResolveDisputeRequestSchema,
  CloseOrgRequestSchema,
  RateTaskParticipantRequestSchema,
  compileRoleDag,
  computeHoldbackSplit,
  centsToUsdcAtomic,
  inspectUntrustedSubmission,
  buildUntrustedUpstreamArtifact,
  computeParticipantReputation,
  type AcceptanceSpec,
  type OrgStatus,
  type ParticipantKind,
  type ParticipantReputation,
  type PrincipalRatingRecord,
  type ProofMetadata,
  type TaskSpec,
  type TaskStatus,
  type UntrustedUpstreamArtifact,
} from 'lid-protocol';
import {
  type LidDatabase,
  type LedgerEntryRecord,
  type OrgEscrowBalances,
  type PrincipalBudgetSummary,
  type AuditEventRow,
  appendAuditEvent,
  getOrgEscrowBalances,
  getPrincipalBudgetSummary,
  listAuditEvents,
  listMaturedHoldbacks,
  listOrgLedgerEntries,
  recordLedgerEntryTx,
} from '@lid/db';
import {
  evaluateDeterministicGates,
  hashOtp,
  type DeterministicVerificationOutcome,
} from './gates.js';
import {
  verifyBaseMainnetUsdcTransfer,
  verifyWalletAuthSignature,
  type BaseUsdcVerifierFn,
  type VerifiedBaseUsdcTransfer,
  type WalletSignatureVerifierFn,
} from './defi.js';

export interface LidServiceOptions {
  db: LidDatabase;
  now?: () => Date;
  verifyUsdcTransfer?: BaseUsdcVerifierFn;
  verifyWalletSignature?: WalletSignatureVerifierFn;
}

export interface PrincipalRecord {
  id: string;
  name: string;
  budgetCapMinor: number;
  currency: string;
  createdAt: string;
  updatedAt: string;
}

export interface ParticipantRecord {
  id: string;
  name: string;
  kind: ParticipantKind;
  capabilities: string[];
  verified: boolean;
  walletAddress: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface SubmissionView {
  id: string;
  taskId: string;
  orgId: string;
  claimId: string;
  participantId: string;
  status: string;
  untrustedPayload: Record<string, unknown>;
  proofMetadata: ProofMetadata;
  contentHash: string;
  quarantineFlags: string[];
  gateResult: DeterministicVerificationOutcome;
  submittedAt: string;
  decidedAt: string | null;
}

export interface SweepReport {
  sweptAt: string;
  expiredClaims: number;
  releasedHoldbacks: number;
  autoClosedOrgs: number;
  expiredOrgs: number;
}

function hashPrincipalToken(token: string): string {
  return createHash('sha256').update(`lid_principal_tok:${token}`, 'utf8').digest('hex');
}

function verifyPrincipalTokenHash(token: string | undefined, expectedHash: string): boolean {
  if (!token) return false;
  const computed = hashPrincipalToken(token);
  const a = Buffer.from(computed, 'hex');
  const b = Buffer.from(expectedHash, 'hex');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function generateOtpCode(): string {
  return String(randomInt(100_000, 1_000_000));
}

function generatePrincipalToken(): string {
  return `lid_ptok_${randomBytes(24).toString('hex')}`;
}

function generateWorkerLinkToken(): string {
  return `lid_wlnk_${randomBytes(16).toString('hex')}`;
}

interface WalletAuthChallengeRecord {
  nonce: string;
  walletAddress: string | null;
  message: string;
  issuedAt: string;
  expiresAtMs: number;
}

const WALLET_CHALLENGE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const DEFAULT_WALLET_PRINCIPAL_CAP_MINOR = 100_000; // $1,000.00 default editable cap

export class LidService {
  public readonly db: LidDatabase;
  private readonly nowFn: () => Date;
  private readonly verifyUsdcTransfer: BaseUsdcVerifierFn;
  private readonly verifyWalletSignature: WalletSignatureVerifierFn;
  private readonly walletAuthNonces = new Map<string, WalletAuthChallengeRecord>();

  constructor(options: LidServiceOptions) {
    this.db = options.db;
    this.nowFn = options.now ?? (() => new Date());
    this.verifyUsdcTransfer = options.verifyUsdcTransfer ?? verifyBaseMainnetUsdcTransfer;
    this.verifyWalletSignature = options.verifyWalletSignature ?? verifyWalletAuthSignature;
  }

  public now(): Date {
    return this.nowFn();
  }

  private nowIso(): string {
    return this.nowFn().toISOString();
  }

  // ===========================================================================
  // Principals & Participants
  // ===========================================================================

  public createPrincipal(rawInput: unknown): {
    principal: PrincipalRecord;
    authToken: string;
    budgetSummary: PrincipalBudgetSummary;
  } {
    const parsed = CreatePrincipalRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new LidError('VALIDATION_ERROR', parsed.error.message, 400, {
        issues: parsed.error.issues,
      });
    }
    const input = parsed.data;
    const id = input.id ?? `pri_${randomUUID().slice(0, 12)}`;
    const authToken = generatePrincipalToken();
    const authTokenHash = hashPrincipalToken(authToken);
    const nowIso = this.nowIso();

    this.db.transaction(() => {
      const existing = this.db.sqlite
        .prepare(`SELECT id FROM principals WHERE id = ?`)
        .get(id);
      if (existing) {
        throw new LidError('CONFLICT', `Principal "${id}" already exists`, 409);
      }

      this.db.sqlite
        .prepare(
          `INSERT INTO principals (id, name, budget_cap_minor, currency, auth_token_hash, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, input.name, input.budgetCapMinor, input.currency, authTokenHash, nowIso, nowIso);

      appendAuditEvent(this.db, {
        actorType: 'PRINCIPAL',
        actorId: id,
        eventType: 'PRINCIPAL_CREATED',
        details: { budgetCapMinor: input.budgetCapMinor, currency: input.currency },
        nowIso,
      });
    });

    const principal: PrincipalRecord = {
      id,
      name: input.name,
      budgetCapMinor: input.budgetCapMinor,
      currency: input.currency,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    return {
      principal,
      authToken,
      budgetSummary: getPrincipalBudgetSummary(this.db, id),
    };
  }

  private pruneExpiredWalletChallenges(nowMs: number): void {
    for (const [k, v] of this.walletAuthNonces.entries()) {
      if (v.expiresAtMs <= nowMs) {
        this.walletAuthNonces.delete(k);
      }
    }
  }

  /**
   * Issues a short-lived, single-use SIWE challenge message for passwordless
   * Wallet Sign-In (= Principal Account).
   */
  public createWalletAuthChallenge(input: {
    walletAddress?: string;
    domain?: string;
  } = {}): {
    nonce: string;
    message: string;
    issuedAt: string;
    expiresAt: string;
  } {
    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    this.pruneExpiredWalletChallenges(nowMs);

    let normalizedAddress: string | null = null;
    if (input.walletAddress !== undefined && input.walletAddress.trim() !== '') {
      const addr = input.walletAddress.trim();
      if (!/^0x[a-fA-F0-9]{40}$/.test(addr)) {
        throw new LidError('VALIDATION_ERROR', 'Invalid EVM wallet address format (0x + 40 hex chars)', 400);
      }
      normalizedAddress = addr.toLowerCase();
    }

    const nonce = randomBytes(16).toString('hex');
    const issuedAt = nowDate.toISOString();
    const expiresAtMs = nowMs + WALLET_CHALLENGE_TTL_MS;
    const expiresAt = new Date(expiresAtMs).toISOString();
    const domain = (input.domain ?? 'lid-v01.onrender.com').replace(/[\r\n]/g, '').slice(0, 120);

    const lines = [
      'Sign in to LID v0.1 Protocol',
      '',
      `Domain: ${domain}`,
      ...(normalizedAddress ? [`Wallet: ${normalizedAddress}`] : []),
      'Network: Base Mainnet (Chain ID 8453)',
      `Nonce: ${nonce}`,
      `Issued At: ${issuedAt}`,
      '',
      'This signature is free (no gas) and logs you into your LID account.',
    ];
    const message = lines.join('\n');

    this.walletAuthNonces.set(nonce, {
      nonce,
      walletAddress: normalizedAddress,
      message,
      issuedAt,
      expiresAtMs,
    });

    return { nonce, message, issuedAt, expiresAt };
  }

  /**
   * Cryptographically verifies the user's wallet signature against a single-use
   * server nonce and automatically creates or logs into their Principal account
   * deterministically bound to that 0x wallet address.
   */
  public async authenticateWithWalletSignature(rawInput: unknown): Promise<{
    principal: PrincipalRecord;
    authToken: string;
    walletAddress: string;
    isNewAccount: boolean;
    budgetSummary: PrincipalBudgetSummary;
    organizations: ReturnType<LidService['listOrgs']>;
  }> {
    const body = (rawInput && typeof rawInput === 'object' ? rawInput : {}) as Record<
      string,
      unknown
    >;
    const walletAddress = typeof body.walletAddress === 'string' ? body.walletAddress.trim() : '';
    const nonce = typeof body.nonce === 'string' ? body.nonce.trim() : '';
    const signature = typeof body.signature === 'string' ? body.signature.trim() : '';
    const defaultCapRaw = body.defaultBudgetCapMinor;

    if (!/^0x[a-fA-F0-9]{40}$/.test(walletAddress)) {
      throw new LidError('VALIDATION_ERROR', 'Valid 0x wallet address is required', 400);
    }
    if (!nonce || nonce.length < 16) {
      throw new LidError('VALIDATION_ERROR', 'Valid sign-in nonce is required', 400);
    }
    if (!/^0x[a-fA-F0-9]+$/.test(signature) || signature.length < 130) {
      throw new LidError('VALIDATION_ERROR', 'Valid hex wallet signature is required', 400);
    }

    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();
    this.pruneExpiredWalletChallenges(nowMs);

    const challenge = this.walletAuthNonces.get(nonce);
    if (!challenge || challenge.expiresAtMs <= nowMs) {
      appendAuditEvent(this.db, {
        actorType: 'UNAUTHORIZED_CALLER',
        actorId: walletAddress.toLowerCase(),
        eventType: 'WALLET_AUTH_NONCE_INVALID',
        severity: 'SECURITY_ALERT',
        details: { walletAddress: walletAddress.toLowerCase() },
        nowIso,
      });
      throw new LidError(
        'FORBIDDEN',
        'Sign-in challenge expired or already used. Please connect your wallet again.',
        403,
      );
    }

    // Strict single-use anti-replay: burn nonce immediately before signature check
    this.walletAuthNonces.delete(nonce);

    const normalizedAddr = walletAddress.toLowerCase();
    if (challenge.walletAddress && challenge.walletAddress !== normalizedAddr) {
      appendAuditEvent(this.db, {
        actorType: 'UNAUTHORIZED_CALLER',
        actorId: normalizedAddr,
        eventType: 'WALLET_AUTH_ADDRESS_MISMATCH',
        severity: 'SECURITY_ALERT',
        details: { expected: challenge.walletAddress, actual: normalizedAddr },
        nowIso,
      });
      throw new LidError('FORBIDDEN', 'Wallet address does not match sign-in challenge.', 403);
    }

    const verified = await this.verifyWalletSignature({
      address: walletAddress,
      message: challenge.message,
      signature,
    });

    if (!verified) {
      appendAuditEvent(this.db, {
        actorType: 'UNAUTHORIZED_CALLER',
        actorId: normalizedAddr,
        eventType: 'WALLET_AUTH_SIGNATURE_INVALID',
        severity: 'SECURITY_ALERT',
        details: { walletAddress: normalizedAddr },
        nowIso,
      });
      throw new LidError(
        'FORBIDDEN',
        'Invalid wallet signature. Cryptographic ownership verification failed.',
        403,
      );
    }

    // Deterministic Principal ID bound 1:1 to this 0x wallet address (fits canonical 9-table schema)
    const principalId = `pri_w_${normalizedAddr.slice(2)}`;
    const authToken = generatePrincipalToken();
    const authTokenHash = hashPrincipalToken(authToken);
    const defaultBudgetCapMinor =
      typeof defaultCapRaw === 'number' && Number.isSafeInteger(defaultCapRaw) && defaultCapRaw > 0
        ? defaultCapRaw
        : DEFAULT_WALLET_PRINCIPAL_CAP_MINOR;
    const displayName = `Wallet ${walletAddress.slice(0, 6)}…${walletAddress.slice(-4)}`;

    let isNewAccount = false;
    let principal!: PrincipalRecord;

    this.db.transaction(() => {
      const existing = this.db.sqlite
        .prepare(
          `SELECT id, name, budget_cap_minor, currency, created_at, updated_at
           FROM principals WHERE id = ?`,
        )
        .get(principalId) as
        | {
            id: string;
            name: string;
            budget_cap_minor: number;
            currency: string;
            created_at: string;
            updated_at: string;
          }
        | undefined;

      if (existing) {
        this.db.sqlite
          .prepare(`UPDATE principals SET auth_token_hash = ?, updated_at = ? WHERE id = ?`)
          .run(authTokenHash, nowIso, principalId);

        principal = {
          id: existing.id,
          name: existing.name,
          budgetCapMinor: Number(existing.budget_cap_minor),
          currency: existing.currency,
          createdAt: existing.created_at,
          updatedAt: nowIso,
        };
      } else {
        isNewAccount = true;
        this.db.sqlite
          .prepare(
            `INSERT INTO principals (id, name, budget_cap_minor, currency, auth_token_hash, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            principalId,
            displayName,
            defaultBudgetCapMinor,
            'USDC',
            authTokenHash,
            nowIso,
            nowIso,
          );

        appendAuditEvent(this.db, {
          actorType: 'PRINCIPAL',
          actorId: principalId,
          eventType: 'PRINCIPAL_CREATED',
          details: {
            authMode: 'WALLET_SIGNATURE',
            walletAddress: normalizedAddr,
            budgetCapMinor: defaultBudgetCapMinor,
            currency: 'USDC',
          },
          nowIso,
        });

        principal = {
          id: principalId,
          name: displayName,
          budgetCapMinor: defaultBudgetCapMinor,
          currency: 'USDC',
          createdAt: nowIso,
          updatedAt: nowIso,
        };
      }

      appendAuditEvent(this.db, {
        actorType: 'PRINCIPAL',
        actorId: principalId,
        eventType: 'WALLET_PRINCIPAL_LOGIN',
        details: {
          walletAddress: normalizedAddr,
          isNewAccount,
          nonce,
        },
        nowIso,
      });
    });

    return {
      principal,
      authToken,
      walletAddress,
      isNewAccount,
      budgetSummary: getPrincipalBudgetSummary(this.db, principalId),
      organizations: this.listOrgs({ principalId }),
    };
  }

  public getPrincipal(principalId: string): {
    principal: PrincipalRecord;
    budgetSummary: PrincipalBudgetSummary;
  } {
    const row = this.db.sqlite
      .prepare(
        `SELECT id, name, budget_cap_minor, currency, created_at, updated_at
         FROM principals WHERE id = ?`,
      )
      .get(principalId) as
      | {
          id: string;
          name: string;
          budget_cap_minor: number;
          currency: string;
          created_at: string;
          updated_at: string;
        }
      | undefined;

    if (!row) {
      throw new LidError('NOT_FOUND', `Principal "${principalId}" not found`, 404);
    }

    return {
      principal: {
        id: row.id,
        name: row.name,
        budgetCapMinor: Number(row.budget_cap_minor),
        currency: row.currency,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      },
      budgetSummary: getPrincipalBudgetSummary(this.db, principalId),
    };
  }

  public verifyPrincipalCredentials(
    principalId: string,
    principalAuthToken: string | undefined,
  ): { principal: PrincipalRecord; budgetSummary: PrincipalBudgetSummary } {
    const info = this.getPrincipal(principalId);
    if (!this.isValidPrincipalAuth(principalId, principalAuthToken)) {
      throw new LidError('UNAUTHORIZED', 'Invalid Principal ID or authorization token', 401);
    }
    return info;
  }

  public updatePrincipalBudget(
    principalId: string,
    principalAuthToken: string | undefined,
    rawInput: unknown,
  ): { principal: PrincipalRecord; budgetSummary: PrincipalBudgetSummary } {
    this.assertPrincipalAuth(principalId, principalAuthToken, null, null);
    const parsed = UpdatePrincipalBudgetRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new LidError('VALIDATION_ERROR', parsed.error.message, 400);
    }
    const { budgetCapMinor } = parsed.data;
    const nowIso = this.nowIso();

    this.db.transaction(() => {
      const summary = getPrincipalBudgetSummary(this.db, principalId);
      if (budgetCapMinor < summary.committedMinor) {
        throw new LidError(
          'BUDGET_EXCEEDED',
          `Cannot lower budget cap (${budgetCapMinor}) below currently committed escrow (${summary.committedMinor})`,
          409,
        );
      }

      this.db.sqlite
        .prepare(`UPDATE principals SET budget_cap_minor = ?, updated_at = ? WHERE id = ?`)
        .run(budgetCapMinor, nowIso, principalId);

      appendAuditEvent(this.db, {
        actorType: 'PRINCIPAL',
        actorId: principalId,
        eventType: 'PRINCIPAL_BUDGET_UPDATED',
        details: { previousCapMinor: summary.budgetCapMinor, newCapMinor: budgetCapMinor },
        nowIso,
      });
    });

    return this.getPrincipal(principalId);
  }

  public createParticipant(rawInput: unknown): ParticipantRecord {
    const parsed = CreateParticipantRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new LidError('VALIDATION_ERROR', parsed.error.message, 400, {
        issues: parsed.error.issues,
      });
    }
    const input = parsed.data;
    const id = input.id ?? `par_${randomUUID().slice(0, 12)}`;
    const nowIso = this.nowIso();

    const mergedMetadata: Record<string, unknown> = {
      ...input.metadata,
      ...(input.walletAddress ? { walletAddress: input.walletAddress } : {}),
    };
    const walletAddress =
      typeof mergedMetadata.walletAddress === 'string' ? mergedMetadata.walletAddress : null;

    this.db.transaction(() => {
      const existing = this.db.sqlite
        .prepare(`SELECT id FROM participants WHERE id = ?`)
        .get(id);
      if (existing) {
        throw new LidError('CONFLICT', `Participant "${id}" already exists`, 409);
      }

      this.db.sqlite
        .prepare(
          `INSERT INTO participants (id, name, kind, capabilities_json, verified, metadata_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.name,
          input.kind,
          JSON.stringify(input.capabilities),
          input.verified ? 1 : 0,
          JSON.stringify(mergedMetadata),
          nowIso,
        );
    });

    return {
      id,
      name: input.name,
      kind: input.kind,
      capabilities: input.capabilities,
      verified: input.verified,
      walletAddress,
      metadata: mergedMetadata,
      createdAt: nowIso,
    };
  }

  public getParticipant(participantId: string): ParticipantRecord {
    const row = this.db.sqlite
      .prepare(
        `SELECT id, name, kind, capabilities_json, verified, metadata_json, created_at
         FROM participants WHERE id = ?`,
      )
      .get(participantId) as
      | {
          id: string;
          name: string;
          kind: ParticipantKind;
          capabilities_json: string;
          verified: number;
          metadata_json: string;
          created_at: string;
        }
      | undefined;

    if (!row) {
      throw new LidError('NOT_FOUND', `Participant "${participantId}" not found`, 404);
    }

    const metadata = JSON.parse(row.metadata_json) as Record<string, unknown>;
    const walletAddress =
      typeof metadata.walletAddress === 'string' ? metadata.walletAddress : null;

    return {
      id: row.id,
      name: row.name,
      kind: row.kind,
      capabilities: JSON.parse(row.capabilities_json) as string[],
      verified: row.verified === 1,
      walletAddress,
      metadata,
      createdAt: row.created_at,
    };
  }

  public getParticipantReputation(participantId: string): ParticipantReputation {
    this.getParticipant(participantId);

    const completedRow = this.db.sqlite
      .prepare(
        `SELECT COUNT(DISTINCT s.task_id) AS cnt
         FROM submissions s
         INNER JOIN tasks t ON t.approved_submission_id = s.id
         WHERE s.participant_id = ? AND t.status = 'COMPLETED'`,
      )
      .get(participantId) as { cnt: number };

    const earnedRow = this.db.sqlite
      .prepare(
        `SELECT COALESCE(SUM(amount_minor), 0) AS total
         FROM escrow_ledger
         WHERE participant_id = ? AND entry_type = 'RELEASE'`,
      )
      .get(participantId) as { total: number };

    const subStats = this.db.sqlite
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN status IN ('VERIFIED', 'APPROVED') THEN 1 ELSE 0 END), 0) AS verified_cnt,
           COALESCE(SUM(CASE WHEN status = 'REJECTED' THEN 1 ELSE 0 END), 0) AS rejected_cnt,
           COALESCE(SUM(CASE WHEN quarantine_flags_json != '[]' THEN 1 ELSE 0 END), 0) AS injection_cnt
         FROM submissions
         WHERE participant_id = ?`,
      )
      .get(participantId) as {
      verified_cnt: number;
      rejected_cnt: number;
      injection_cnt: number;
    };

    const expiredClaimsRow = this.db.sqlite
      .prepare(
        `SELECT COUNT(*) AS cnt FROM claims WHERE participant_id = ? AND status = 'EXPIRED'`,
      )
      .get(participantId) as { cnt: number };

    // Upheld disputes: REFUND ledger entries whose parent is a DISPUTE_HOLD for this participant
    const disputesUpheldRow = this.db.sqlite
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM escrow_ledger r
         INNER JOIN escrow_ledger d ON d.id = r.parent_entry_id
         WHERE r.entry_type = 'REFUND'
           AND d.entry_type = 'DISPUTE_HOLD'
           AND d.participant_id = ?`,
      )
      .get(participantId) as { cnt: number };

    const ratingEvents = this.db.sqlite
      .prepare(
        `SELECT id, org_id, task_id, actor_id, details_json, created_at
         FROM audit_events
         WHERE event_type = 'PRINCIPAL_RATING_SUBMITTED'
         ORDER BY created_at DESC, rowid DESC`,
      )
      .all() as Array<{
      id: string;
      org_id: string | null;
      task_id: string | null;
      actor_id: string;
      details_json: string;
      created_at: string;
    }>;

    const ratings: PrincipalRatingRecord[] = [];
    for (const ev of ratingEvents) {
      const details = JSON.parse(ev.details_json) as {
        participantId?: string;
        rating?: number;
        comment?: string;
        roleSlug?: string | null;
      };
      if (details.participantId !== participantId || typeof details.rating !== 'number') {
        continue;
      }
      ratings.push({
        id: ev.id,
        taskId: ev.task_id ?? '',
        orgId: ev.org_id ?? '',
        roleSlug: details.roleSlug ?? null,
        principalId: ev.actor_id,
        participantId,
        rating: details.rating,
        comment: details.comment ?? '',
        createdAt: ev.created_at,
      });
    }

    return computeParticipantReputation({
      participantId,
      completedTasks: Number(completedRow.cnt),
      totalEarnedMinor: Number(earnedRow.total),
      verifiedSubmissions: Number(subStats.verified_cnt),
      rejectedSubmissions: Number(subStats.rejected_cnt),
      expiredClaims: Number(expiredClaimsRow.cnt),
      injectionIncidents: Number(subStats.injection_cnt),
      disputesUpheld: Number(disputesUpheldRow.cnt),
      ratings,
    });
  }

  public listParticipants(): Array<ParticipantRecord & { reputation: ParticipantReputation }> {
    const rows = this.db.sqlite
      .prepare(
        `SELECT id, name, kind, capabilities_json, verified, metadata_json, created_at
         FROM participants ORDER BY created_at ASC`,
      )
      .all() as Array<{
      id: string;
      name: string;
      kind: ParticipantKind;
      capabilities_json: string;
      verified: number;
      metadata_json: string;
      created_at: string;
    }>;

    return rows
      .map((row) => {
        const metadata = JSON.parse(row.metadata_json) as Record<string, unknown>;
        return {
          id: row.id,
          name: row.name,
          kind: row.kind,
          capabilities: JSON.parse(row.capabilities_json) as string[],
          verified: row.verified === 1,
          walletAddress: typeof metadata.walletAddress === 'string' ? metadata.walletAddress : null,
          metadata,
          createdAt: row.created_at,
          reputation: this.getParticipantReputation(row.id),
        };
      })
      .sort(
        (a, b) =>
          b.reputation.trustScore - a.reputation.trustScore ||
          b.reputation.completedTasks - a.reputation.completedTasks,
      );
  }

  // ===========================================================================
  // Organizations & Role-DAG Compilation
  // ===========================================================================

  public createOrg(
    rawInput: unknown,
    opts: { principalAuthToken?: string; idempotencyKey?: string } = {},
  ) {
    const parsed = OrgSpecSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new LidError('VALIDATION_ERROR', parsed.error.message, 400, {
        issues: parsed.error.issues,
      });
    }
    const spec = parsed.data;
    const compiled = compileRoleDag(spec);
    const now = this.now();
    const nowIso = now.toISOString();
    const orgExpiresAt = new Date(now.getTime() + spec.ttlSeconds * 1000).toISOString();
    const orgId = `org_${randomUUID().slice(0, 12)}`;

    const isPrincipalAuthed = this.isValidPrincipalAuth(spec.principalId, opts.principalAuthToken);

    this.db.transaction(() => {
      const budget = getPrincipalBudgetSummary(this.db, spec.principalId);
      const usdPegged =
        (budget.currency === 'USD' || budget.currency === 'USDC') &&
        (spec.currency === 'USD' || spec.currency === 'USDC');
      if (budget.currency !== spec.currency && !usdPegged) {
        throw new LidError(
          'VALIDATION_ERROR',
          `Org currency (${spec.currency}) does not match Principal currency (${budget.currency})`,
          400,
        );
      }
      if (spec.budgetCapMinor > budget.remainingCapMinor) {
        throw new LidError(
          'BUDGET_EXCEEDED',
          `Org budgetCapMinor (${spec.budgetCapMinor}) exceeds Principal remaining cap (${budget.remainingCapMinor})`,
          409,
          {
            requestedMinor: spec.budgetCapMinor,
            remainingCapMinor: budget.remainingCapMinor,
            principalBudgetCapMinor: budget.budgetCapMinor,
          },
        );
      }

      this.db.sqlite
        .prepare(
          `INSERT INTO organizations (
            id, principal_id, title, description, currency, budget_cap_minor,
            status, auto_close_on_complete, principal_private_notes, dag_order_json,
            ttl_seconds, expires_at, closed_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?, ?, NULL, ?, ?)`,
        )
        .run(
          orgId,
          spec.principalId,
          spec.title,
          spec.description,
          spec.currency,
          spec.budgetCapMinor,
          spec.autoCloseOnComplete ? 1 : 0,
          spec.principalPrivateNotes ?? null,
          JSON.stringify(compiled.topologicalOrder),
          spec.ttlSeconds,
          orgExpiresAt,
          nowIso,
          nowIso,
        );

      for (const slug of compiled.topologicalOrder) {
        const role = compiled.rolesBySlug.get(slug)!;
        const roleId = `rol_${randomUUID().slice(0, 12)}`;
        const taskId = `tsk_${randomUUID().slice(0, 12)}`;
        const depth = compiled.depthByRole[slug] ?? 0;

        this.db.sqlite
          .prepare(
            `INSERT INTO roles (
              id, org_id, slug, title, description, participant_kind,
              required_capabilities_json, depends_on_json, dag_depth,
              budget_minor, claim_ttl_seconds, task_payload_json,
              acceptance_spec_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            roleId,
            orgId,
            role.slug,
            role.title,
            role.description,
            role.participantKind,
            JSON.stringify(role.requiredCapabilities),
            JSON.stringify(role.dependsOn),
            depth,
            role.budgetMinor,
            role.claimTtlSeconds,
            JSON.stringify(role.taskPayload),
            JSON.stringify(role.acceptance),
            nowIso,
          );

        const initialStatus: TaskStatus = role.dependsOn.length === 0 ? 'OPEN' : 'BLOCKED';
        const needsOtp = Boolean(role.acceptance.geoOtp?.requireOtp);
        const otpCode = needsOtp ? generateOtpCode() : null;
        const otpSalt = needsOtp ? randomBytes(16).toString('hex') : null;
        const otpHash = needsOtp && otpCode && otpSalt ? hashOtp(otpCode, otpSalt) : null;
        const workerLinkToken = generateWorkerLinkToken();

        this.db.sqlite
          .prepare(
            `INSERT INTO tasks (
              id, org_id, role_id, role_slug, status, payout_minor, currency,
              scoped_input_json, upstream_artifacts_json,
              otp_salt, otp_hash, otp_principal_plaintext, worker_link_token,
              active_claim_id, approved_submission_id, expires_at, completed_at,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, NULL, NULL, ?, NULL, ?, ?)`,
          )
          .run(
            taskId,
            orgId,
            roleId,
            role.slug,
            initialStatus,
            role.budgetMinor,
            spec.currency,
            JSON.stringify(role.taskPayload),
            otpSalt,
            otpHash,
            otpCode,
            workerLinkToken,
            orgExpiresAt,
            nowIso,
            nowIso,
          );
      }

      // Lock org escrow cap atomically
      recordLedgerEntryTx(this.db, {
        orgId,
        entryType: 'LOCK',
        amountMinor: spec.budgetCapMinor,
        currency: spec.currency,
        idempotencyKey: opts.idempotencyKey ?? `lock:${orgId}`,
        actorType: 'PRINCIPAL',
        actorId: spec.principalId,
        reason: `Locked escrow cap for organization "${spec.title}"`,
        nowIso,
      });

      appendAuditEvent(this.db, {
        orgId,
        actorType: isPrincipalAuthed ? 'PRINCIPAL' : 'AGENT_ORCHESTRATOR',
        actorId: spec.principalId,
        eventType: 'ORG_CREATED',
        details: {
          title: spec.title,
          budgetCapMinor: spec.budgetCapMinor,
          totalRoleBudgetMinor: compiled.totalRoleBudgetMinor,
          contingencyMinor: compiled.contingencyMinor,
          dagOrder: compiled.topologicalOrder,
          expiresAt: orgExpiresAt,
        },
        nowIso,
      });
    });

    return this.getOrg(orgId, { principalAuthToken: opts.principalAuthToken });
  }

  public listOrgs(filters: { principalId?: string; status?: OrgStatus } = {}) {
    this.runMaintenanceSweep();

    const clauses: string[] = [];
    const args: unknown[] = [];
    if (filters.principalId) {
      clauses.push('principal_id = ?');
      args.push(filters.principalId);
    }
    if (filters.status) {
      clauses.push('status = ?');
      args.push(filters.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';

    const rows = this.db.sqlite
      .prepare(
        `SELECT id, principal_id, title, description, currency, budget_cap_minor,
                status, auto_close_on_complete, dag_order_json, ttl_seconds,
                expires_at, closed_at, created_at, updated_at
         FROM organizations
         ${where}
         ORDER BY created_at DESC`,
      )
      .all(...args) as Array<{
      id: string;
      principal_id: string;
      title: string;
      description: string;
      currency: string;
      budget_cap_minor: number;
      status: OrgStatus;
      auto_close_on_complete: number;
      dag_order_json: string;
      ttl_seconds: number;
      expires_at: string;
      closed_at: string | null;
      created_at: string;
      updated_at: string;
    }>;

    return rows.map((r) => ({
      id: r.id,
      principalId: r.principal_id,
      title: r.title,
      description: r.description,
      currency: r.currency,
      budgetCapMinor: Number(r.budget_cap_minor),
      status: r.status,
      autoCloseOnComplete: r.auto_close_on_complete === 1,
      dagOrder: JSON.parse(r.dag_order_json) as string[],
      ttlSeconds: r.ttl_seconds,
      expiresAt: r.expires_at,
      closedAt: r.closed_at,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      balances: getOrgEscrowBalances(this.db, r.id),
    }));
  }

  public getOrg(orgId: string, opts: { principalAuthToken?: string } = {}) {
    this.runMaintenanceSweep();

    const org = this.db.sqlite
      .prepare(
        `SELECT id, principal_id, title, description, currency, budget_cap_minor,
                status, auto_close_on_complete, principal_private_notes, dag_order_json,
                ttl_seconds, expires_at, closed_at, created_at, updated_at
         FROM organizations WHERE id = ?`,
      )
      .get(orgId) as
      | {
          id: string;
          principal_id: string;
          title: string;
          description: string;
          currency: string;
          budget_cap_minor: number;
          status: OrgStatus;
          auto_close_on_complete: number;
          principal_private_notes: string | null;
          dag_order_json: string;
          ttl_seconds: number;
          expires_at: string;
          closed_at: string | null;
          created_at: string;
          updated_at: string;
        }
      | undefined;

    if (!org) {
      throw new LidError('NOT_FOUND', `Organization "${orgId}" not found`, 404);
    }

    const isPrincipalView = this.isValidPrincipalAuth(org.principal_id, opts.principalAuthToken);

    const roleRows = this.db.sqlite
      .prepare(
        `SELECT r.id, r.slug, r.title, r.description, r.participant_kind,
                r.required_capabilities_json, r.depends_on_json, r.dag_depth,
                r.budget_minor, r.claim_ttl_seconds, r.acceptance_spec_json,
                t.id AS task_id, t.status AS task_status, t.payout_minor,
                t.worker_link_token, t.active_claim_id, t.approved_submission_id,
                t.otp_principal_plaintext, t.expires_at AS task_expires_at,
                t.completed_at AS task_completed_at, t.created_at AS task_created_at,
                t.updated_at AS task_updated_at
         FROM roles r
         INNER JOIN tasks t ON t.role_id = r.id
         WHERE r.org_id = ?
         ORDER BY r.dag_depth ASC, r.rowid ASC`,
      )
      .all(orgId) as Array<{
      id: string;
      slug: string;
      title: string;
      description: string;
      participant_kind: ParticipantKind;
      required_capabilities_json: string;
      depends_on_json: string;
      dag_depth: number;
      budget_minor: number;
      claim_ttl_seconds: number;
      acceptance_spec_json: string;
      task_id: string;
      task_status: TaskStatus;
      payout_minor: number;
      worker_link_token: string | null;
      active_claim_id: string | null;
      approved_submission_id: string | null;
      otp_principal_plaintext: string | null;
      task_expires_at: string;
      task_completed_at: string | null;
      task_created_at: string;
      task_updated_at: string;
    }>;

    const tasks = roleRows.map((row) => {
      const base = {
        id: row.task_id,
        orgId: org.id,
        roleId: row.id,
        roleSlug: row.slug,
        title: row.title,
        description: row.description,
        participantKind: row.participant_kind,
        requiredCapabilities: JSON.parse(row.required_capabilities_json) as string[],
        dependsOn: JSON.parse(row.depends_on_json) as string[],
        dagDepth: row.dag_depth,
        status: row.task_status,
        payoutMinor: Number(row.payout_minor),
        currency: org.currency,
        claimTtlSeconds: row.claim_ttl_seconds,
        acceptance: JSON.parse(row.acceptance_spec_json) as AcceptanceSpec,
        activeClaimId: row.active_claim_id,
        approvedSubmissionId: row.approved_submission_id,
        expiresAt: row.task_expires_at,
        completedAt: row.task_completed_at,
        createdAt: row.task_created_at,
        updatedAt: row.task_updated_at,
      };

      if (isPrincipalView) {
        const subs = this.listTaskSubmissions(row.task_id).map((s) => {
          const par = this.getParticipant(s.participantId);
          return {
            ...s,
            participantName: par.name,
            participantWalletAddress: par.walletAddress,
            participantReputation: this.getParticipantReputation(s.participantId),
          };
        });
        const approvedSub = row.approved_submission_id
          ? subs.find((s) => s.id === row.approved_submission_id)
          : undefined;
        const ratingEvent = this.db.sqlite
          .prepare(
            `SELECT id, details_json, created_at FROM audit_events
             WHERE task_id = ? AND event_type = 'PRINCIPAL_RATING_SUBMITTED'
             LIMIT 1`,
          )
          .get(row.task_id) as
          | { id: string; details_json: string; created_at: string }
          | undefined;
        const parsedRating = ratingEvent
          ? (JSON.parse(ratingEvent.details_json) as {
              rating: number;
              comment?: string;
              participantId: string;
            })
          : null;

        return {
          ...base,
          workerLinkToken: row.worker_link_token,
          principalOtpCode: row.otp_principal_plaintext,
          approvedParticipantId: approvedSub?.participantId ?? null,
          principalRating: parsedRating
            ? {
                rating: parsedRating.rating,
                comment: parsedRating.comment ?? '',
                participantId: parsedRating.participantId,
                createdAt: ratingEvent!.created_at,
              }
            : null,
          submissions: subs,
        };
      }
      // Scoped non-principal summary: NO OTP plaintext, NO workerLinkToken, NO raw submissions
      return base;
    });

    const balances = getOrgEscrowBalances(this.db, orgId);
    const ledger = listOrgLedgerEntries(this.db, orgId);
    const auditEvents = listAuditEvents(this.db, orgId);

    return {
      id: org.id,
      principalId: org.principal_id,
      title: org.title,
      description: org.description,
      currency: org.currency,
      budgetCapMinor: Number(org.budget_cap_minor),
      status: org.status,
      autoCloseOnComplete: org.auto_close_on_complete === 1,
      dagOrder: JSON.parse(org.dag_order_json) as string[],
      ttlSeconds: org.ttl_seconds,
      expiresAt: org.expires_at,
      closedAt: org.closed_at,
      createdAt: org.created_at,
      updatedAt: org.updated_at,
      ...(isPrincipalView
        ? {
            principalPrivateNotes: org.principal_private_notes,
            pendingApprovals: tasks
              .filter((t) => t.status === 'AWAITING_PRINCIPAL_APPROVAL')
              .map((t) => ({
                taskId: t.id,
                roleSlug: t.roleSlug,
                title: t.title,
                payoutMinor: t.payoutMinor,
                holdbackBps: t.acceptance.holdback?.bps ?? 0,
                submissions: ('submissions' in t ? t.submissions : []) as SubmissionView[],
              })),
          }
        : {}),
      tasks,
      balances,
      ledger,
      auditEvents,
    };
  }

  public getOrgLedger(orgId: string): {
    balances: OrgEscrowBalances;
    entries: LedgerEntryRecord[];
  } {
    this.runMaintenanceSweep();
    return {
      balances: getOrgEscrowBalances(this.db, orgId),
      entries: listOrgLedgerEntries(this.db, orgId),
    };
  }

  public getOrgAudit(orgId: string): AuditEventRow[] {
    const org = this.db.sqlite
      .prepare(`SELECT id FROM organizations WHERE id = ?`)
      .get(orgId);
    if (!org) {
      throw new LidError('NOT_FOUND', `Organization "${orgId}" not found`, 404);
    }
    return listAuditEvents(this.db, orgId);
  }

  // ===========================================================================
  // Open Task Discovery & Scoped Per-Task Context (Safety Invariant #3)
  // ===========================================================================

  public listOpenTasks(
    filters: {
      capability?: string;
      participantKind?: ParticipantKind;
      orgId?: string;
      roleSlug?: string;
    } = {},
  ): TaskSpec[] {
    this.runMaintenanceSweep();

    const clauses = [`t.status = 'OPEN'`, `o.status = 'ACTIVE'`];
    const args: unknown[] = [];

    if (filters.participantKind) {
      clauses.push('r.participant_kind = ?');
      args.push(filters.participantKind);
    }
    if (filters.orgId) {
      clauses.push('t.org_id = ?');
      args.push(filters.orgId);
    }
    if (filters.roleSlug) {
      clauses.push('t.role_slug = ?');
      args.push(filters.roleSlug);
    }

    const rows = this.db.sqlite
      .prepare(
        `SELECT t.id, t.org_id, t.role_id, t.role_slug, t.status, t.payout_minor, t.currency,
                t.scoped_input_json, t.upstream_artifacts_json, t.expires_at,
                t.created_at, t.updated_at,
                r.title, r.description, r.participant_kind, r.required_capabilities_json,
                r.depends_on_json, r.claim_ttl_seconds, r.acceptance_spec_json
         FROM tasks t
         INNER JOIN roles r ON r.id = t.role_id
         INNER JOIN organizations o ON o.id = t.org_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY t.created_at ASC`,
      )
      .all(...args) as Array<{
      id: string;
      org_id: string;
      role_id: string;
      role_slug: string;
      status: TaskStatus;
      payout_minor: number;
      currency: string;
      scoped_input_json: string;
      upstream_artifacts_json: string;
      expires_at: string;
      created_at: string;
      updated_at: string;
      title: string;
      description: string;
      participant_kind: ParticipantKind;
      required_capabilities_json: string;
      depends_on_json: string;
      claim_ttl_seconds: number;
      acceptance_spec_json: string;
    }>;

    let tasks: TaskSpec[] = rows.map((row) => ({
      id: row.id,
      orgId: row.org_id,
      roleId: row.role_id,
      roleSlug: row.role_slug,
      title: row.title,
      description: row.description,
      participantKind: row.participant_kind,
      requiredCapabilities: JSON.parse(row.required_capabilities_json) as string[],
      status: row.status,
      payoutMinor: Number(row.payout_minor),
      currency: row.currency,
      claimTtlSeconds: row.claim_ttl_seconds,
      dependsOnRoleSlugs: JSON.parse(row.depends_on_json) as string[],
      scopedInput: JSON.parse(row.scoped_input_json) as Record<string, unknown>,
      upstreamArtifacts: JSON.parse(row.upstream_artifacts_json) as UntrustedUpstreamArtifact[],
      acceptance: JSON.parse(row.acceptance_spec_json) as AcceptanceSpec,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      expiresAt: row.expires_at,
    }));

    if (filters.capability) {
      const cap = filters.capability;
      tasks = tasks.filter((t) => t.requiredCapabilities.includes(cap));
    }

    return tasks;
  }

  public getScopedTask(taskId: string): TaskSpec & {
    activeClaim: {
      id: string;
      participantId: string;
      status: string;
      claimedAt: string;
      expiresAt: string;
    } | null;
  } {
    this.runMaintenanceSweep();

    const row = this.db.sqlite
      .prepare(
        `SELECT t.id, t.org_id, t.role_id, t.role_slug, t.status, t.payout_minor, t.currency,
                t.scoped_input_json, t.upstream_artifacts_json, t.active_claim_id,
                t.expires_at, t.created_at, t.updated_at,
                r.title, r.description, r.participant_kind, r.required_capabilities_json,
                r.depends_on_json, r.claim_ttl_seconds, r.acceptance_spec_json
         FROM tasks t
         INNER JOIN roles r ON r.id = t.role_id
         WHERE t.id = ?`,
      )
      .get(taskId) as
      | {
          id: string;
          org_id: string;
          role_id: string;
          role_slug: string;
          status: TaskStatus;
          payout_minor: number;
          currency: string;
          scoped_input_json: string;
          upstream_artifacts_json: string;
          active_claim_id: string | null;
          expires_at: string;
          created_at: string;
          updated_at: string;
          title: string;
          description: string;
          participant_kind: ParticipantKind;
          required_capabilities_json: string;
          depends_on_json: string;
          claim_ttl_seconds: number;
          acceptance_spec_json: string;
        }
      | undefined;

    if (!row) {
      throw new LidError('NOT_FOUND', `Task "${taskId}" not found`, 404);
    }

    const activeClaim = row.active_claim_id
      ? (this.db.sqlite
          .prepare(
            `SELECT id, participant_id, status, claimed_at, expires_at
             FROM claims WHERE id = ?`,
          )
          .get(row.active_claim_id) as
          | {
              id: string;
              participant_id: string;
              status: string;
              claimed_at: string;
              expires_at: string;
            }
          | undefined)
      : undefined;

    return {
      id: row.id,
      orgId: row.org_id,
      roleId: row.role_id,
      roleSlug: row.role_slug,
      title: row.title,
      description: row.description,
      participantKind: row.participant_kind,
      requiredCapabilities: JSON.parse(row.required_capabilities_json) as string[],
      status: row.status,
      payoutMinor: Number(row.payout_minor),
      currency: row.currency,
      claimTtlSeconds: row.claim_ttl_seconds,
      dependsOnRoleSlugs: JSON.parse(row.depends_on_json) as string[],
      scopedInput: JSON.parse(row.scoped_input_json) as Record<string, unknown>,
      upstreamArtifacts: JSON.parse(row.upstream_artifacts_json) as UntrustedUpstreamArtifact[],
      acceptance: JSON.parse(row.acceptance_spec_json) as AcceptanceSpec,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      expiresAt: row.expires_at,
      activeClaim: activeClaim
        ? {
            id: activeClaim.id,
            participantId: activeClaim.participant_id,
            status: activeClaim.status,
            claimedAt: activeClaim.claimed_at,
            expiresAt: activeClaim.expires_at,
          }
        : null,
    };
  }

  public getTaskByWorkerLinkToken(token: string) {
    const row = this.db.sqlite
      .prepare(`SELECT id FROM tasks WHERE worker_link_token = ?`)
      .get(token) as { id: string } | undefined;

    if (!row) {
      throw new LidError('NOT_FOUND', 'Worker task link token is invalid or expired', 404);
    }
    return this.getScopedTask(row.id);
  }

  // ===========================================================================
  // Claims with Hard TTL
  // ===========================================================================

  public claimTask(taskId: string, rawInput: unknown) {
    const parsed = ClaimTaskRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new LidError('VALIDATION_ERROR', parsed.error.message, 400);
    }
    const input = parsed.data;
    const now = this.now();
    const nowIso = now.toISOString();

    return this.db.transaction(() => {
      this.sweepExpiredTx(nowIso);

      if (input.idempotencyKey) {
        const existingClaim = this.db.sqlite
          .prepare(
            `SELECT id, task_id, org_id, participant_id, status, claimed_at, expires_at
             FROM claims WHERE idempotency_key = ?`,
          )
          .get(input.idempotencyKey) as
          | {
              id: string;
              task_id: string;
              org_id: string;
              participant_id: string;
              status: string;
              claimed_at: string;
              expires_at: string;
            }
          | undefined;
        if (existingClaim) {
          if (existingClaim.task_id !== taskId || existingClaim.participant_id !== input.participantId) {
            throw new LidError(
              'IDEMPOTENCY_CONFLICT',
              `Claim idempotencyKey "${input.idempotencyKey}" already used for another task or participant`,
              409,
            );
          }
          return {
            claim: {
              id: existingClaim.id,
              taskId: existingClaim.task_id,
              orgId: existingClaim.org_id,
              participantId: existingClaim.participant_id,
              status: existingClaim.status,
              claimedAt: existingClaim.claimed_at,
              expiresAt: existingClaim.expires_at,
            },
            task: this.getScopedTaskNoSweep(taskId),
            replayed: true,
          };
        }
      }

      const taskRow = this.db.sqlite
        .prepare(
          `SELECT t.id, t.org_id, t.status, t.expires_at,
                  o.status AS org_status, o.expires_at AS org_expires_at,
                  r.participant_kind, r.required_capabilities_json, r.claim_ttl_seconds,
                  r.acceptance_spec_json
           FROM tasks t
           INNER JOIN organizations o ON o.id = t.org_id
           INNER JOIN roles r ON r.id = t.role_id
           WHERE t.id = ?`,
        )
        .get(taskId) as
        | {
            id: string;
            org_id: string;
            status: TaskStatus;
            expires_at: string;
            org_status: OrgStatus;
            org_expires_at: string;
            participant_kind: ParticipantKind;
            required_capabilities_json: string;
            claim_ttl_seconds: number;
            acceptance_spec_json: string;
          }
        | undefined;

      if (!taskRow) {
        throw new LidError('NOT_FOUND', `Task "${taskId}" not found`, 404);
      }
      if (taskRow.org_status !== 'ACTIVE' || taskRow.org_expires_at <= nowIso) {
        throw new LidError('ORG_NOT_ACTIVE', `Organization "${taskRow.org_id}" is not active`, 409);
      }
      if (taskRow.status !== 'OPEN') {
        throw new LidError(
          'TASK_NOT_OPEN',
          `Task "${taskId}" is currently "${taskRow.status}" and cannot be claimed`,
          409,
          { status: taskRow.status },
        );
      }

      const participant = this.getParticipant(input.participantId);
      if (participant.kind !== taskRow.participant_kind) {
        throw new LidError(
          'FORBIDDEN',
          `Task requires participant kind "${taskRow.participant_kind}", but participant "${participant.id}" is "${participant.kind}"`,
          403,
        );
      }
      const requiredCaps = JSON.parse(taskRow.required_capabilities_json) as string[];
      const missingCaps = requiredCaps.filter((c) => !participant.capabilities.includes(c));
      if (missingCaps.length > 0) {
        throw new LidError(
          'FORBIDDEN',
          `Participant "${participant.id}" is missing required capabilities: ${missingCaps.join(', ')}`,
          403,
          { missingCapabilities: missingCaps },
        );
      }

      const acceptance = JSON.parse(taskRow.acceptance_spec_json) as AcceptanceSpec;
      if (acceptance.minTrustScore !== undefined) {
        const rep = this.getParticipantReputation(participant.id);
        if (rep.trustScore < acceptance.minTrustScore) {
          throw new LidError(
            'FORBIDDEN',
            `Participant "${participant.id}" Trust Score (${rep.trustScore}, tier ${rep.tier}) is below role minimum (${acceptance.minTrustScore})`,
            403,
            {
              trustScore: rep.trustScore,
              tier: rep.tier,
              minTrustScore: acceptance.minTrustScore,
            },
          );
        }
      }

      const rawClaimExpiryMs = now.getTime() + taskRow.claim_ttl_seconds * 1000;
      const orgExpiryMs = Date.parse(taskRow.org_expires_at);
      const claimExpiresAt = new Date(Math.min(rawClaimExpiryMs, orgExpiryMs)).toISOString();
      const claimId = `clm_${randomUUID().slice(0, 12)}`;

      this.db.sqlite
        .prepare(
          `INSERT INTO claims (id, task_id, org_id, participant_id, status, idempotency_key, claimed_at, expires_at, released_at)
           VALUES (?, ?, ?, ?, 'ACTIVE', ?, ?, ?, NULL)`,
        )
        .run(
          claimId,
          taskId,
          taskRow.org_id,
          participant.id,
          input.idempotencyKey ?? null,
          nowIso,
          claimExpiresAt,
        );

      this.db.sqlite
        .prepare(
          `UPDATE tasks SET status = 'CLAIMED', active_claim_id = ?, updated_at = ? WHERE id = ?`,
        )
        .run(claimId, nowIso, taskId);

      appendAuditEvent(this.db, {
        orgId: taskRow.org_id,
        taskId,
        actorType: participant.kind,
        actorId: participant.id,
        eventType: 'TASK_CLAIMED',
        details: { claimId, expiresAt: claimExpiresAt },
        nowIso,
      });

      return {
        claim: {
          id: claimId,
          taskId,
          orgId: taskRow.org_id,
          participantId: participant.id,
          status: 'ACTIVE',
          claimedAt: nowIso,
          expiresAt: claimExpiresAt,
        },
        task: this.getScopedTaskNoSweep(taskId),
        replayed: false,
      };
    });
  }

  public releaseClaim(claimId: string, participantId: string) {
    const nowIso = this.nowIso();
    return this.db.transaction(() => {
      const claim = this.db.sqlite
        .prepare(
          `SELECT id, task_id, org_id, participant_id, status FROM claims WHERE id = ?`,
        )
        .get(claimId) as
        | { id: string; task_id: string; org_id: string; participant_id: string; status: string }
        | undefined;

      if (!claim) {
        throw new LidError('NOT_FOUND', `Claim "${claimId}" not found`, 404);
      }
      if (claim.participant_id !== participantId) {
        throw new LidError('FORBIDDEN', 'Only the claiming participant can release this claim', 403);
      }
      if (claim.status !== 'ACTIVE') {
        throw new LidError('CONFLICT', `Claim "${claimId}" is already "${claim.status}"`, 409);
      }

      this.db.sqlite
        .prepare(`UPDATE claims SET status = 'RELEASED', released_at = ? WHERE id = ?`)
        .run(nowIso, claimId);

      this.db.sqlite
        .prepare(
          `UPDATE tasks SET status = 'OPEN', active_claim_id = NULL, updated_at = ?
           WHERE id = ? AND active_claim_id = ? AND status = 'CLAIMED'`,
        )
        .run(nowIso, claim.task_id, claimId);

      appendAuditEvent(this.db, {
        orgId: claim.org_id,
        taskId: claim.task_id,
        actorType: 'PARTICIPANT',
        actorId: participantId,
        eventType: 'CLAIM_RELEASED',
        details: { claimId },
        nowIso,
      });

      return { claimId, status: 'RELEASED', taskId: claim.task_id };
    });
  }

  // ===========================================================================
  // Quarantined Submissions & Deterministic Verification Gates
  // ===========================================================================

  public submitTask(taskId: string, rawInput: unknown) {
    const parsed = SubmitTaskRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new LidError('VALIDATION_ERROR', parsed.error.message, 400, {
        issues: parsed.error.issues,
      });
    }
    const input = parsed.data;
    const now = this.now();
    const nowIso = now.toISOString();

    return this.db.transaction(() => {
      this.sweepExpiredTx(nowIso);

      if (input.idempotencyKey) {
        const existingSub = this.db.sqlite
          .prepare(
            `SELECT id, task_id, org_id, claim_id, participant_id, status,
                    untrusted_payload_json, proof_metadata_json, content_hash,
                    quarantine_flags_json, gate_result_json, submitted_at, decided_at
             FROM submissions WHERE idempotency_key = ?`,
          )
          .get(input.idempotencyKey) as
          | {
              id: string;
              task_id: string;
              org_id: string;
              claim_id: string;
              participant_id: string;
              status: string;
              untrusted_payload_json: string;
              proof_metadata_json: string;
              content_hash: string;
              quarantine_flags_json: string;
              gate_result_json: string;
              submitted_at: string;
              decided_at: string | null;
            }
          | undefined;

        if (existingSub) {
          if (
            existingSub.task_id !== taskId ||
            existingSub.participant_id !== input.participantId
          ) {
            throw new LidError(
              'IDEMPOTENCY_CONFLICT',
              `Submission idempotencyKey "${input.idempotencyKey}" already used`,
              409,
            );
          }
          return {
            submission: this.mapSubmissionRow(existingSub),
            ledgerEntries: [] as LedgerEntryRecord[],
            unlockedTaskIds: [] as string[],
            replayed: true,
          };
        }
      }

      const taskRow = this.db.sqlite
        .prepare(
          `SELECT t.id, t.org_id, t.role_id, t.role_slug, t.status, t.payout_minor, t.currency,
                  t.otp_salt, t.otp_hash, t.active_claim_id,
                  o.status AS org_status, o.expires_at AS org_expires_at,
                  r.acceptance_spec_json
           FROM tasks t
           INNER JOIN organizations o ON o.id = t.org_id
           INNER JOIN roles r ON r.id = t.role_id
           WHERE t.id = ?`,
        )
        .get(taskId) as
        | {
            id: string;
            org_id: string;
            role_id: string;
            role_slug: string;
            status: TaskStatus;
            payout_minor: number;
            currency: string;
            otp_salt: string | null;
            otp_hash: string | null;
            active_claim_id: string | null;
            org_status: OrgStatus;
            org_expires_at: string;
            acceptance_spec_json: string;
          }
        | undefined;

      if (!taskRow) {
        throw new LidError('NOT_FOUND', `Task "${taskId}" not found`, 404);
      }
      if (taskRow.org_status !== 'ACTIVE' || taskRow.org_expires_at <= nowIso) {
        throw new LidError('ORG_NOT_ACTIVE', `Organization "${taskRow.org_id}" is not active`, 409);
      }
      if (taskRow.status !== 'CLAIMED' || !taskRow.active_claim_id) {
        throw new LidError(
          'TASK_NOT_CLAIMED',
          `Task "${taskId}" must be CLAIMED before submission (current status: ${taskRow.status})`,
          409,
        );
      }

      const claim = this.db.sqlite
        .prepare(
          `SELECT id, participant_id, status, expires_at FROM claims WHERE id = ?`,
        )
        .get(taskRow.active_claim_id) as
        | { id: string; participant_id: string; status: string; expires_at: string }
        | undefined;

      if (!claim || claim.status !== 'ACTIVE') {
        throw new LidError('CLAIM_EXPIRED', 'Active claim no longer exists or has expired', 409);
      }
      if (input.claimId && input.claimId !== claim.id) {
        throw new LidError('FORBIDDEN', 'Provided claimId does not match the active claim', 403);
      }
      if (claim.participant_id !== input.participantId) {
        throw new LidError(
          'FORBIDDEN',
          `Participant "${input.participantId}" does not hold the active claim on task "${taskId}"`,
          403,
        );
      }
      if (claim.expires_at <= nowIso) {
        throw new LidError('CLAIM_EXPIRED', 'Claim TTL has expired; task has been reopened', 409);
      }

      const acceptance = JSON.parse(taskRow.acceptance_spec_json) as AcceptanceSpec;

      // Safety Invariant #2: Quarantine & inspect untrusted payload
      const quarantine = inspectUntrustedSubmission(input.payload, input.proofMetadata);
      const submissionId = `sub_${randomUUID().slice(0, 12)}`;

      if (quarantine.isSuspicious) {
        appendAuditEvent(this.db, {
          orgId: taskRow.org_id,
          taskId,
          actorType: 'PARTICIPANT',
          actorId: input.participantId,
          eventType: 'SUBMISSION_INJECTION_DETECTED',
          severity: 'SECURITY_ALERT',
          details: {
            submissionId,
            contentHash: quarantine.contentHash,
            flags: quarantine.flags,
            smuggledControlKeys: quarantine.smuggledControlKeys,
          },
          nowIso,
        });
      }

      // Evaluate deterministic verification gates (ZERO LLM decisions)
      const gateResult = evaluateDeterministicGates({
        acceptance,
        payload: input.payload,
        proofMetadata: input.proofMetadata,
        quarantine,
        otpSalt: taskRow.otp_salt,
        otpHash: taskRow.otp_hash,
        now,
      });

      const submissionStatus =
        gateResult.decision === 'REJECTED'
          ? 'REJECTED'
          : gateResult.decision === 'AWAITING_PRINCIPAL_APPROVAL'
            ? 'AWAITING_PRINCIPAL_APPROVAL'
            : 'VERIFIED';

      const decidedAt = gateResult.decision === 'AWAITING_PRINCIPAL_APPROVAL' ? null : nowIso;

      this.db.sqlite
        .prepare(
          `INSERT INTO submissions (
            id, task_id, org_id, claim_id, participant_id, status,
            untrusted_payload_json, proof_metadata_json, content_hash,
            quarantine_flags_json, gate_result_json, idempotency_key,
            submitted_at, decided_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          submissionId,
          taskId,
          taskRow.org_id,
          claim.id,
          input.participantId,
          submissionStatus,
          JSON.stringify(input.payload),
          JSON.stringify(input.proofMetadata),
          quarantine.contentHash,
          JSON.stringify(quarantine.flags),
          JSON.stringify(gateResult),
          input.idempotencyKey ?? null,
          nowIso,
          decidedAt,
        );

      const ledgerEntries: LedgerEntryRecord[] = [];
      let unlockedTaskIds: string[] = [];

      if (gateResult.decision === 'REJECTED') {
        appendAuditEvent(this.db, {
          orgId: taskRow.org_id,
          taskId,
          actorType: 'DETERMINISTIC_GATE',
          actorId: 'gate_engine',
          eventType: 'SUBMISSION_REJECTED',
          severity: quarantine.isSuspicious ? 'SECURITY_ALERT' : 'WARN',
          details: {
            submissionId,
            participantId: input.participantId,
            failedGates: gateResult.checks.filter((c) => !c.passed),
          },
          nowIso,
        });
      } else if (gateResult.decision === 'AWAITING_PRINCIPAL_APPROVAL') {
        this.db.sqlite
          .prepare(
            `UPDATE tasks SET status = 'AWAITING_PRINCIPAL_APPROVAL', updated_at = ? WHERE id = ?`,
          )
          .run(nowIso, taskId);

        appendAuditEvent(this.db, {
          orgId: taskRow.org_id,
          taskId,
          actorType: 'DETERMINISTIC_GATE',
          actorId: 'gate_engine',
          eventType: 'SUBMISSION_AWAITING_PRINCIPAL_APPROVAL',
          details: { submissionId, participantId: input.participantId },
          nowIso,
        });
      } else {
        // VERIFIED_AUTO_RELEASE (all deterministic gates passed, requirePrincipalApproval === false)
        const settled = this.settleCompletedTaskTx({
          orgId: taskRow.org_id,
          taskId,
          roleSlug: taskRow.role_slug,
          claimId: claim.id,
          submissionId,
          participantId: input.participantId,
          payoutMinor: Number(taskRow.payout_minor),
          currency: taskRow.currency,
          acceptance,
          rawPayload: input.payload,
          contentHash: quarantine.contentHash,
          actorType: 'DETERMINISTIC_GATE',
          actorId: 'gate_engine',
          reason: `Deterministic verification gates passed for role "${taskRow.role_slug}"`,
          now,
        });
        ledgerEntries.push(...settled.ledgerEntries);
        unlockedTaskIds = settled.unlockedTaskIds;
      }

      const submissionRow = this.db.sqlite
        .prepare(
          `SELECT id, task_id, org_id, claim_id, participant_id, status,
                  untrusted_payload_json, proof_metadata_json, content_hash,
                  quarantine_flags_json, gate_result_json, submitted_at, decided_at
           FROM submissions WHERE id = ?`,
        )
        .get(submissionId) as {
        id: string;
        task_id: string;
        org_id: string;
        claim_id: string;
        participant_id: string;
        status: string;
        untrusted_payload_json: string;
        proof_metadata_json: string;
        content_hash: string;
        quarantine_flags_json: string;
        gate_result_json: string;
        submitted_at: string;
        decided_at: string | null;
      };

      return {
        submission: this.mapSubmissionRow(submissionRow),
        ledgerEntries,
        unlockedTaskIds,
        replayed: false,
      };
    });
  }

  // ===========================================================================
  // Principal 1-Tap Approval, Rejection, Dispute & Org Close
  // ===========================================================================

  public async approveTask(
    taskId: string,
    principalAuthToken: string | undefined,
    rawInput: unknown = {},
  ) {
    const parsed = ApproveTaskRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new LidError('VALIDATION_ERROR', parsed.error.message, 400);
    }
    const input = parsed.data;
    const now = this.now();
    const nowIso = now.toISOString();

    const precheck = this.db.sqlite
      .prepare(
        `SELECT t.id, t.org_id, t.role_slug, t.status, t.payout_minor, t.currency,
                o.principal_id, o.status AS org_status,
                r.acceptance_spec_json
         FROM tasks t
         INNER JOIN organizations o ON o.id = t.org_id
         INNER JOIN roles r ON r.id = t.role_id
         WHERE t.id = ?`,
      )
      .get(taskId) as
      | {
          id: string;
          org_id: string;
          role_slug: string;
          status: TaskStatus;
          payout_minor: number;
          currency: string;
          principal_id: string;
          org_status: OrgStatus;
          acceptance_spec_json: string;
        }
      | undefined;

    if (!precheck) {
      throw new LidError('NOT_FOUND', `Task "${taskId}" not found`, 404);
    }

    // Mandatory Safety Invariant #1: ONLY authenticated Principal can execute 1-Tap Approve
    this.assertPrincipalAuth(precheck.principal_id, principalAuthToken, precheck.org_id, taskId);

    // For real-money Base Mainnet USDC tasks, independently verify the on-chain ERC-20 transfer BEFORE settling
    let onChainProof: VerifiedBaseUsdcTransfer | null = null;
    if (precheck.currency === 'USDC') {
      if (!input.onChainTxHash) {
        throw new LidError(
          'VALIDATION_ERROR',
          'Base Mainnet USDC payout requires onChainTxHash from your signed wallet transfer',
          400,
        );
      }
      if (precheck.status !== 'AWAITING_PRINCIPAL_APPROVAL') {
        throw new LidError(
          'CONFLICT',
          `Task "${taskId}" is "${precheck.status}", not AWAITING_PRINCIPAL_APPROVAL`,
          409,
        );
      }

      const pendingSub = input.submissionId
        ? (this.db.sqlite
            .prepare(`SELECT id, participant_id, status FROM submissions WHERE id = ? AND task_id = ?`)
            .get(input.submissionId, taskId) as
            | { id: string; participant_id: string; status: string }
            | undefined)
        : (this.db.sqlite
            .prepare(
              `SELECT id, participant_id, status FROM submissions
               WHERE task_id = ? AND status = 'AWAITING_PRINCIPAL_APPROVAL'
               ORDER BY submitted_at DESC LIMIT 1`,
            )
            .get(taskId) as
            | { id: string; participant_id: string; status: string }
            | undefined);

      if (!pendingSub || pendingSub.status !== 'AWAITING_PRINCIPAL_APPROVAL') {
        throw new LidError(
          'NOT_FOUND',
          `No submission awaiting Principal approval found for task "${taskId}"`,
          404,
        );
      }

      const worker = this.getParticipant(pendingSub.participant_id);
      if (!worker.walletAddress) {
        throw new LidError(
          'VALIDATION_ERROR',
          `Participant "${worker.name}" must have a registered Base EVM wallet address (0x...) to receive USDC`,
          400,
        );
      }

      const acceptancePre = JSON.parse(precheck.acceptance_spec_json) as AcceptanceSpec;
      const { immediateMinor } = acceptancePre.holdback
        ? computeHoldbackSplit(Number(precheck.payout_minor), acceptancePre.holdback.bps)
        : { immediateMinor: Number(precheck.payout_minor) };

      onChainProof = await this.verifyUsdcTransfer({
        txHash: input.onChainTxHash,
        expectedRecipient: worker.walletAddress,
        expectedMinAtomicUsdc: centsToUsdcAtomic(immediateMinor),
        chainId: input.chainId,
      });
    }

    return this.db.transaction(() => {
      if (onChainProof) {
        // Anti-replay: forbid reusing the same Base Mainnet txHash across tasks
        const priorUsage = this.db.sqlite
          .prepare(
            `SELECT id FROM audit_events
             WHERE event_type = 'ONCHAIN_USDC_SETTLEMENT_VERIFIED'
               AND LOWER(details_json) LIKE ?
             LIMIT 1`,
          )
          .get(`%${onChainProof.txHash.toLowerCase()}%`) as { id: string } | undefined;
        if (priorUsage) {
          throw new LidError(
            'IDEMPOTENCY_CONFLICT',
            `Base Mainnet transaction "${onChainProof.txHash}" has already been used to settle a task`,
            409,
          );
        }
      }

      const taskRow = this.db.sqlite
        .prepare(
          `SELECT t.id, t.org_id, t.role_slug, t.status, t.payout_minor, t.currency, t.active_claim_id,
                  o.principal_id, o.status AS org_status,
                  r.acceptance_spec_json
           FROM tasks t
           INNER JOIN organizations o ON o.id = t.org_id
           INNER JOIN roles r ON r.id = t.role_id
           WHERE t.id = ?`,
        )
        .get(taskId) as
        | {
            id: string;
            org_id: string;
            role_slug: string;
            status: TaskStatus;
            payout_minor: number;
            currency: string;
            active_claim_id: string | null;
            principal_id: string;
            org_status: OrgStatus;
            acceptance_spec_json: string;
          }
        | undefined;

      if (!taskRow) {
        throw new LidError('NOT_FOUND', `Task "${taskId}" not found`, 404);
      }

      if (taskRow.org_status !== 'ACTIVE') {
        throw new LidError('ORG_NOT_ACTIVE', `Organization "${taskRow.org_id}" is not active`, 409);
      }
      if (taskRow.status !== 'AWAITING_PRINCIPAL_APPROVAL') {
        throw new LidError(
          'CONFLICT',
          `Task "${taskId}" is "${taskRow.status}", not AWAITING_PRINCIPAL_APPROVAL`,
          409,
        );
      }

      const subRow = input.submissionId
        ? (this.db.sqlite
            .prepare(
              `SELECT id, claim_id, participant_id, status, untrusted_payload_json, content_hash
               FROM submissions WHERE id = ? AND task_id = ?`,
            )
            .get(input.submissionId, taskId) as
            | {
                id: string;
                claim_id: string;
                participant_id: string;
                status: string;
                untrusted_payload_json: string;
                content_hash: string;
              }
            | undefined)
        : (this.db.sqlite
            .prepare(
              `SELECT id, claim_id, participant_id, status, untrusted_payload_json, content_hash
               FROM submissions
               WHERE task_id = ? AND status = 'AWAITING_PRINCIPAL_APPROVAL'
               ORDER BY submitted_at DESC LIMIT 1`,
            )
            .get(taskId) as
            | {
                id: string;
                claim_id: string;
                participant_id: string;
                status: string;
                untrusted_payload_json: string;
                content_hash: string;
              }
            | undefined);

      if (!subRow || subRow.status !== 'AWAITING_PRINCIPAL_APPROVAL') {
        throw new LidError(
          'NOT_FOUND',
          `No submission awaiting Principal approval found for task "${taskId}"`,
          404,
        );
      }

      this.db.sqlite
        .prepare(`UPDATE submissions SET status = 'APPROVED', decided_at = ? WHERE id = ?`)
        .run(nowIso, subRow.id);

      const acceptance = JSON.parse(taskRow.acceptance_spec_json) as AcceptanceSpec;
      const rawPayload = JSON.parse(subRow.untrusted_payload_json) as Record<string, unknown>;

      const baseReason = input.note
        ? `Principal 1-Tap approval (${input.note})`
        : `Principal 1-Tap approval for role "${taskRow.role_slug}"`;
      const chainLabel = onChainProof?.chainId === 42161 ? 'Arbitrum One' : 'Base Mainnet';
      const reason = onChainProof
        ? `${baseReason} | ${chainLabel} USDC tx: ${onChainProof.explorerUrl}`
        : baseReason;

      const settled = this.settleCompletedTaskTx({
        orgId: taskRow.org_id,
        taskId,
        roleSlug: taskRow.role_slug,
        claimId: subRow.claim_id,
        submissionId: subRow.id,
        participantId: subRow.participant_id,
        payoutMinor: Number(taskRow.payout_minor),
        currency: taskRow.currency,
        acceptance,
        rawPayload,
        contentHash: subRow.content_hash,
        actorType: 'PRINCIPAL',
        actorId: taskRow.principal_id,
        reason,
        idempotencyKeyPrefix: input.idempotencyKey,
        now,
      });

      if (onChainProof) {
        appendAuditEvent(this.db, {
          orgId: taskRow.org_id,
          taskId,
          actorType: 'PRINCIPAL',
          actorId: taskRow.principal_id,
          eventType: 'ONCHAIN_USDC_SETTLEMENT_VERIFIED',
          details: {
            txHash: onChainProof.txHash,
            chainId: onChainProof.chainId,
            blockNumber: onChainProof.blockNumber,
            usdcAddress: onChainProof.usdcAddress,
            from: onChainProof.from,
            to: onChainProof.to,
            amountAtomic: onChainProof.amountAtomic.toString(),
            explorerUrl: onChainProof.explorerUrl,
          },
          nowIso,
        });
      }

      appendAuditEvent(this.db, {
        orgId: taskRow.org_id,
        taskId,
        actorType: 'PRINCIPAL',
        actorId: taskRow.principal_id,
        eventType: 'TASK_APPROVED_BY_PRINCIPAL',
        details: {
          submissionId: subRow.id,
          participantId: subRow.participant_id,
          ledgerEntryIds: settled.ledgerEntries.map((e) => e.id),
          unlockedTaskIds: settled.unlockedTaskIds,
          onChainTxHash: onChainProof?.txHash ?? null,
          explorerUrl: onChainProof?.explorerUrl ?? null,
          note: input.note ?? null,
        },
        nowIso,
      });

      return {
        taskId,
        submissionId: subRow.id,
        status: 'COMPLETED',
        ledgerEntries: settled.ledgerEntries,
        unlockedTaskIds: settled.unlockedTaskIds,
        onChainSettlement: onChainProof
          ? {
              ...onChainProof,
              amountAtomic: onChainProof.amountAtomic.toString(),
            }
          : null,
        balances: getOrgEscrowBalances(this.db, taskRow.org_id),
      };
    });
  }

  public rejectTask(
    taskId: string,
    principalAuthToken: string | undefined,
    rawInput: unknown,
  ) {
    const parsed = RejectTaskRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new LidError('VALIDATION_ERROR', parsed.error.message, 400);
    }
    const input = parsed.data;
    const nowIso = this.nowIso();

    const precheck = this.db.sqlite
      .prepare(
        `SELECT t.id, t.org_id, o.principal_id
         FROM tasks t INNER JOIN organizations o ON o.id = t.org_id WHERE t.id = ?`,
      )
      .get(taskId) as { id: string; org_id: string; principal_id: string } | undefined;

    if (!precheck) {
      throw new LidError('NOT_FOUND', `Task "${taskId}" not found`, 404);
    }
    this.assertPrincipalAuth(precheck.principal_id, principalAuthToken, precheck.org_id, taskId);

    return this.db.transaction(() => {
      const taskRow = this.db.sqlite
        .prepare(
          `SELECT t.id, t.org_id, t.status, t.active_claim_id, o.principal_id
           FROM tasks t
           INNER JOIN organizations o ON o.id = t.org_id
           WHERE t.id = ?`,
        )
        .get(taskId) as
        | {
            id: string;
            org_id: string;
            status: TaskStatus;
            active_claim_id: string | null;
            principal_id: string;
          }
        | undefined;

      if (!taskRow) {
        throw new LidError('NOT_FOUND', `Task "${taskId}" not found`, 404);
      }

      const subRow = input.submissionId
        ? (this.db.sqlite
            .prepare(`SELECT id, claim_id FROM submissions WHERE id = ? AND task_id = ?`)
            .get(input.submissionId, taskId) as { id: string; claim_id: string } | undefined)
        : (this.db.sqlite
            .prepare(
              `SELECT id, claim_id FROM submissions
               WHERE task_id = ? AND status = 'AWAITING_PRINCIPAL_APPROVAL'
               ORDER BY submitted_at DESC LIMIT 1`,
            )
            .get(taskId) as { id: string; claim_id: string } | undefined);

      if (!subRow) {
        throw new LidError('NOT_FOUND', `No pending submission found for task "${taskId}"`, 404);
      }

      this.db.sqlite
        .prepare(`UPDATE submissions SET status = 'REJECTED', decided_at = ? WHERE id = ?`)
        .run(nowIso, subRow.id);

      let nextTaskStatus: TaskStatus = 'CLAIMED';
      if (input.reopenTask) {
        nextTaskStatus = 'OPEN';
        if (taskRow.active_claim_id) {
          this.db.sqlite
            .prepare(`UPDATE claims SET status = 'RELEASED', released_at = ? WHERE id = ?`)
            .run(nowIso, taskRow.active_claim_id);
        }
        this.db.sqlite
          .prepare(
            `UPDATE tasks SET status = 'OPEN', active_claim_id = NULL, updated_at = ? WHERE id = ?`,
          )
          .run(nowIso, taskId);
      } else {
        this.db.sqlite
          .prepare(`UPDATE tasks SET status = 'CLAIMED', updated_at = ? WHERE id = ?`)
          .run(nowIso, taskId);
      }

      appendAuditEvent(this.db, {
        orgId: taskRow.org_id,
        taskId,
        actorType: 'PRINCIPAL',
        actorId: taskRow.principal_id,
        eventType: 'TASK_REJECTED_BY_PRINCIPAL',
        severity: 'WARN',
        details: { submissionId: subRow.id, reason: input.reason, nextTaskStatus },
        nowIso,
      });

      return { taskId, submissionId: subRow.id, status: nextTaskStatus };
    });
  }

  public disputeTask(
    taskId: string,
    principalAuthToken: string | undefined,
    rawInput: unknown,
  ) {
    const parsed = DisputeTaskRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new LidError('VALIDATION_ERROR', parsed.error.message, 400);
    }
    const input = parsed.data;
    const nowIso = this.nowIso();

    const precheck = this.db.sqlite
      .prepare(
        `SELECT t.id, t.org_id, o.principal_id
         FROM tasks t INNER JOIN organizations o ON o.id = t.org_id WHERE t.id = ?`,
      )
      .get(taskId) as { id: string; org_id: string; principal_id: string } | undefined;

    if (!precheck) {
      throw new LidError('NOT_FOUND', `Task "${taskId}" not found`, 404);
    }
    this.assertPrincipalAuth(precheck.principal_id, principalAuthToken, precheck.org_id, taskId);

    return this.db.transaction(() => {
      const taskRow = this.db.sqlite
        .prepare(
          `SELECT t.id, t.org_id, t.currency, t.payout_minor, o.principal_id
           FROM tasks t
           INNER JOIN organizations o ON o.id = t.org_id
           WHERE t.id = ?`,
        )
        .get(taskId) as
        | {
            id: string;
            org_id: string;
            currency: string;
            payout_minor: number;
            principal_id: string;
          }
        | undefined;

      if (!taskRow) {
        throw new LidError('NOT_FOUND', `Task "${taskId}" not found`, 404);
      }

      // Prefer placing DISPUTE_HOLD on an active HOLDBACK entry for this task
      const activeHoldback = this.db.sqlite
        .prepare(
          `SELECT h.id, h.participant_id, h.submission_id,
                  (h.amount_minor - COALESCE((
                    SELECT SUM(c.amount_minor) FROM escrow_ledger c WHERE c.parent_entry_id = h.id
                  ), 0)) AS remaining_minor
           FROM escrow_ledger h
           WHERE h.task_id = ? AND h.entry_type = 'HOLDBACK'
           ORDER BY h.created_at DESC LIMIT 1`,
        )
        .get(taskId) as
        | {
            id: string;
            participant_id: string | null;
            submission_id: string | null;
            remaining_minor: number;
          }
        | undefined;

      let parentEntryId: string | null = null;
      let amountMinor = input.amountMinor;

      if (activeHoldback && Number(activeHoldback.remaining_minor) > 0) {
        parentEntryId = activeHoldback.id;
        amountMinor = amountMinor ?? Number(activeHoldback.remaining_minor);
      } else {
        const balances = getOrgEscrowBalances(this.db, taskRow.org_id);
        amountMinor = amountMinor ?? Math.min(Number(taskRow.payout_minor), balances.availableEscrowMinor);
      }

      if (!amountMinor || amountMinor <= 0) {
        throw new LidError(
          'INSUFFICIENT_ESCROW',
          'No remaining holdback or available escrow to place under DISPUTE_HOLD',
          409,
        );
      }

      const { entry } = recordLedgerEntryTx(this.db, {
        orgId: taskRow.org_id,
        taskId,
        submissionId: activeHoldback?.submission_id ?? null,
        participantId: activeHoldback?.participant_id ?? null,
        entryType: 'DISPUTE_HOLD',
        amountMinor,
        currency: taskRow.currency,
        idempotencyKey: input.idempotencyKey ?? `dispute:${taskId}:${parentEntryId ?? nowIso}`,
        actorType: 'PRINCIPAL',
        actorId: taskRow.principal_id,
        reason: `Principal dispute hold: ${input.reason}`,
        parentEntryId,
        nowIso,
      });

      appendAuditEvent(this.db, {
        orgId: taskRow.org_id,
        taskId,
        actorType: 'PRINCIPAL',
        actorId: taskRow.principal_id,
        eventType: 'DISPUTE_HOLD_PLACED',
        severity: 'WARN',
        details: {
          ledgerEntryId: entry.id,
          parentEntryId,
          amountMinor,
          reason: input.reason,
        },
        nowIso,
      });

      return {
        disputeEntry: entry,
        balances: getOrgEscrowBalances(this.db, taskRow.org_id),
      };
    });
  }

  public resolveDispute(
    taskId: string,
    principalAuthToken: string | undefined,
    rawInput: unknown,
  ) {
    const parsed = ResolveDisputeRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new LidError('VALIDATION_ERROR', parsed.error.message, 400, {
        issues: parsed.error.issues,
      });
    }
    const input = parsed.data;
    const nowIso = this.nowIso();

    const precheck = this.db.sqlite
      .prepare(
        `SELECT t.id, t.org_id, o.principal_id
         FROM tasks t INNER JOIN organizations o ON o.id = t.org_id WHERE t.id = ?`,
      )
      .get(taskId) as { id: string; org_id: string; principal_id: string } | undefined;

    if (!precheck) {
      throw new LidError('NOT_FOUND', `Task "${taskId}" not found`, 404);
    }
    this.assertPrincipalAuth(precheck.principal_id, principalAuthToken, precheck.org_id, taskId);

    return this.db.transaction(() => {
      const activeDispute = this.db.sqlite
        .prepare(
          `SELECT d.id, d.org_id, d.task_id, d.submission_id, d.participant_id, d.currency,
                  (d.amount_minor - COALESCE((
                    SELECT SUM(c.amount_minor) FROM escrow_ledger c WHERE c.parent_entry_id = d.id
                  ), 0)) AS remaining_minor
           FROM escrow_ledger d
           WHERE d.task_id = ? AND d.entry_type = 'DISPUTE_HOLD'
           ORDER BY d.created_at DESC LIMIT 1`,
        )
        .get(taskId) as
        | {
            id: string;
            org_id: string;
            task_id: string;
            submission_id: string | null;
            participant_id: string | null;
            currency: string;
            remaining_minor: number;
          }
        | undefined;

      if (!activeDispute || Number(activeDispute.remaining_minor) <= 0) {
        throw new LidError(
          'NOT_FOUND',
          `No active DISPUTE_HOLD with remaining balance found for task "${taskId}"`,
          404,
        );
      }

      const remainingMinor = Number(activeDispute.remaining_minor);
      const entryType = input.resolution === 'REFUND_PRINCIPAL' ? 'REFUND' : 'RELEASE';

      const { entry } = recordLedgerEntryTx(this.db, {
        orgId: activeDispute.org_id,
        taskId,
        submissionId: activeDispute.submission_id,
        participantId: activeDispute.participant_id,
        entryType,
        amountMinor: remainingMinor,
        currency: activeDispute.currency,
        idempotencyKey:
          input.idempotencyKey ?? `dispute-resolve:${activeDispute.id}:${input.resolution}`,
        actorType: 'PRINCIPAL',
        actorId: precheck.principal_id,
        reason: `Dispute resolved (${input.resolution}): ${input.reason}`,
        parentEntryId: activeDispute.id,
        nowIso,
      });

      appendAuditEvent(this.db, {
        orgId: activeDispute.org_id,
        taskId,
        actorType: 'PRINCIPAL',
        actorId: precheck.principal_id,
        eventType: 'DISPUTE_RESOLVED',
        details: {
          disputeEntryId: activeDispute.id,
          resolutionEntryId: entry.id,
          resolution: input.resolution,
          amountMinor: remainingMinor,
          reason: input.reason,
        },
        nowIso,
      });

      this.maybeAutoCloseOrgTx(activeDispute.org_id, nowIso);

      return {
        resolutionEntry: entry,
        balances: getOrgEscrowBalances(this.db, activeDispute.org_id),
      };
    });
  }

  public rateTaskParticipant(
    taskId: string,
    principalAuthToken: string | undefined,
    rawInput: unknown,
  ) {
    const parsed = RateTaskParticipantRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new LidError('VALIDATION_ERROR', parsed.error.message, 400, {
        issues: parsed.error.issues,
      });
    }
    const input = parsed.data;
    const nowIso = this.nowIso();

    const precheck = this.db.sqlite
      .prepare(
        `SELECT t.id, t.org_id, t.role_slug, t.status, t.approved_submission_id, o.principal_id
         FROM tasks t
         INNER JOIN organizations o ON o.id = t.org_id
         WHERE t.id = ?`,
      )
      .get(taskId) as
      | {
          id: string;
          org_id: string;
          role_slug: string;
          status: TaskStatus;
          approved_submission_id: string | null;
          principal_id: string;
        }
      | undefined;

    if (!precheck) {
      throw new LidError('NOT_FOUND', `Task "${taskId}" not found`, 404);
    }

    // Only the authenticated Principal who funded the task can rate the participant (prevents fake/self ratings)
    this.assertPrincipalAuth(precheck.principal_id, principalAuthToken, precheck.org_id, taskId);

    return this.db.transaction(() => {
      if (precheck.status !== 'COMPLETED' || !precheck.approved_submission_id) {
        throw new LidError(
          'CONFLICT',
          `Task "${taskId}" must be COMPLETED before rating (current status: ${precheck.status})`,
          409,
        );
      }

      const existingRating = this.db.sqlite
        .prepare(
          `SELECT id FROM audit_events WHERE task_id = ? AND event_type = 'PRINCIPAL_RATING_SUBMITTED' LIMIT 1`,
        )
        .get(taskId) as { id: string } | undefined;

      if (existingRating) {
        throw new LidError(
          'CONFLICT',
          `Task "${taskId}" has already been rated by the Principal`,
          409,
        );
      }

      const subRow = this.db.sqlite
        .prepare(`SELECT participant_id FROM submissions WHERE id = ?`)
        .get(precheck.approved_submission_id) as { participant_id: string } | undefined;

      if (!subRow) {
        throw new LidError('NOT_FOUND', 'Approved submission participant not found', 404);
      }

      const event = appendAuditEvent(this.db, {
        orgId: precheck.org_id,
        taskId,
        actorType: 'PRINCIPAL',
        actorId: precheck.principal_id,
        eventType: 'PRINCIPAL_RATING_SUBMITTED',
        details: {
          participantId: subRow.participant_id,
          roleSlug: precheck.role_slug,
          rating: input.rating,
          comment: input.comment.trim(),
        },
        nowIso,
      });

      const reputation = this.getParticipantReputation(subRow.participant_id);

      return {
        rating: {
          id: event.id,
          taskId,
          orgId: precheck.org_id,
          roleSlug: precheck.role_slug,
          principalId: precheck.principal_id,
          participantId: subRow.participant_id,
          rating: input.rating,
          comment: input.comment.trim(),
          createdAt: event.createdAt,
        },
        reputation,
      };
    });
  }

  public closeOrg(
    orgId: string,
    opts: { principalAuthToken?: string; reason?: string; idempotencyKey?: string } = {},
  ) {
    const parsed = CloseOrgRequestSchema.safeParse({
      reason: opts.reason ?? 'Closed by principal',
      idempotencyKey: opts.idempotencyKey,
    });
    if (!parsed.success) {
      throw new LidError('VALIDATION_ERROR', parsed.error.message, 400);
    }
    const nowIso = this.nowIso();

    const orgPrecheck = this.db.sqlite
      .prepare(`SELECT id, principal_id, expires_at FROM organizations WHERE id = ?`)
      .get(orgId) as { id: string; principal_id: string; expires_at: string } | undefined;

    if (!orgPrecheck) {
      throw new LidError('NOT_FOUND', `Organization "${orgId}" not found`, 404);
    }
    if (orgPrecheck.expires_at > nowIso) {
      this.assertPrincipalAuth(orgPrecheck.principal_id, opts.principalAuthToken, orgId, null);
    }

    return this.db.transaction(() => {
      const org = this.db.sqlite
        .prepare(
          `SELECT id, principal_id, currency, status, expires_at FROM organizations WHERE id = ?`,
        )
        .get(orgId) as
        | {
            id: string;
            principal_id: string;
            currency: string;
            status: OrgStatus;
            expires_at: string;
          }
        | undefined;

      if (!org) {
        throw new LidError('NOT_FOUND', `Organization "${orgId}" not found`, 404);
      }

      const isExpired = org.expires_at <= nowIso;

      if (org.status !== 'ACTIVE') {
        return {
          orgId,
          status: org.status,
          refundEntry: null as LedgerEntryRecord | null,
          balances: getOrgEscrowBalances(this.db, orgId),
        };
      }

      const result = this.closeOrgTx({
        orgId,
        principalId: org.principal_id,
        currency: org.currency,
        targetStatus: isExpired ? 'EXPIRED' : 'CLOSED',
        actorType: isExpired ? 'SYSTEM_SWEEPER' : 'PRINCIPAL',
        actorId: isExpired ? 'ttl_sweeper' : org.principal_id,
        reason: parsed.data.reason,
        idempotencyKey: parsed.data.idempotencyKey,
        nowIso,
      });

      return result;
    });
  }

  // ===========================================================================
  // Maintenance Sweeper (Hard TTLs on Claims, Holdbacks & Orgs — Invariant #5)
  // ===========================================================================

  public runMaintenanceSweep(): SweepReport {
    const nowIso = this.nowIso();
    return this.db.transaction(() => this.sweepExpiredTx(nowIso));
  }

  // ===========================================================================
  // Private Transactional Helpers
  // ===========================================================================

  private isValidPrincipalAuth(principalId: string, token: string | undefined): boolean {
    if (!token) return false;
    const row = this.db.sqlite
      .prepare(`SELECT auth_token_hash FROM principals WHERE id = ?`)
      .get(principalId) as { auth_token_hash: string } | undefined;
    if (!row) return false;
    return verifyPrincipalTokenHash(token, row.auth_token_hash);
  }

  private assertPrincipalAuth(
    principalId: string,
    token: string | undefined,
    orgId: string | null,
    taskId: string | null,
  ): void {
    if (!this.isValidPrincipalAuth(principalId, token)) {
      appendAuditEvent(this.db, {
        orgId,
        taskId,
        actorType: 'UNAUTHORIZED_CALLER',
        actorId: 'unknown',
        eventType: 'UNAUTHORIZED_PRINCIPAL_ACTION_BLOCKED',
        severity: 'SECURITY_ALERT',
        details: { targetPrincipalId: principalId },
        nowIso: this.nowIso(),
      });
      throw new LidError(
        'FORBIDDEN',
        'Valid Principal authorization token is required for this action; LLMs and workers cannot directly approve or release funds',
        403,
      );
    }
  }

  private settleCompletedTaskTx(params: {
    orgId: string;
    taskId: string;
    roleSlug: string;
    claimId: string;
    submissionId: string;
    participantId: string;
    payoutMinor: number;
    currency: string;
    acceptance: AcceptanceSpec;
    rawPayload: Record<string, unknown>;
    contentHash: string;
    actorType: 'PRINCIPAL' | 'DETERMINISTIC_GATE';
    actorId: string;
    reason: string;
    idempotencyKeyPrefix?: string;
    now: Date;
  }): { ledgerEntries: LedgerEntryRecord[]; unlockedTaskIds: string[] } {
    const nowIso = params.now.toISOString();

    this.db.sqlite
      .prepare(`UPDATE claims SET status = 'COMPLETED' WHERE id = ?`)
      .run(params.claimId);

    this.db.sqlite
      .prepare(
        `UPDATE tasks
         SET status = 'COMPLETED', approved_submission_id = ?, completed_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(params.submissionId, nowIso, nowIso, params.taskId);

    const ledgerEntries: LedgerEntryRecord[] = [];
    const holdbackPolicy = params.acceptance.holdback;
    const { immediateMinor, holdbackMinor } = holdbackPolicy
      ? computeHoldbackSplit(params.payoutMinor, holdbackPolicy.bps)
      : { immediateMinor: params.payoutMinor, holdbackMinor: 0 };

    const keyPrefix = params.idempotencyKeyPrefix ?? `settle:${params.taskId}:${params.submissionId}`;

    if (immediateMinor > 0) {
      const { entry } = recordLedgerEntryTx(this.db, {
        orgId: params.orgId,
        taskId: params.taskId,
        submissionId: params.submissionId,
        participantId: params.participantId,
        entryType: 'RELEASE',
        amountMinor: immediateMinor,
        currency: params.currency,
        idempotencyKey: `${keyPrefix}:release`,
        actorType: params.actorType,
        actorId: params.actorId,
        reason: params.reason,
        nowIso,
      });
      ledgerEntries.push(entry);
    }

    if (holdbackMinor > 0 && holdbackPolicy) {
      const holdbackReleaseAt = new Date(
        params.now.getTime() + holdbackPolicy.durationSeconds * 1000,
      ).toISOString();
      const { entry } = recordLedgerEntryTx(this.db, {
        orgId: params.orgId,
        taskId: params.taskId,
        submissionId: params.submissionId,
        participantId: params.participantId,
        entryType: 'HOLDBACK',
        amountMinor: holdbackMinor,
        currency: params.currency,
        idempotencyKey: `${keyPrefix}:holdback`,
        actorType: params.actorType,
        actorId: params.actorId,
        reason: `Holdback (${holdbackPolicy.bps} bps) for role "${params.roleSlug}" until ${holdbackReleaseAt}`,
        holdbackReleaseAt,
        nowIso,
      });
      ledgerEntries.push(entry);
    }

    // Export strictly whitelisted fields as untrusted artifact to downstream DAG tasks
    const artifact = buildUntrustedUpstreamArtifact({
      sourceRoleSlug: params.roleSlug,
      sourceTaskId: params.taskId,
      submissionId: params.submissionId,
      verifiedAt: nowIso,
      contentHash: params.contentHash,
      rawPayload: params.rawPayload,
      exportFields: params.acceptance.exportFields,
    });

    const unlockedTaskIds = this.propagateDagCompletionTx(
      params.orgId,
      params.roleSlug,
      artifact,
      nowIso,
    );

    // Auto-close org if all tasks completed and no active holdbacks/disputes remain
    this.maybeAutoCloseOrgTx(params.orgId, nowIso);

    return { ledgerEntries, unlockedTaskIds };
  }

  private propagateDagCompletionTx(
    orgId: string,
    completedRoleSlug: string,
    artifact: UntrustedUpstreamArtifact,
    nowIso: string,
  ): string[] {
    const allTasks = this.db.sqlite
      .prepare(
        `SELECT t.id, t.role_slug, t.status, t.upstream_artifacts_json, r.depends_on_json
         FROM tasks t
         INNER JOIN roles r ON r.id = t.role_id
         WHERE t.org_id = ?`,
      )
      .all(orgId) as Array<{
      id: string;
      role_slug: string;
      status: TaskStatus;
      upstream_artifacts_json: string;
      depends_on_json: string;
    }>;

    const statusBySlug = new Map<string, TaskStatus>();
    for (const t of allTasks) {
      statusBySlug.set(t.role_slug, t.status);
    }

    const unlockedTaskIds: string[] = [];

    for (const t of allTasks) {
      const deps = JSON.parse(t.depends_on_json) as string[];
      if (!deps.includes(completedRoleSlug)) continue;

      const existingArtifacts = JSON.parse(
        t.upstream_artifacts_json,
      ) as UntrustedUpstreamArtifact[];
      const updatedArtifacts = [
        ...existingArtifacts.filter((a) => a.sourceRoleSlug !== completedRoleSlug),
        artifact,
      ];

      const allDepsCompleted = deps.every((d) => statusBySlug.get(d) === 'COMPLETED');
      const nextStatus: TaskStatus =
        t.status === 'BLOCKED' && allDepsCompleted ? 'OPEN' : t.status;

      this.db.sqlite
        .prepare(
          `UPDATE tasks SET upstream_artifacts_json = ?, status = ?, updated_at = ? WHERE id = ?`,
        )
        .run(JSON.stringify(updatedArtifacts), nextStatus, nowIso, t.id);

      if (t.status === 'BLOCKED' && nextStatus === 'OPEN') {
        unlockedTaskIds.push(t.id);
        appendAuditEvent(this.db, {
          orgId,
          taskId: t.id,
          actorType: 'SYSTEM_DAG',
          actorId: 'dag_engine',
          eventType: 'TASK_UNLOCKED',
          details: { roleSlug: t.role_slug, unblockedBy: completedRoleSlug },
          nowIso,
        });
      }
    }

    return unlockedTaskIds;
  }

  private maybeAutoCloseOrgTx(orgId: string, nowIso: string): boolean {
    const org = this.db.sqlite
      .prepare(
        `SELECT id, principal_id, currency, status, auto_close_on_complete
         FROM organizations WHERE id = ?`,
      )
      .get(orgId) as
      | {
          id: string;
          principal_id: string;
          currency: string;
          status: OrgStatus;
          auto_close_on_complete: number;
        }
      | undefined;

    if (!org || org.status !== 'ACTIVE' || org.auto_close_on_complete !== 1) {
      return false;
    }

    const unfinished = this.db.sqlite
      .prepare(
        `SELECT COUNT(*) AS cnt FROM tasks WHERE org_id = ? AND status != 'COMPLETED'`,
      )
      .get(orgId) as { cnt: number };

    if (unfinished.cnt > 0) return false;

    const balances = getOrgEscrowBalances(this.db, orgId);
    if (balances.holdbackHeldMinor > 0 || balances.disputedMinor > 0) {
      return false;
    }

    this.closeOrgTx({
      orgId,
      principalId: org.principal_id,
      currency: org.currency,
      targetStatus: 'COMPLETED',
      actorType: 'SYSTEM_SWEEPER',
      actorId: 'auto_close',
      reason: 'All Role-DAG tasks completed and holdbacks settled; refunding unused contingency',
      idempotencyKey: `autoclose-refund:${orgId}`,
      nowIso,
    });
    return true;
  }

  private closeOrgTx(params: {
    orgId: string;
    principalId: string;
    currency: string;
    targetStatus: 'COMPLETED' | 'CLOSED' | 'EXPIRED';
    actorType: 'PRINCIPAL' | 'SYSTEM_SWEEPER';
    actorId: string;
    reason: string;
    idempotencyKey?: string;
    nowIso: string;
  }) {
    const unfinishedTaskStatus: TaskStatus =
      params.targetStatus === 'EXPIRED' ? 'EXPIRED' : 'CANCELLED';

    this.db.sqlite
      .prepare(
        `UPDATE claims SET status = 'RELEASED', released_at = ?
         WHERE org_id = ? AND status = 'ACTIVE'`,
      )
      .run(params.nowIso, params.orgId);

    this.db.sqlite
      .prepare(
        `UPDATE tasks SET status = ?, active_claim_id = NULL, updated_at = ?
         WHERE org_id = ? AND status IN ('BLOCKED', 'OPEN', 'CLAIMED', 'AWAITING_PRINCIPAL_APPROVAL')`,
      )
      .run(unfinishedTaskStatus, params.nowIso, params.orgId);

    const balancesBefore = getOrgEscrowBalances(this.db, params.orgId);
    let refundEntry: LedgerEntryRecord | null = null;

    if (balancesBefore.availableEscrowMinor > 0) {
      const { entry } = recordLedgerEntryTx(this.db, {
        orgId: params.orgId,
        entryType: 'REFUND',
        amountMinor: balancesBefore.availableEscrowMinor,
        currency: params.currency,
        idempotencyKey: params.idempotencyKey ?? `refund:close:${params.orgId}`,
        actorType: params.actorType,
        actorId: params.actorId,
        reason: params.reason,
        nowIso: params.nowIso,
      });
      refundEntry = entry;
    }

    this.db.sqlite
      .prepare(
        `UPDATE organizations
         SET status = ?, closed_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(params.targetStatus, params.nowIso, params.nowIso, params.orgId);

    appendAuditEvent(this.db, {
      orgId: params.orgId,
      actorType: params.actorType,
      actorId: params.actorId,
      eventType:
        params.targetStatus === 'EXPIRED'
          ? 'ORG_EXPIRED_REFUNDED'
          : params.targetStatus === 'COMPLETED'
            ? 'ORG_AUTO_CLOSED'
            : 'ORG_CLOSED',
      details: {
        status: params.targetStatus,
        refundedMinor: refundEntry?.amountMinor ?? 0,
        reason: params.reason,
      },
      nowIso: params.nowIso,
    });

    return {
      orgId: params.orgId,
      status: params.targetStatus,
      refundEntry,
      balances: getOrgEscrowBalances(this.db, params.orgId),
    };
  }

  private sweepExpiredTx(nowIso: string): SweepReport {
    let expiredClaims = 0;
    let releasedHoldbacks = 0;
    let autoClosedOrgs = 0;
    let expiredOrgs = 0;

    // 1. Expire active claims past TTL and reopen tasks (if still CLAIMED, not AWAITING_PRINCIPAL_APPROVAL)
    const staleClaims = this.db.sqlite
      .prepare(
        `SELECT c.id, c.task_id, c.org_id, c.participant_id, t.status AS task_status, o.status AS org_status, o.expires_at AS org_expires_at
         FROM claims c
         INNER JOIN tasks t ON t.id = c.task_id
         INNER JOIN organizations o ON o.id = c.org_id
         WHERE c.status = 'ACTIVE' AND c.expires_at <= ?`,
      )
      .all(nowIso) as Array<{
      id: string;
      task_id: string;
      org_id: string;
      participant_id: string;
      task_status: TaskStatus;
      org_status: OrgStatus;
      org_expires_at: string;
    }>;

    for (const c of staleClaims) {
      // Do not expire a claim if the worker already submitted and is waiting on the Principal
      if (c.task_status === 'AWAITING_PRINCIPAL_APPROVAL') continue;

      this.db.sqlite
        .prepare(`UPDATE claims SET status = 'EXPIRED', released_at = ? WHERE id = ?`)
        .run(nowIso, c.id);

      if (c.task_status === 'CLAIMED' && c.org_status === 'ACTIVE' && c.org_expires_at > nowIso) {
        this.db.sqlite
          .prepare(
            `UPDATE tasks SET status = 'OPEN', active_claim_id = NULL, updated_at = ? WHERE id = ?`,
          )
          .run(nowIso, c.task_id);
      }

      appendAuditEvent(this.db, {
        orgId: c.org_id,
        taskId: c.task_id,
        actorType: 'SYSTEM_SWEEPER',
        actorId: 'ttl_sweeper',
        eventType: 'CLAIM_EXPIRED_REOPENED',
        details: { claimId: c.id, participantId: c.participant_id },
        nowIso,
      });
      expiredClaims += 1;
    }

    // 2. Release matured undisputed holdbacks
    const maturedHoldbacks = listMaturedHoldbacks(this.db, nowIso);
    const affectedOrgIds = new Set<string>();

    for (const hb of maturedHoldbacks) {
      const { replayed } = recordLedgerEntryTx(this.db, {
        orgId: hb.orgId,
        taskId: hb.taskId,
        submissionId: hb.submissionId,
        participantId: hb.participantId,
        entryType: 'RELEASE',
        amountMinor: hb.remainingMinor,
        currency: hb.currency,
        idempotencyKey: `holdback-release:${hb.id}`,
        actorType: 'SYSTEM_SWEEPER',
        actorId: 'holdback_sweeper',
        reason: `Matured holdback released (parent ${hb.id})`,
        parentEntryId: hb.id,
        nowIso,
      });

      if (!replayed) {
        releasedHoldbacks += 1;
        affectedOrgIds.add(hb.orgId);
        appendAuditEvent(this.db, {
          orgId: hb.orgId,
          taskId: hb.taskId,
          actorType: 'SYSTEM_SWEEPER',
          actorId: 'holdback_sweeper',
          eventType: 'HOLDBACK_RELEASED',
          details: { holdbackEntryId: hb.id, amountMinor: hb.remainingMinor },
          nowIso,
        });
      }
    }

    // 3. Auto-close completed orgs whose holdbacks have now matured
    const activeOrgsToCheck = this.db.sqlite
      .prepare(`SELECT id FROM organizations WHERE status = 'ACTIVE' AND auto_close_on_complete = 1`)
      .all() as Array<{ id: string }>;

    for (const row of activeOrgsToCheck) {
      if (this.maybeAutoCloseOrgTx(row.id, nowIso)) {
        autoClosedOrgs += 1;
      }
    }

    // 4. Expire active orgs past hard TTL and refund remaining escrow
    const expiredOrgRows = this.db.sqlite
      .prepare(
        `SELECT id, principal_id, currency
         FROM organizations
         WHERE status = 'ACTIVE' AND expires_at <= ?`,
      )
      .all(nowIso) as Array<{ id: string; principal_id: string; currency: string }>;

    for (const org of expiredOrgRows) {
      this.closeOrgTx({
        orgId: org.id,
        principalId: org.principal_id,
        currency: org.currency,
        targetStatus: 'EXPIRED',
        actorType: 'SYSTEM_SWEEPER',
        actorId: 'ttl_sweeper',
        reason: 'Organization hard TTL expired; auto-closing and refunding unspent escrow',
        idempotencyKey: `expire-refund:${org.id}`,
        nowIso,
      });
      expiredOrgs += 1;
    }

    return {
      sweptAt: nowIso,
      expiredClaims,
      releasedHoldbacks,
      autoClosedOrgs,
      expiredOrgs,
    };
  }

  private getScopedTaskNoSweep(taskId: string): TaskSpec {
    const row = this.db.sqlite
      .prepare(
        `SELECT t.id, t.org_id, t.role_id, t.role_slug, t.status, t.payout_minor, t.currency,
                t.scoped_input_json, t.upstream_artifacts_json, t.expires_at,
                t.created_at, t.updated_at,
                r.title, r.description, r.participant_kind, r.required_capabilities_json,
                r.depends_on_json, r.claim_ttl_seconds, r.acceptance_spec_json
         FROM tasks t
         INNER JOIN roles r ON r.id = t.role_id
         WHERE t.id = ?`,
      )
      .get(taskId) as {
      id: string;
      org_id: string;
      role_id: string;
      role_slug: string;
      status: TaskStatus;
      payout_minor: number;
      currency: string;
      scoped_input_json: string;
      upstream_artifacts_json: string;
      expires_at: string;
      created_at: string;
      updated_at: string;
      title: string;
      description: string;
      participant_kind: ParticipantKind;
      required_capabilities_json: string;
      depends_on_json: string;
      claim_ttl_seconds: number;
      acceptance_spec_json: string;
    };

    return {
      id: row.id,
      orgId: row.org_id,
      roleId: row.role_id,
      roleSlug: row.role_slug,
      title: row.title,
      description: row.description,
      participantKind: row.participant_kind,
      requiredCapabilities: JSON.parse(row.required_capabilities_json) as string[],
      status: row.status,
      payoutMinor: Number(row.payout_minor),
      currency: row.currency,
      claimTtlSeconds: row.claim_ttl_seconds,
      dependsOnRoleSlugs: JSON.parse(row.depends_on_json) as string[],
      scopedInput: JSON.parse(row.scoped_input_json) as Record<string, unknown>,
      upstreamArtifacts: JSON.parse(row.upstream_artifacts_json) as UntrustedUpstreamArtifact[],
      acceptance: JSON.parse(row.acceptance_spec_json) as AcceptanceSpec,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      expiresAt: row.expires_at,
    };
  }

  private listTaskSubmissions(taskId: string): SubmissionView[] {
    const rows = this.db.sqlite
      .prepare(
        `SELECT id, task_id, org_id, claim_id, participant_id, status,
                untrusted_payload_json, proof_metadata_json, content_hash,
                quarantine_flags_json, gate_result_json, submitted_at, decided_at
         FROM submissions
         WHERE task_id = ?
         ORDER BY submitted_at DESC`,
      )
      .all(taskId) as Array<{
      id: string;
      task_id: string;
      org_id: string;
      claim_id: string;
      participant_id: string;
      status: string;
      untrusted_payload_json: string;
      proof_metadata_json: string;
      content_hash: string;
      quarantine_flags_json: string;
      gate_result_json: string;
      submitted_at: string;
      decided_at: string | null;
    }>;

    return rows.map((r) => this.mapSubmissionRow(r));
  }

  private mapSubmissionRow(r: {
    id: string;
    task_id: string;
    org_id: string;
    claim_id: string;
    participant_id: string;
    status: string;
    untrusted_payload_json: string;
    proof_metadata_json: string;
    content_hash: string;
    quarantine_flags_json: string;
    gate_result_json: string;
    submitted_at: string;
    decided_at: string | null;
  }): SubmissionView {
    return {
      id: r.id,
      taskId: r.task_id,
      orgId: r.org_id,
      claimId: r.claim_id,
      participantId: r.participant_id,
      status: r.status,
      untrustedPayload: JSON.parse(r.untrusted_payload_json) as Record<string, unknown>,
      proofMetadata: JSON.parse(r.proof_metadata_json) as ProofMetadata,
      contentHash: r.content_hash,
      quarantineFlags: JSON.parse(r.quarantine_flags_json) as string[],
      gateResult: JSON.parse(r.gate_result_json) as DeterministicVerificationOutcome,
      submittedAt: r.submitted_at,
      decidedAt: r.decided_at,
    };
  }

  // ===========================================================================
  // Platform Analytics & Live Traffic Stats (Privacy-Preserving, 9-Table Schema)
  // ===========================================================================

  public recordPlatformActivity(params: {
    eventType: 'SITE_PAGE_VISIT' | 'MCP_TOOL_CALL' | 'AGENT_DISCOVERY_FETCH';
    visitorHash: string;
    details?: Record<string, unknown>;
  }): void {
    appendAuditEvent(this.db, {
      actorType: params.eventType === 'SITE_PAGE_VISIT' ? 'VISITOR' : 'EXTERNAL_AGENT',
      actorId: params.visitorHash,
      eventType: params.eventType,
      severity: 'INFO',
      details: params.details ?? {},
      nowIso: this.nowIso(),
    });
  }

  public getPlatformStats() {
    const priCounts = this.db.sqlite
      .prepare(
        `SELECT
           COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN id LIKE 'pri_w_%' THEN 1 ELSE 0 END), 0) AS wallet_accounts
         FROM principals`,
      )
      .get() as { total: number; wallet_accounts: number };

    const parCounts = this.db.sqlite
      .prepare(
        `SELECT
           COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN kind = 'AI_AGENT' THEN 1 ELSE 0 END), 0) AS ai_agents,
           COALESCE(SUM(CASE WHEN kind = 'HUMAN_WORKER' THEN 1 ELSE 0 END), 0) AS human_workers
         FROM participants`,
      )
      .get() as { total: number; ai_agents: number; human_workers: number };

    const orgCounts = this.db.sqlite
      .prepare(
        `SELECT
           COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN status = 'ACTIVE' THEN 1 ELSE 0 END), 0) AS active,
           COALESCE(SUM(CASE WHEN status IN ('COMPLETED', 'CLOSED') THEN 1 ELSE 0 END), 0) AS completed
         FROM organizations`,
      )
      .get() as { total: number; active: number; completed: number };

    const taskCounts = this.db.sqlite
      .prepare(
        `SELECT
           COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN status = 'OPEN' THEN 1 ELSE 0 END), 0) AS open,
           COALESCE(SUM(CASE WHEN status = 'AWAITING_PRINCIPAL_APPROVAL' THEN 1 ELSE 0 END), 0) AS awaiting,
           COALESCE(SUM(CASE WHEN status = 'COMPLETED' THEN 1 ELSE 0 END), 0) AS completed
         FROM tasks`,
      )
      .get() as { total: number; open: number; awaiting: number; completed: number };

    const escrowRows = this.db.sqlite
      .prepare(
        `SELECT currency, entry_type, COALESCE(SUM(amount_minor), 0) AS total_minor
         FROM escrow_ledger
         GROUP BY currency, entry_type`,
      )
      .all() as Array<{ currency: string; entry_type: string; total_minor: number }>;

    let lockedUsdcMinor = 0;
    let releasedUsdcMinor = 0;
    let lockedUsdMinor = 0;
    let releasedUsdMinor = 0;
    for (const r of escrowRows) {
      const amt = Number(r.total_minor);
      if (r.currency === 'USDC') {
        if (r.entry_type === 'LOCK') lockedUsdcMinor += amt;
        if (r.entry_type === 'RELEASE') releasedUsdcMinor += amt;
      } else {
        if (r.entry_type === 'LOCK') lockedUsdMinor += amt;
        if (r.entry_type === 'RELEASE') releasedUsdMinor += amt;
      }
    }

    const trafficCounts = this.db.sqlite
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN event_type = 'SITE_PAGE_VISIT' THEN 1 ELSE 0 END), 0) AS total_visits,
           COUNT(DISTINCT CASE WHEN event_type = 'SITE_PAGE_VISIT' THEN actor_id ELSE NULL END) AS unique_visitors,
           COALESCE(SUM(CASE WHEN event_type = 'MCP_TOOL_CALL' THEN 1 ELSE 0 END), 0) AS mcp_calls,
           COALESCE(SUM(CASE WHEN event_type = 'AGENT_DISCOVERY_FETCH' THEN 1 ELSE 0 END), 0) AS discovery_fetches,
           COALESCE(SUM(CASE WHEN event_type = 'WALLET_PRINCIPAL_LOGIN' THEN 1 ELSE 0 END), 0) AS wallet_logins
         FROM audit_events`,
      )
      .get() as {
      total_visits: number;
      unique_visitors: number;
      mcp_calls: number;
      discovery_fetches: number;
      wallet_logins: number;
    };

    const recentRows = this.db.sqlite
      .prepare(
        `SELECT event_type, actor_type, severity, created_at
         FROM audit_events
         ORDER BY created_at DESC, rowid DESC
         LIMIT 12`,
      )
      .all() as Array<{
      event_type: string;
      actor_type: string;
      severity: string;
      created_at: string;
    }>;

    const totalPrincipals = Number(priCounts.total);
    const walletAccounts = Number(priCounts.wallet_accounts);

    return {
      accounts: {
        totalPrincipals,
        walletAccounts,
        sandboxAccounts: Math.max(0, totalPrincipals - walletAccounts),
      },
      participants: {
        total: Number(parCounts.total),
        aiAgents: Number(parCounts.ai_agents),
        humanWorkers: Number(parCounts.human_workers),
      },
      organizations: {
        total: Number(orgCounts.total),
        active: Number(orgCounts.active),
        completed: Number(orgCounts.completed),
      },
      tasks: {
        total: Number(taskCounts.total),
        open: Number(taskCounts.open),
        awaitingApproval: Number(taskCounts.awaiting),
        completed: Number(taskCounts.completed),
      },
      escrowVolume: {
        lockedUsdcMinor,
        releasedUsdcMinor,
        lockedUsdMinor,
        releasedUsdMinor,
      },
      traffic: {
        totalPageVisits: Number(trafficCounts.total_visits),
        uniqueVisitors: Number(trafficCounts.unique_visitors),
        mcpCalls: Number(trafficCounts.mcp_calls),
        discoveryFetches: Number(trafficCounts.discovery_fetches),
        walletLogins: Number(trafficCounts.wallet_logins),
      },
      recentActivity: recentRows.map((r) => ({
        eventType: r.event_type,
        actorType: r.actor_type,
        severity: r.severity,
        createdAt: r.created_at,
      })),
      generatedAt: this.nowIso(),
    };
  }
}
