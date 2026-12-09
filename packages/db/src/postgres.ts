import { Pool, type PoolConfig } from 'pg';
import type { LidDatabase } from './client.js';

/**
 * Canonical 9-table PostgreSQL schema mirroring LID_SCHEMA_SQL with:
 * - Exact BIGINT minor-unit currency accounting
 * - UNIQUE idempotency_key enforcement
 * - Append-only BEFORE UPDATE / BEFORE DELETE triggers on escrow_ledger and audit_events
 */
export const LID_POSTGRES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS principals (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  budget_cap_minor BIGINT NOT NULL CHECK (budget_cap_minor > 0),
  currency TEXT NOT NULL DEFAULT 'USD',
  auth_token_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS participants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('AI_AGENT', 'HUMAN_WORKER')),
  capabilities_json TEXT NOT NULL DEFAULT '[]',
  verified INTEGER NOT NULL DEFAULT 1 CHECK (verified IN (0, 1)),
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS organizations (
  id TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL REFERENCES principals(id),
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  currency TEXT NOT NULL DEFAULT 'USD',
  budget_cap_minor BIGINT NOT NULL CHECK (budget_cap_minor > 0),
  status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'COMPLETED', 'CLOSED', 'EXPIRED')),
  auto_close_on_complete INTEGER NOT NULL DEFAULT 1 CHECK (auto_close_on_complete IN (0, 1)),
  principal_private_notes TEXT,
  dag_order_json TEXT NOT NULL,
  ttl_seconds INTEGER NOT NULL CHECK (ttl_seconds > 0),
  expires_at TEXT NOT NULL,
  closed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS roles (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  participant_kind TEXT NOT NULL CHECK (participant_kind IN ('AI_AGENT', 'HUMAN_WORKER')),
  required_capabilities_json TEXT NOT NULL DEFAULT '[]',
  depends_on_json TEXT NOT NULL DEFAULT '[]',
  dag_depth INTEGER NOT NULL DEFAULT 0,
  budget_minor BIGINT NOT NULL CHECK (budget_minor > 0),
  claim_ttl_seconds INTEGER NOT NULL CHECK (claim_ttl_seconds > 0),
  task_payload_json TEXT NOT NULL DEFAULT '{}',
  acceptance_spec_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(org_id, slug)
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  role_id TEXT NOT NULL REFERENCES roles(id),
  role_slug TEXT NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN (
      'BLOCKED',
      'OPEN',
      'CLAIMED',
      'AWAITING_PRINCIPAL_APPROVAL',
      'COMPLETED',
      'CANCELLED',
      'EXPIRED'
    )
  ),
  payout_minor BIGINT NOT NULL CHECK (payout_minor > 0),
  currency TEXT NOT NULL DEFAULT 'USD',
  scoped_input_json TEXT NOT NULL DEFAULT '{}',
  upstream_artifacts_json TEXT NOT NULL DEFAULT '[]',
  otp_salt TEXT,
  otp_hash TEXT,
  otp_principal_plaintext TEXT,
  worker_link_token TEXT UNIQUE,
  active_claim_id TEXT,
  approved_submission_id TEXT,
  expires_at TEXT NOT NULL,
  completed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(org_id, role_slug)
);

CREATE TABLE IF NOT EXISTS claims (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  org_id TEXT NOT NULL REFERENCES organizations(id),
  participant_id TEXT NOT NULL REFERENCES participants(id),
  status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'RELEASED', 'EXPIRED', 'COMPLETED')),
  idempotency_key TEXT UNIQUE,
  claimed_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  released_at TEXT
);

CREATE TABLE IF NOT EXISTS submissions (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  org_id TEXT NOT NULL REFERENCES organizations(id),
  claim_id TEXT NOT NULL REFERENCES claims(id),
  participant_id TEXT NOT NULL REFERENCES participants(id),
  status TEXT NOT NULL CHECK (
    status IN (
      'QUARANTINED',
      'REJECTED',
      'AWAITING_PRINCIPAL_APPROVAL',
      'VERIFIED',
      'APPROVED'
    )
  ),
  untrusted_payload_json TEXT NOT NULL,
  proof_metadata_json TEXT NOT NULL DEFAULT '{}',
  content_hash TEXT NOT NULL,
  quarantine_flags_json TEXT NOT NULL DEFAULT '[]',
  gate_result_json TEXT NOT NULL DEFAULT '{}',
  idempotency_key TEXT UNIQUE,
  submitted_at TEXT NOT NULL,
  decided_at TEXT
);

