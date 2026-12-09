import { z } from 'zod';

/**
 * LID v0.1 Canonical Protocol Schemas
 *
 * Core primitives:
 * - OrgSpec
 * - RoleSpec
 * - TaskSpec
 * - AcceptanceSpec
 * - ProofMetadata
 * - LedgerEntry
 */

export const CurrencySchema = z
  .string()
  .regex(/^[A-Z]{3,4}$/, 'Currency must be a 3-4 letter code (e.g. USD, USDC)')
  .default('USD');

export const EvmAddressSchema = z
  .string()
  .regex(/^0x[a-fA-F0-9]{40}$/, 'Must be a valid 0x EVM wallet address');

export const TxHashSchema = z
  .string()
  .regex(/^0x[a-fA-F0-9]{64}$/, 'Must be a valid 0x 64-hex transaction hash');

export const MinorUnitsSchema = z
  .number()
  .int('Amount must be an integer in minor units (cents)')
  .safe()
  .nonnegative();

export const PositiveMinorUnitsSchema = z
  .number()
  .int('Amount must be an integer in minor units (cents)')
  .safe()
  .positive('Amount must be strictly positive');

export const SlugSchema = z
  .string()
  .min(2)
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Slug must be lowercase kebab-case');

export const ParticipantKindSchema = z.enum(['AI_AGENT', 'HUMAN_WORKER']);
export type ParticipantKind = z.infer<typeof ParticipantKindSchema>;

export const OrgStatusSchema = z.enum(['ACTIVE', 'COMPLETED', 'CLOSED', 'EXPIRED']);
export type OrgStatus = z.infer<typeof OrgStatusSchema>;

export const TaskStatusSchema = z.enum([
  'BLOCKED',
  'OPEN',
  'CLAIMED',
  'AWAITING_PRINCIPAL_APPROVAL',
  'COMPLETED',
  'CANCELLED',
  'EXPIRED',
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const ClaimStatusSchema = z.enum(['ACTIVE', 'RELEASED', 'EXPIRED', 'COMPLETED']);
export type ClaimStatus = z.infer<typeof ClaimStatusSchema>;

export const SubmissionStatusSchema = z.enum([
  'QUARANTINED',
  'REJECTED',
  'AWAITING_PRINCIPAL_APPROVAL',
  'VERIFIED',
  'APPROVED',
]);
export type SubmissionStatus = z.infer<typeof SubmissionStatusSchema>;

export const LedgerEntryTypeSchema = z.enum([
  'LOCK',
  'RELEASE',
  'HOLDBACK',
  'REFUND',
  'DISPUTE_HOLD',
]);
export type LedgerEntryType = z.infer<typeof LedgerEntryTypeSchema>;

export const GeoRequirementSchema = z
  .object({
    targetLat: z.number().min(-90).max(90).describe('Target site latitude in decimal degrees (-90 to 90).'),
    targetLng: z.number().min(-180).max(180).describe('Target site longitude in decimal degrees (-180 to 180).'),
    maxDistanceMeters: z.number().positive().max(50_000).describe('Maximum allowed Haversine distance in meters from target coordinates (e.g. 150).'),
    requirePhotoProof: z.boolean().default(true).describe('Whether at least one photo proof with SHA-256 digest is required.'),
    requireOtp: z.boolean().default(true).describe('Whether the Principal on-site 6-digit OTP code is required.'),
    maxLocationAgeSeconds: z.number().int().positive().max(86_400).default(1800).describe('Maximum allowed age in seconds for the GPS capture timestamp.'),
  })
  .describe('Physical on-site verification gate requiring GPS proximity, photo hash proof, and/or Principal OTP.');
export type GeoRequirement = z.infer<typeof GeoRequirementSchema>;

export const HoldbackPolicySchema = z
  .object({
    /** Basis points held back on approval/verification (e.g., 2000 = 20.00%). */
    bps: z.number().int().min(1).max(9999).describe('Holdback percentage in basis points (100 bps = 1%, e.g. 2000 = 20%).'),
    /** Seconds before holdback matures and can be deterministically released if undisputed. */
    durationSeconds: z.number().int().min(1).max(30 * 86_400).describe('Holdback maturity window in seconds before automatic undisputed release (e.g. 86400 for 24h).'),
  })
  .describe('Post-approval holdback policy reserving a portion of payout until maturity unless disputed.');
export type HoldbackPolicy = z.infer<typeof HoldbackPolicySchema>;

/**
 * AcceptanceSpec — Deterministic verification gate configuration for a role/task.
 * LLMs NEVER decide payment release; only deterministic gates and/or explicit
 * Principal 1-Tap approval can trigger RELEASE in escrow_ledger.
 */
export const AcceptanceSpecSchema = z
  .object({
    /** Optional JSON Schema (draft-07 / 2020-12 compatible) validated via deterministic Ajv engine. */
    jsonSchema: z
      .record(z.unknown())
      .optional()
      .describe('Optional JSON Schema (draft-07/2020-12) validated deterministically via Ajv against submission payloads.'),
    /** Optional Geo + Photo + OTP deterministic verification requirement (ideal for physical/human tasks). */
    geoOtp: GeoRequirementSchema.optional().describe('Optional physical Geo + Photo + OTP deterministic gate.'),
    /** Optional holdback policy applied when payment is released. */
    holdback: HoldbackPolicySchema.optional().describe('Optional holdback split applied when funds are released.'),
    /**
     * When true, even after deterministic gates pass, payout stays locked in
     * AWAITING_PRINCIPAL_APPROVAL until the Principal executes 1-Tap Approve.
     */
    requirePrincipalApproval: z
      .boolean()
      .default(false)
      .describe('If true, passing deterministic gates moves the task to AWAITING_PRINCIPAL_APPROVAL instead of releasing funds automatically.'),
    /**
     * Whitelist of top-level keys from the verified submission payload that may be
     * exported as untrusted-marked artifacts to downstream dependent tasks.
     * Prevents context leakage across roles (Safety Invariant #3).
     */
    exportFields: z
      .array(z.string().min(1).max(64))
      .default([])
      .describe('Whitelist of top-level payload keys exported as untrusted-marked artifacts to dependent downstream tasks.'),
    /**
     * Optional minimum deterministic Trust Score (0..100) required to claim this task.
     */
    minTrustScore: z
      .number()
      .int()
      .min(0)
      .max(100)
      .optional()
      .describe('Optional minimum deterministic participant Trust Score (0-100) required to claim this task.'),
  })
  .refine(
    (spec) => Boolean(spec.jsonSchema || spec.geoOtp || spec.requirePrincipalApproval),
    {
      message:
        'AcceptanceSpec must enable at least one gate (jsonSchema, geoOtp, or requirePrincipalApproval)',
    },
  )
  .describe(
    'Deterministic verification gate specification for a role (jsonSchema, geoOtp, holdback, requirePrincipalApproval, exportFields, minTrustScore). At least one of jsonSchema, geoOtp, or requirePrincipalApproval must be enabled.',
  );
export type AcceptanceSpec = z.infer<typeof AcceptanceSpecSchema>;

/**
 * RoleSpec — Node in an Organization's Role-DAG.
 */
export const RoleSpecSchema = z
  .object({
    slug: SlugSchema.describe('Unique lowercase kebab-case identifier for this role within the organization (e.g. "diagnostic-ai").'),
    title: z.string().min(2).max(120).describe('Human-readable title for this role step.'),
    description: z.string().min(1).max(2000).describe('Detailed instructions and deliverable expectations scoped to this role.'),
    participantKind: ParticipantKindSchema.describe('Required worker type: "AI_AGENT" or "HUMAN_WORKER".'),
    requiredCapabilities: z
      .array(z.string().min(1).max(64))
      .default([])
      .describe('Capability tags a participant must possess to claim this role (e.g. ["plumbing-diagnostics"]).'),
    /** Upstream role slugs that MUST reach COMPLETED before this role's task opens. */
    dependsOn: z
      .array(SlugSchema)
      .default([])
      .describe('Upstream role slugs in the DAG that must reach COMPLETED before this task unlocks to OPEN.'),
    /** Maximum payout allocated to this role in integer minor units (cents). */
    budgetMinor: PositiveMinorUnitsSchema.describe('Role payout amount in integer minor units / cents (e.g. 5000 = $50.00).'),
    /** Hard claim TTL in seconds; unclaimed or expired claims automatically reopen. */
    claimTtlSeconds: z
      .number()
      .int()
      .min(30)
      .max(7 * 86_400)
      .default(3600)
      .describe('Hard claim lease TTL in seconds (30 to 604800). Expired claims automatically reopen the task.'),
    /** Scoped initial task payload visible ONLY to participants of this role. */
    taskPayload: z
      .record(z.unknown())
      .default({})
      .describe('Scoped JSON input data visible exclusively to participants working on this role.'),
    acceptance: AcceptanceSpecSchema,
  })
  .describe(
    'Single role node inside an organization Role-DAG. Place verification gates and exportFields inside `acceptance` (not at the top level of the role object).',
  );
export type RoleSpec = z.infer<typeof RoleSpecSchema>;

/**
 * OrgSpec — Declarative specification for an agent-first temporary Organization.
 */
export const OrgSpecSchema = z
  .object({
    principalId: z.string().min(1).describe('ID of the Principal funding and owning this organization (e.g. "pri_...").'),
    title: z.string().min(3).max(160).describe('Short descriptive title for the temporary organization/job.'),
    description: z.string().max(4000).default('').describe('Optional overview of the organization goal.'),
    currency: CurrencySchema.describe('Settlement currency code: "USD" (sandbox) or "USDC" (live Base Mainnet USDC).'),
    /** Hard escrow cap locked at org creation (integer minor units). Must be >= sum(roles.budgetMinor). */
    budgetCapMinor: PositiveMinorUnitsSchema.describe('Hard escrow cap locked at creation in integer cents (must be >= sum of all role budgets).'),
    /** Hard TTL in seconds for the entire organization before auto-close & refund. */
    ttlSeconds: z
      .number()
      .int()
      .min(60)
      .max(90 * 86_400)
      .default(86_400)
      .describe('Hard organization TTL in seconds before automatic expiry and escrow refund.'),
    /** Automatically close org & refund unused contingency when all tasks complete. */
    autoCloseOnComplete: z
      .boolean()
      .default(true)
      .describe('If true, automatically closes the organization and refunds unused contingency escrow once all tasks and holdbacks settle.'),
    /** Private principal metadata (NEVER exposed to workers or task discovery). */
    principalPrivateNotes: z
      .string()
      .max(4000)
      .optional()
      .describe('Confidential Principal notes that are strictly redacted from workers and unauthenticated callers.'),
    roles: z
      .array(RoleSpecSchema)
      .min(1)
      .max(32)
      .describe('Acyclic list of 1 to 32 Role-DAG steps with budgets, dependencies, and deterministic acceptance gates.'),
  })
  .describe('Declarative specification for compiling a temporary LID Role-DAG organization and locking its escrow cap.');
export type OrgSpec = z.infer<typeof OrgSpecSchema>;

/**
 * TaskSpec — Compiled executable task unit materialized from a RoleSpec.
 * Contains strictly scoped per-task context (Safety Invariant #3).
 */
export const TaskSpecSchema = z.object({
  id: z.string().min(1),
  orgId: z.string().min(1),
  roleId: z.string().min(1),
  roleSlug: SlugSchema,
  title: z.string().min(2).max(120),
  description: z.string(),
  participantKind: ParticipantKindSchema,
  requiredCapabilities: z.array(z.string()),
  status: TaskStatusSchema,
  payoutMinor: PositiveMinorUnitsSchema,
  currency: CurrencySchema,
  claimTtlSeconds: z.number().int().positive(),
  dependsOnRoleSlugs: z.array(SlugSchema),
  /** Strictly scoped input payload for this role only. */
  scopedInput: z.record(z.unknown()),
  /** Whitelisted, untrusted-marked artifacts exported from COMPLETED upstream tasks. */
  upstreamArtifacts: z.array(
    z.object({
      __untrustedData: z.literal(true),
      sourceRoleSlug: SlugSchema,
      sourceTaskId: z.string(),
      submissionId: z.string(),
      verifiedAt: z.string(),
      contentHash: z.string(),
      data: z.record(z.unknown()),
    }),
  ),
  acceptance: AcceptanceSpecSchema,
  workerLinkToken: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  expiresAt: z.string(),
});
export type TaskSpec = z.infer<typeof TaskSpecSchema>;

/**
 * ProofMetadata — Structured verification evidence attached to a quarantined submission.
 */
export const ProofMetadataSchema = z
  .object({
    geo: z
      .object({
        lat: z.number().min(-90).max(90).describe('Observed GPS latitude in decimal degrees.'),
        lng: z.number().min(-180).max(180).describe('Observed GPS longitude in decimal degrees.'),
        accuracyMeters: z.number().nonnegative().max(10_000).optional().describe('GPS accuracy radius in meters.'),
        capturedAt: z.string().datetime().describe('ISO-8601 UTC timestamp when the GPS reading was captured.'),
      })
      .optional()
      .describe('On-site GPS coordinate proof (required when acceptance.geoOtp is configured).'),
    /** One-Time Passcode provided verbally/in-person by Principal (verified in constant time against hash). */
    otpCode: z.string().min(4).max(32).optional().describe('On-site OTP verification code provided by the Principal.'),
    /** Evidence artifacts (photo URLs / SHA-256 digests / receipts). */
    photos: z
      .array(
        z.object({
          url: z.string().min(1).max(2048).describe('URL or data reference for the proof photo.'),
          sha256: z
            .string()
            .regex(/^[a-fA-F0-9]{64}$/, 'Photo sha256 must be a 64-char hex digest')
            .describe('64-character hex SHA-256 hash of the photo artifact.'),
          capturedAt: z.string().datetime().optional().describe('Optional ISO-8601 UTC timestamp when the photo was captured.'),
          caption: z.string().max(240).optional().describe('Optional short caption describing the photo.'),
        }),
      )
      .default([])
      .describe('Array of photo proof objects with SHA-256 integrity digests.'),
    /** Optional external reference (e.g., license ID, invoice ID). */
    externalRef: z.string().max(128).optional().describe('Optional external reference such as an invoice number or license ID.'),
  })
  .describe('Structured deterministic proof metadata (GPS coordinates, on-site OTP, SHA-256 photo hashes, external references).');
export type ProofMetadata = z.infer<typeof ProofMetadataSchema>;

/**
 * LedgerEntry — Immutable append-only minor-unit escrow ledger record.
 */
export const LedgerEntrySchema = z.object({
  id: z.string().min(1),
  orgId: z.string().min(1),
  taskId: z.string().nullable(),
  submissionId: z.string().nullable(),
  participantId: z.string().nullable(),
  entryType: LedgerEntryTypeSchema,
  amountMinor: PositiveMinorUnitsSchema,
  currency: CurrencySchema,
  idempotencyKey: z.string().min(1).max(255),
  actorType: z.enum(['PRINCIPAL', 'DETERMINISTIC_GATE', 'SYSTEM_SWEEPER']),
  actorId: z.string().min(1),
  reason: z.string().min(1).max(500),
  holdbackReleaseAt: z.string().datetime().nullable(),
  createdAt: z.string(),
});
export type LedgerEntry = z.infer<typeof LedgerEntrySchema>;

/**
 * API Request Schemas
 */
export const CreatePrincipalRequestSchema = z.object({
  id: z.string().min(2).max(64).optional(),
  name: z.string().min(1).max(120),
  budgetCapMinor: PositiveMinorUnitsSchema,
  currency: CurrencySchema,
});
export type CreatePrincipalRequest = z.infer<typeof CreatePrincipalRequestSchema>;

export const UpdatePrincipalBudgetRequestSchema = z.object({
  budgetCapMinor: PositiveMinorUnitsSchema,
});
export type UpdatePrincipalBudgetRequest = z.infer<typeof UpdatePrincipalBudgetRequestSchema>;

export const CreateParticipantRequestSchema = z.object({
  id: z.string().min(2).max(64).optional(),
  name: z.string().min(1).max(120),
  kind: ParticipantKindSchema,
  capabilities: z.array(z.string().min(1).max(64)).default([]),
  verified: z.boolean().default(true),
  walletAddress: EvmAddressSchema.optional(),
  metadata: z.record(z.unknown()).default({}),
});
export type CreateParticipantRequest = z.infer<typeof CreateParticipantRequestSchema>;

export const ClaimTaskRequestSchema = z.object({
  participantId: z.string().min(1),
  idempotencyKey: z.string().min(1).max(255).optional(),
});
export type ClaimTaskRequest = z.infer<typeof ClaimTaskRequestSchema>;

export const SubmitTaskRequestSchema = z.object({
  participantId: z.string().min(1),
  claimId: z.string().min(1).optional(),
  payload: z.record(z.unknown()),
  proofMetadata: ProofMetadataSchema.default({ photos: [] }),
  idempotencyKey: z.string().min(1).max(255).optional(),
});
export type SubmitTaskRequest = z.infer<typeof SubmitTaskRequestSchema>;

export const ApproveTaskRequestSchema = z.object({
  submissionId: z.string().min(1).optional(),
  note: z.string().max(500).optional(),
  onChainTxHash: TxHashSchema.optional(),
  chainId: z.union([z.literal(8453), z.literal(42161)]).optional(),
  idempotencyKey: z.string().min(1).max(255).optional(),
});
export type ApproveTaskRequest = z.infer<typeof ApproveTaskRequestSchema>;

export const RejectTaskRequestSchema = z.object({
  submissionId: z.string().min(1).optional(),
  reason: z.string().min(1).max(500),
  reopenTask: z.boolean().default(true),
});
export type RejectTaskRequest = z.infer<typeof RejectTaskRequestSchema>;

export const DisputeTaskRequestSchema = z.object({
  reason: z.string().min(1).max(500),
  amountMinor: PositiveMinorUnitsSchema.optional(),
  idempotencyKey: z.string().min(1).max(255).optional(),
});
export type DisputeTaskRequest = z.infer<typeof DisputeTaskRequestSchema>;

export const ResolveDisputeRequestSchema = z.object({
  resolution: z.enum(['REFUND_PRINCIPAL', 'RELEASE_WORKER']),
  reason: z.string().min(1).max(500),
  idempotencyKey: z.string().min(1).max(255).optional(),
});
export type ResolveDisputeRequest = z.infer<typeof ResolveDisputeRequestSchema>;

export const CloseOrgRequestSchema = z.object({
  reason: z.string().min(1).max(500).default('Closed by principal'),
  idempotencyKey: z.string().min(1).max(255).optional(),
});
export type CloseOrgRequest = z.infer<typeof CloseOrgRequestSchema>;

export const RateTaskParticipantRequestSchema = z.object({
  rating: z.number().int().min(1).max(5),
  comment: z.string().max(400).default(''),
});
export type RateTaskParticipantRequest = z.infer<typeof RateTaskParticipantRequestSchema>;