CREATE TABLE IF NOT EXISTS escrow_ledger (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  task_id TEXT REFERENCES tasks(id),
  submission_id TEXT REFERENCES submissions(id),
  participant_id TEXT REFERENCES participants(id),
  entry_type TEXT NOT NULL CHECK (
    entry_type IN ('LOCK', 'RELEASE', 'HOLDBACK', 'REFUND', 'DISPUTE_HOLD')
  ),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL DEFAULT 'USD',
  idempotency_key TEXT NOT NULL UNIQUE,
  actor_type TEXT NOT NULL CHECK (
    actor_type IN ('PRINCIPAL', 'DETERMINISTIC_GATE', 'SYSTEM_SWEEPER')
  ),
  actor_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  holdback_release_at TEXT,
  parent_entry_id TEXT REFERENCES escrow_ledger(id),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  org_id TEXT REFERENCES organizations(id),
  task_id TEXT REFERENCES tasks(id),
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'INFO' CHECK (severity IN ('INFO', 'WARN', 'SECURITY_ALERT')),
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_orgs_principal_status ON organizations(principal_id, status);
CREATE INDEX IF NOT EXISTS idx_orgs_expires_at ON organizations(expires_at);
CREATE INDEX IF NOT EXISTS idx_roles_org ON roles(org_id);
CREATE INDEX IF NOT EXISTS idx_tasks_org_status ON tasks(org_id, status);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_claims_task_status ON claims(task_id, status);
CREATE INDEX IF NOT EXISTS idx_claims_expires_at ON claims(expires_at);
CREATE INDEX IF NOT EXISTS idx_submissions_task ON submissions(task_id, submitted_at);
CREATE INDEX IF NOT EXISTS idx_ledger_org ON escrow_ledger(org_id, created_at);
CREATE INDEX IF NOT EXISTS idx_ledger_parent ON escrow_ledger(parent_entry_id);
CREATE INDEX IF NOT EXISTS idx_ledger_holdback ON escrow_ledger(entry_type, holdback_release_at);
CREATE INDEX IF NOT EXISTS idx_audit_org ON audit_events(org_id, created_at);

CREATE OR REPLACE FUNCTION lid_prevent_append_only_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'IMMUTABLE_TABLE_VIOLATION: % is append-only and cannot be %d', TG_TABLE_NAME, LOWER(TG_OP);
END;
$$ LANGUAGE plpgsql;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'escrow_ledger_no_mutate') THEN
    CREATE TRIGGER escrow_ledger_no_mutate
    BEFORE UPDATE OR DELETE ON escrow_ledger
    FOR EACH ROW EXECUTE FUNCTION lid_prevent_append_only_mutation();
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'audit_events_no_mutate') THEN
    CREATE TRIGGER audit_events_no_mutate
    BEFORE UPDATE OR DELETE ON audit_events
    FOR EACH ROW EXECUTE FUNCTION lid_prevent_append_only_mutation();
  END IF;
END $$;
`;

export interface PgQueryResult<T = Record<string, unknown>> {
  rows: T[];
}

export interface PgClientLike {
  query<T = Record<string, unknown>>(text: string, values?: unknown[]): Promise<PgQueryResult<T>>;
  release(): void;
}

export interface PgPoolLike {
  connect(): Promise<PgClientLike>;
  end(): Promise<void>;
}

export function createPostgresPool(databaseUrl: string): Pool {
  const isLocal =
    /localhost|127\.0\.0\.1|sslmode=disable/i.test(databaseUrl);
  const config: PoolConfig = {
    connectionString: databaseUrl,
    max: 5,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 15_000,
    ...(isLocal ? {} : { ssl: { rejectUnauthorized: false } }),
  };
  return new Pool(config);
}

/**
 * Durable 9-table PostgreSQL persistence bridge for LID v0.1.
 *
 * - On server boot: creates the canonical 9 PostgreSQL tables + append-only triggers
 *   and hydrates the local SQLite engine in FK dependency order.
 * - On every committed write: durably writes changes inside a PostgreSQL ACID transaction
 *   (UPSERT for mutable entity tables, append-only INSERT ON CONFLICT DO NOTHING for
 *   escrow_ledger and audit_events) BEFORE returning the HTTP response.
 */
export class PostgresSyncBridge {
  private readonly pool: PgPoolLike;
  private _lastSyncedVersion = -1;
  private lastSyncedLedgerRowid = 0;
  private lastSyncedAuditRowid = 0;
  private flushChain: Promise<unknown> = Promise.resolve();

  constructor(pool: PgPoolLike) {
    this.pool = pool;
  }

  public get lastSyncedVersion(): number {
    return this._lastSyncedVersion;
  }

  public async initializeAndHydrate(db: LidDatabase): Promise<{ hydratedRows: number }> {
    const client = await this.pool.connect();
    let hydratedRows = 0;
    try {
      await client.query(LID_POSTGRES_SCHEMA_SQL);

      const principals = (
        await client.query(
          `SELECT id, name, budget_cap_minor, currency, auth_token_hash, created_at, updated_at
           FROM principals ORDER BY created_at ASC`,
        )
      ).rows;

      const participants = (
        await client.query(
          `SELECT id, name, kind, capabilities_json, verified, metadata_json, created_at
           FROM participants ORDER BY created_at ASC`,
        )
      ).rows;

      const organizations = (
        await client.query(
          `SELECT id, principal_id, title, description, currency, budget_cap_minor, status,
                  auto_close_on_complete, principal_private_notes, dag_order_json, ttl_seconds,
                  expires_at, closed_at, created_at, updated_at
           FROM organizations ORDER BY created_at ASC`,
        )
      ).rows;

      const roles = (
        await client.query(
          `SELECT id, org_id, slug, title, description, participant_kind, required_capabilities_json,
                  depends_on_json, dag_depth, budget_minor, claim_ttl_seconds, task_payload_json,
                  acceptance_spec_json, created_at
           FROM roles ORDER BY created_at ASC`,
        )
      ).rows;

      const tasks = (
        await client.query(
          `SELECT id, org_id, role_id, role_slug, status, payout_minor, currency, scoped_input_json,
                  upstream_artifacts_json, otp_salt, otp_hash, otp_principal_plaintext,
                  worker_link_token, active_claim_id, approved_submission_id, expires_at,
                  completed_at, created_at, updated_at
           FROM tasks ORDER BY created_at ASC`,
        )
      ).rows;

      const claims = (
        await client.query(
          `SELECT id, task_id, org_id, participant_id, status, idempotency_key,
                  claimed_at, expires_at, released_at
           FROM claims ORDER BY claimed_at ASC`,
        )
      ).rows;

      const submissions = (
        await client.query(
          `SELECT id, task_id, org_id, claim_id, participant_id, status, untrusted_payload_json,
                  proof_metadata_json, content_hash, quarantine_flags_json, gate_result_json,
                  idempotency_key, submitted_at, decided_at
           FROM submissions ORDER BY submitted_at ASC`,
        )
      ).rows;

      // Parents before children so parent_entry_id FK always resolves cleanly
      const ledger = (
        await client.query(
          `SELECT id, org_id, task_id, submission_id, participant_id, entry_type, amount_minor,
                  currency, idempotency_key, actor_type, actor_id, reason, holdback_release_at,
                  parent_entry_id, created_at
           FROM escrow_ledger
           ORDER BY CASE WHEN parent_entry_id IS NULL THEN 0 ELSE 1 END ASC, created_at ASC`,
        )
      ).rows;

      const auditEvents = (
        await client.query(
          `SELECT id, org_id, task_id, actor_type, actor_id, event_type, severity, details_json, created_at
           FROM audit_events ORDER BY created_at ASC`,
        )
      ).rows;

      db.transaction(() => {
        const insPri = db.sqlite.prepare(
          `INSERT OR IGNORE INTO principals (id, name, budget_cap_minor, currency, auth_token_hash, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const r of principals) {
          insPri.run(r.id, r.name, Number(r.budget_cap_minor), r.currency, r.auth_token_hash, r.created_at, r.updated_at);
          hydratedRows += 1;
        }

        const insPar = db.sqlite.prepare(
          `INSERT OR IGNORE INTO participants (id, name, kind, capabilities_json, verified, metadata_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const r of participants) {
          insPar.run(r.id, r.name, r.kind, r.capabilities_json, Number(r.verified), r.metadata_json, r.created_at);
          hydratedRows += 1;
        }

        const insOrg = db.sqlite.prepare(
          `INSERT OR IGNORE INTO organizations (
             id, principal_id, title, description, currency, budget_cap_minor, status,
             auto_close_on_complete, principal_private_notes, dag_order_json, ttl_seconds,
             expires_at, closed_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const r of organizations) {
          insOrg.run(
            r.id, r.principal_id, r.title, r.description, r.currency, Number(r.budget_cap_minor),
            r.status, Number(r.auto_close_on_complete), r.principal_private_notes ?? null,
            r.dag_order_json, Number(r.ttl_seconds), r.expires_at, r.closed_at ?? null,
            r.created_at, r.updated_at,
          );
          hydratedRows += 1;
        }

        const insRole = db.sqlite.prepare(
          `INSERT OR IGNORE INTO roles (
             id, org_id, slug, title, description, participant_kind, required_capabilities_json,
             depends_on_json, dag_depth, budget_minor, claim_ttl_seconds, task_payload_json,
             acceptance_spec_json, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const r of roles) {
          insRole.run(
            r.id, r.org_id, r.slug, r.title, r.description, r.participant_kind,
            r.required_capabilities_json, r.depends_on_json, Number(r.dag_depth),
            Number(r.budget_minor), Number(r.claim_ttl_seconds), r.task_payload_json,
            r.acceptance_spec_json, r.created_at,
          );
          hydratedRows += 1;
        }

        const insTask = db.sqlite.prepare(
          `INSERT OR IGNORE INTO tasks (
             id, org_id, role_id, role_slug, status, payout_minor, currency, scoped_input_json,
             upstream_artifacts_json, otp_salt, otp_hash, otp_principal_plaintext,
             worker_link_token, active_claim_id, approved_submission_id, expires_at,
             completed_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const r of tasks) {
          insTask.run(
            r.id, r.org_id, r.role_id, r.role_slug, r.status, Number(r.payout_minor), r.currency,
            r.scoped_input_json, r.upstream_artifacts_json, r.otp_salt ?? null, r.otp_hash ?? null,
            r.otp_principal_plaintext ?? null, r.worker_link_token ?? null,
            r.active_claim_id ?? null, r.approved_submission_id ?? null, r.expires_at,
            r.completed_at ?? null, r.created_at, r.updated_at,
          );
          hydratedRows += 1;
        }

        const insClaim = db.sqlite.prepare(
          `INSERT OR IGNORE INTO claims (
             id, task_id, org_id, participant_id, status, idempotency_key,
             claimed_at, expires_at, released_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const r of claims) {
          insClaim.run(
            r.id, r.task_id, r.org_id, r.participant_id, r.status, r.idempotency_key ?? null,
            r.claimed_at, r.expires_at, r.released_at ?? null,
          );
          hydratedRows += 1;
        }

        const insSub = db.sqlite.prepare(
          `INSERT OR IGNORE INTO submissions (
             id, task_id, org_id, claim_id, participant_id, status, untrusted_payload_json,
             proof_metadata_json, content_hash, quarantine_flags_json, gate_result_json,
             idempotency_key, submitted_at, decided_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const r of submissions) {
          insSub.run(
            r.id, r.task_id, r.org_id, r.claim_id, r.participant_id, r.status,
            r.untrusted_payload_json, r.proof_metadata_json, r.content_hash,
            r.quarantine_flags_json, r.gate_result_json, r.idempotency_key ?? null,
            r.submitted_at, r.decided_at ?? null,
          );
          hydratedRows += 1;
        }

        // Insert ledger rows (parent-first, plus retry pass for deep chains)
        const insLed = db.sqlite.prepare(
          `INSERT OR IGNORE INTO escrow_ledger (
             id, org_id, task_id, submission_id, participant_id, entry_type, amount_minor,
             currency, idempotency_key, actor_type, actor_id, reason, holdback_release_at,
             parent_entry_id, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const insertedLedIds = new Set<string>();
        let remainingLed = [...ledger];
        for (let pass = 0; pass < 5 && remainingLed.length > 0; pass += 1) {
          const nextRemaining: typeof remainingLed = [];
          for (const r of remainingLed) {
            const parentId = r.parent_entry_id as string | null;
            if (parentId && !insertedLedIds.has(parentId)) {
              nextRemaining.push(r);
              continue;
            }
            insLed.run(
              r.id, r.org_id, r.task_id ?? null, r.submission_id ?? null, r.participant_id ?? null,
              r.entry_type, Number(r.amount_minor), r.currency, r.idempotency_key,
              r.actor_type, r.actor_id, r.reason, r.holdback_release_at ?? null,
              parentId ?? null, r.created_at,
            );
            insertedLedIds.add(String(r.id));
            hydratedRows += 1;
          }
          remainingLed = nextRemaining;
        }

        const insAud = db.sqlite.prepare(
          `INSERT OR IGNORE INTO audit_events (
             id, org_id, task_id, actor_type, actor_id, event_type, severity, details_json, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const r of auditEvents) {
          insAud.run(
            r.id, r.org_id ?? null, r.task_id ?? null, r.actor_type, r.actor_id,
            r.event_type, r.severity, r.details_json, r.created_at,
          );
          hydratedRows += 1;
        }
      });

      const maxLedRow = db.sqlite
        .prepare(`SELECT COALESCE(MAX(rowid), 0) AS max_id FROM escrow_ledger`)
        .get() as { max_id: number };
      const maxAudRow = db.sqlite
        .prepare(`SELECT COALESCE(MAX(rowid), 0) AS max_id FROM audit_events`)
        .get() as { max_id: number };

      this.lastSyncedLedgerRowid = Number(maxLedRow.max_id);
      this.lastSyncedAuditRowid = Number(maxAudRow.max_id);
      this._lastSyncedVersion = db.mutationVersion;

      return { hydratedRows };
    } finally {
      client.release();
    }
  }

  public flush(db: LidDatabase, force = false): Promise<{ synced: boolean; rowsWritten: number }> {
    const task = this.flushChain.then(() => this.flushNow(db, force));
    // Keep chain alive even if one flush fails
    this.flushChain = task.catch(() => {});
    return task;
  }

  private async flushNow(
    db: LidDatabase,
    force: boolean,
  ): Promise<{ synced: boolean; rowsWritten: number }> {
    const targetVersion = db.mutationVersion;
    if (!force && targetVersion === this._lastSyncedVersion) {
      return { synced: false, rowsWritten: 0 };
    }

    const principals = db.sqlite
      .prepare(`SELECT id, name, budget_cap_minor, currency, auth_token_hash, created_at, updated_at FROM principals`)
      .all() as Array<Record<string, unknown>>;
    const participants = db.sqlite
      .prepare(`SELECT id, name, kind, capabilities_json, verified, metadata_json, created_at FROM participants`)
      .all() as Array<Record<string, unknown>>;
    const organizations = db.sqlite
      .prepare(
        `SELECT id, principal_id, title, description, currency, budget_cap_minor, status,
                auto_close_on_complete, principal_private_notes, dag_order_json, ttl_seconds,
                expires_at, closed_at, created_at, updated_at
         FROM organizations`,
      )
      .all() as Array<Record<string, unknown>>;
    const roles = db.sqlite
      .prepare(
        `SELECT id, org_id, slug, title, description, participant_kind, required_capabilities_json,
                depends_on_json, dag_depth, budget_minor, claim_ttl_seconds, task_payload_json,
                acceptance_spec_json, created_at
         FROM roles`,
      )
      .all() as Array<Record<string, unknown>>;
    const tasks = db.sqlite
      .prepare(
        `SELECT id, org_id, role_id, role_slug, status, payout_minor, currency, scoped_input_json,
                upstream_artifacts_json, otp_salt, otp_hash, otp_principal_plaintext,
                worker_link_token, active_claim_id, approved_submission_id, expires_at,
                completed_at, created_at, updated_at
         FROM tasks`,
      )
      .all() as Array<Record<string, unknown>>;
    const claims = db.sqlite
      .prepare(
        `SELECT id, task_id, org_id, participant_id, status, idempotency_key,
                claimed_at, expires_at, released_at
         FROM claims`,
      )
      .all() as Array<Record<string, unknown>>;
    const submissions = db.sqlite
      .prepare(
        `SELECT id, task_id, org_id, claim_id, participant_id, status, untrusted_payload_json,
                proof_metadata_json, content_hash, quarantine_flags_json, gate_result_json,
                idempotency_key, submitted_at, decided_at
         FROM submissions`,
      )
      .all() as Array<Record<string, unknown>>;

    // Append-only delta queries (O(new rows) only!)
    const newLedger = db.sqlite
      .prepare(
        `SELECT rowid AS _rowid, id, org_id, task_id, submission_id, participant_id, entry_type,
                amount_minor, currency, idempotency_key, actor_type, actor_id, reason,
                holdback_release_at, parent_entry_id, created_at
         FROM escrow_ledger
         WHERE rowid > ?
         ORDER BY rowid ASC`,
      )
      .all(force ? 0 : this.lastSyncedLedgerRowid) as Array<Record<string, unknown>>;

    const newAudit = db.sqlite
      .prepare(
        `SELECT rowid AS _rowid, id, org_id, task_id, actor_type, actor_id, event_type,
                severity, details_json, created_at
         FROM audit_events
         WHERE rowid > ?
         ORDER BY rowid ASC`,
      )
      .all(force ? 0 : this.lastSyncedAuditRowid) as Array<Record<string, unknown>>;

    const client = await this.pool.connect();
    let rowsWritten = 0;
    try {
      await client.query('BEGIN');

      rowsWritten += await this.batchInsert(
        client,
        `INSERT INTO principals (id, name, budget_cap_minor, currency, auth_token_hash, created_at, updated_at)`,
        principals.map((r) => [
          r.id,
          r.name,
          Number(r.budget_cap_minor),
          r.currency,
          r.auth_token_hash,
          r.created_at,
          r.updated_at,
        ]),
        `ON CONFLICT (id) DO UPDATE SET
           name = EXCLUDED.name,
           budget_cap_minor = EXCLUDED.budget_cap_minor,
           currency = EXCLUDED.currency,
           auth_token_hash = EXCLUDED.auth_token_hash,
           updated_at = EXCLUDED.updated_at`,
      );

      rowsWritten += await this.batchInsert(
        client,
        `INSERT INTO participants (id, name, kind, capabilities_json, verified, metadata_json, created_at)`,
        participants.map((r) => [
          r.id,
          r.name,
          r.kind,
          r.capabilities_json,
          Number(r.verified),
          r.metadata_json,
          r.created_at,
        ]),
        `ON CONFLICT (id) DO UPDATE SET
           name = EXCLUDED.name,
           capabilities_json = EXCLUDED.capabilities_json,
           verified = EXCLUDED.verified,
           metadata_json = EXCLUDED.metadata_json`,
      );

      rowsWritten += await this.batchInsert(
        client,
        `INSERT INTO organizations (
           id, principal_id, title, description, currency, budget_cap_minor, status,
           auto_close_on_complete, principal_private_notes, dag_order_json, ttl_seconds,
           expires_at, closed_at, created_at, updated_at
         )`,
        organizations.map((r) => [
          r.id,
          r.principal_id,
          r.title,
          r.description,
          r.currency,
          Number(r.budget_cap_minor),
          r.status,
          Number(r.auto_close_on_complete),
          r.principal_private_notes ?? null,
          r.dag_order_json,
          Number(r.ttl_seconds),
          r.expires_at,
          r.closed_at ?? null,
          r.created_at,
          r.updated_at,
        ]),
        `ON CONFLICT (id) DO UPDATE SET
           status = EXCLUDED.status,
           closed_at = EXCLUDED.closed_at,
           updated_at = EXCLUDED.updated_at`,
      );

      rowsWritten += await this.batchInsert(
        client,
        `INSERT INTO roles (
           id, org_id, slug, title, description, participant_kind, required_capabilities_json,
           depends_on_json, dag_depth, budget_minor, claim_ttl_seconds, task_payload_json,
           acceptance_spec_json, created_at
         )`,
        roles.map((r) => [
          r.id,
          r.org_id,
          r.slug,
          r.title,
          r.description,
          r.participant_kind,
          r.required_capabilities_json,
          r.depends_on_json,
          Number(r.dag_depth),
          Number(r.budget_minor),
          Number(r.claim_ttl_seconds),
          r.task_payload_json,
          r.acceptance_spec_json,
          r.created_at,
        ]),
        `ON CONFLICT (id) DO NOTHING`,
      );

      rowsWritten += await this.batchInsert(
        client,
        `INSERT INTO tasks (
           id, org_id, role_id, role_slug, status, payout_minor, currency, scoped_input_json,
           upstream_artifacts_json, otp_salt, otp_hash, otp_principal_plaintext,
           worker_link_token, active_claim_id, approved_submission_id, expires_at,
           completed_at, created_at, updated_at
         )`,
        tasks.map((r) => [
          r.id,
          r.org_id,
          r.role_id,
          r.role_slug,
          r.status,
          Number(r.payout_minor),
          r.currency,
          r.scoped_input_json,
          r.upstream_artifacts_json,
          r.otp_salt ?? null,
          r.otp_hash ?? null,
          r.otp_principal_plaintext ?? null,
          r.worker_link_token ?? null,
          r.active_claim_id ?? null,
          r.approved_submission_id ?? null,
          r.expires_at,
          r.completed_at ?? null,
          r.created_at,
          r.updated_at,
        ]),
        `ON CONFLICT (id) DO UPDATE SET
           status = EXCLUDED.status,
           upstream_artifacts_json = EXCLUDED.upstream_artifacts_json,
           active_claim_id = EXCLUDED.active_claim_id,
           approved_submission_id = EXCLUDED.approved_submission_id,
           completed_at = EXCLUDED.completed_at,
           updated_at = EXCLUDED.updated_at`,
      );

      rowsWritten += await this.batchInsert(
        client,
        `INSERT INTO claims (
           id, task_id, org_id, participant_id, status, idempotency_key,
           claimed_at, expires_at, released_at
         )`,
        claims.map((r) => [
          r.id,
          r.task_id,
          r.org_id,
          r.participant_id,
          r.status,
          r.idempotency_key ?? null,
          r.claimed_at,
          r.expires_at,
          r.released_at ?? null,
        ]),
        `ON CONFLICT (id) DO UPDATE SET
           status = EXCLUDED.status,
           released_at = EXCLUDED.released_at`,
      );

      rowsWritten += await this.batchInsert(
        client,
        `INSERT INTO submissions (
           id, task_id, org_id, claim_id, participant_id, status, untrusted_payload_json,
           proof_metadata_json, content_hash, quarantine_flags_json, gate_result_json,
           idempotency_key, submitted_at, decided_at
         )`,
        submissions.map((r) => [
          r.id,
          r.task_id,
          r.org_id,
          r.claim_id,
          r.participant_id,
          r.status,
          r.untrusted_payload_json,
          r.proof_metadata_json,
          r.content_hash,
          r.quarantine_flags_json,
          r.gate_result_json,
          r.idempotency_key ?? null,
          r.submitted_at,
          r.decided_at ?? null,
        ]),
        `ON CONFLICT (id) DO UPDATE SET
           status = EXCLUDED.status,
           gate_result_json = EXCLUDED.gate_result_json,
           decided_at = EXCLUDED.decided_at`,
      );

      // Append-only escrow_ledger (ON CONFLICT DO NOTHING strictly honors immutable triggers)
      let nextLedRowid = this.lastSyncedLedgerRowid;
      const newLedIds = new Set(newLedger.map((r) => String(r.id)));
      const hasIntraBatchParent = newLedger.some(
        (r) => r.parent_entry_id != null && newLedIds.has(String(r.parent_entry_id)),
      );
      if (hasIntraBatchParent) {
        for (const r of newLedger) {
          await client.query(
            `INSERT INTO escrow_ledger (
               id, org_id, task_id, submission_id, participant_id, entry_type, amount_minor,
               currency, idempotency_key, actor_type, actor_id, reason, holdback_release_at,
               parent_entry_id, created_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
             ON CONFLICT (id) DO NOTHING`,
            [
              r.id, r.org_id, r.task_id ?? null, r.submission_id ?? null, r.participant_id ?? null,
              r.entry_type, Number(r.amount_minor), r.currency, r.idempotency_key,
              r.actor_type, r.actor_id, r.reason, r.holdback_release_at ?? null,
              r.parent_entry_id ?? null, r.created_at,
            ],
          );
          nextLedRowid = Math.max(nextLedRowid, Number(r._rowid));
          rowsWritten += 1;
        }
      } else if (newLedger.length > 0) {
        rowsWritten += await this.batchInsert(
          client,
          `INSERT INTO escrow_ledger (
             id, org_id, task_id, submission_id, participant_id, entry_type, amount_minor,
             currency, idempotency_key, actor_type, actor_id, reason, holdback_release_at,
             parent_entry_id, created_at
           )`,
          newLedger.map((r) => {
            nextLedRowid = Math.max(nextLedRowid, Number(r._rowid));
            return [
              r.id,
              r.org_id,
              r.task_id ?? null,
              r.submission_id ?? null,
              r.participant_id ?? null,
              r.entry_type,
              Number(r.amount_minor),
              r.currency,
              r.idempotency_key,
              r.actor_type,
              r.actor_id,
              r.reason,
              r.holdback_release_at ?? null,
              r.parent_entry_id ?? null,
              r.created_at,
            ];
          }),
          `ON CONFLICT (id) DO NOTHING`,
        );
      }

      // Append-only audit_events
      let nextAudRowid = this.lastSyncedAuditRowid;
      if (newAudit.length > 0) {
        rowsWritten += await this.batchInsert(
          client,
          `INSERT INTO audit_events (
             id, org_id, task_id, actor_type, actor_id, event_type, severity, details_json, created_at
           )`,
          newAudit.map((r) => {
            nextAudRowid = Math.max(nextAudRowid, Number(r._rowid));
            return [
              r.id,
              r.org_id ?? null,
              r.task_id ?? null,
              r.actor_type,
              r.actor_id,
              r.event_type,
              r.severity,
              r.details_json,
              r.created_at,
            ];
          }),
          `ON CONFLICT (id) DO NOTHING`,
        );
      }

      await client.query('COMMIT');
      this.lastSyncedLedgerRowid = nextLedRowid;
      this.lastSyncedAuditRowid = nextAudRowid;
      this._lastSyncedVersion = targetVersion;

      return { synced: true, rowsWritten };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  private async batchInsert(
    client: PgClientLike,
    sqlPrefix: string,
    rowValues: unknown[][],
    sqlSuffix: string,
    chunkSize = 200,
  ): Promise<number> {
    if (rowValues.length === 0) return 0;
    let written = 0;
    for (let offset = 0; offset < rowValues.length; offset += chunkSize) {
      const chunk = rowValues.slice(offset, offset + chunkSize);
      const params: unknown[] = [];
      const tuples: string[] = [];
      let paramIdx = 1;
      for (const row of chunk) {
        const placeholders: string[] = [];
        for (const val of row) {
          placeholders.push(`$${paramIdx++}`);
          params.push(val);
        }
        tuples.push(`(${placeholders.join(',')})`);
      }
      await client.query(`${sqlPrefix} VALUES ${tuples.join(',')} ${sqlSuffix}`, params);
      written += chunk.length;
    }
    return written;
  }

  public async close(): Promise<void> {
    await this.pool.end();
  }
}
