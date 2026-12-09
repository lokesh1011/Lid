import { describe, expect, it } from 'vitest';
import {
  LID_TABLES,
  LID_POSTGRES_SCHEMA_SQL,
  PostgresSyncBridge,
  createLidDatabase,
  recordLedgerEntry,
  getOrgEscrowBalances,
  appendAuditEvent,
  type PgPoolLike,
} from '@lid/db';
import { createLidApp } from '@lid/api';

function seedMinimalOrg(db: ReturnType<typeof createLidDatabase>) {
  const now = '2026-11-24T16:00:00.000Z';
  db.sqlite
    .prepare(
      `INSERT INTO principals (id, name, budget_cap_minor, currency, auth_token_hash, created_at, updated_at)
       VALUES ('pri_1', 'Homeowner', 200000, 'USD', 'hash', ?, ?)`,
    )
    .run(now, now);
  db.sqlite
    .prepare(
      `INSERT INTO organizations (
        id, principal_id, title, description, currency, budget_cap_minor, status,
        auto_close_on_complete, dag_order_json, ttl_seconds, expires_at, created_at, updated_at
      ) VALUES ('org_1', 'pri_1', 'Test Org', '', 'USD', 65000, 'ACTIVE', 1, '[]', 3600, '2026-11-25T16:00:00.000Z', ?, ?)`,
    )
    .run(now, now);
}

describe('@lid/db — 9-Table Schema, Append-Only Ledger & Minor-Unit Accounting', () => {
  it('initializes all 9 required relational tables', () => {
    const db = createLidDatabase(':memory:');
    const tables = db.sqlite
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
      .all() as Array<{ name: string }>;
    const names = tables.map((t) => t.name).sort();
    expect(names).toEqual([...LID_TABLES].sort());
    db.close();
  });

  it('physically blocks UPDATE and DELETE on escrow_ledger and audit_events via DB triggers', () => {
    const db = createLidDatabase(':memory:');
    seedMinimalOrg(db);

    const { entry } = recordLedgerEntry(db, {
      orgId: 'org_1',
      entryType: 'LOCK',
      amountMinor: 65_000,
      currency: 'USD',
      idempotencyKey: 'lock:org_1',
      actorType: 'PRINCIPAL',
      actorId: 'pri_1',
      reason: 'Lock escrow',
    });

    expect(() =>
      db.sqlite.prepare(`UPDATE escrow_ledger SET amount_minor = 1 WHERE id = ?`).run(entry.id),
    ).toThrow(/IMMUTABLE_LEDGER_VIOLATION/);

    expect(() =>
      db.sqlite.prepare(`DELETE FROM escrow_ledger WHERE id = ?`).run(entry.id),
    ).toThrow(/IMMUTABLE_LEDGER_VIOLATION/);

    const aud = appendAuditEvent(db, {
      orgId: 'org_1',
      actorType: 'PRINCIPAL',
      actorId: 'pri_1',
      eventType: 'TEST_EVENT',
    });

    expect(() =>
      db.sqlite.prepare(`UPDATE audit_events SET event_type = 'TAMPERED' WHERE id = ?`).run(aud.id),
    ).toThrow(/IMMUTABLE_AUDIT_VIOLATION/);

    expect(() =>
      db.sqlite.prepare(`DELETE FROM audit_events WHERE id = ?`).run(aud.id),
    ).toThrow(/IMMUTABLE_AUDIT_VIOLATION/);

    db.close();
  });

  it('enforces idempotency_key deduplication and exact integer conservation across LOCK/RELEASE/HOLDBACK/DISPUTE_HOLD/REFUND', () => {
    const db = createLidDatabase(':memory:');
    seedMinimalOrg(db);

    const lock1 = recordLedgerEntry(db, {
      orgId: 'org_1',
      entryType: 'LOCK',
      amountMinor: 65_000,
      currency: 'USD',
      idempotencyKey: 'k-lock',
      actorType: 'PRINCIPAL',
      actorId: 'pri_1',
      reason: 'Lock cap',
    });
    // Exact replay returns same entry idempotently
    const lockReplay = recordLedgerEntry(db, {
      orgId: 'org_1',
      entryType: 'LOCK',
      amountMinor: 65_000,
      currency: 'USD',
      idempotencyKey: 'k-lock',
      actorType: 'PRINCIPAL',
      actorId: 'pri_1',
      reason: 'Lock cap',
    });
    expect(lockReplay.replayed).toBe(true);
    expect(lockReplay.entry.id).toBe(lock1.entry.id);

    // Mutated payload with same idempotency_key throws 409 conflict
    expect(() =>
      recordLedgerEntry(db, {
        orgId: 'org_1',
        entryType: 'LOCK',
        amountMinor: 10_000,
        currency: 'USD',
        idempotencyKey: 'k-lock',
        actorType: 'PRINCIPAL',
        actorId: 'pri_1',
        reason: 'Tampered replay',
      }),
    ).toThrow(/already used with different ledger parameters/);

    // Release 36,000 + Holdback 9,000 + Dispute 9,000 against holdback + Refund remaining 20,000
    recordLedgerEntry(db, {
      orgId: 'org_1',
      entryType: 'RELEASE',
      amountMinor: 36_000,
      currency: 'USD',
      idempotencyKey: 'k-rel-1',
      actorType: 'PRINCIPAL',
      actorId: 'pri_1',
      reason: 'Plumber immediate payout',
    });

    const hb = recordLedgerEntry(db, {
      orgId: 'org_1',
      entryType: 'HOLDBACK',
      amountMinor: 9_000,
      currency: 'USD',
      idempotencyKey: 'k-hb-1',
      actorType: 'PRINCIPAL',
      actorId: 'pri_1',
      reason: '20% holdback',
      holdbackReleaseAt: '2026-11-25T16:00:00.000Z',
    });

    recordLedgerEntry(db, {
      orgId: 'org_1',
      entryType: 'DISPUTE_HOLD',
      amountMinor: 9_000,
      currency: 'USD',
      idempotencyKey: 'k-disp-1',
      actorType: 'PRINCIPAL',
      actorId: 'pri_1',
      reason: 'Dispute on holdback',
      parentEntryId: hb.entry.id,
    });

    // Cannot over-release beyond available 20,000
    expect(() =>
      recordLedgerEntry(db, {
        orgId: 'org_1',
        entryType: 'RELEASE',
        amountMinor: 20_001,
        currency: 'USD',
        idempotencyKey: 'k-over',
        actorType: 'PRINCIPAL',
        actorId: 'pri_1',
        reason: 'Overdraw attempt',
      }),
    ).toThrow(/available escrow is 20000/);

    recordLedgerEntry(db, {
      orgId: 'org_1',
      entryType: 'REFUND',
      amountMinor: 20_000,
      currency: 'USD',
      idempotencyKey: 'k-ref-1',
      actorType: 'PRINCIPAL',
      actorId: 'pri_1',
      reason: 'Refund unused escrow',
    });

    const balances = getOrgEscrowBalances(db, 'org_1');
    expect(balances.balanced).toBe(true);
    expect(balances.lockedMinor).toBe(65_000);
    expect(balances.releasedMinor).toBe(36_000);
    expect(balances.holdbackHeldMinor).toBe(0);
    expect(balances.disputedMinor).toBe(9_000);
    expect(balances.refundedMinor).toBe(20_000);
    expect(balances.availableEscrowMinor).toBe(0);

    db.close();
  });

  it('persists and re-hydrates all 9 canonical tables across simulated container wipes via PostgresSyncBridge', async () => {
    // 1. Verify PostgreSQL DDL defines all 9 canonical tables + append-only triggers
    for (const table of LID_TABLES) {
      expect(LID_POSTGRES_SCHEMA_SQL).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
    }
    expect(LID_POSTGRES_SCHEMA_SQL).toContain('escrow_ledger_no_mutate');
    expect(LID_POSTGRES_SCHEMA_SQL).toContain('audit_events_no_mutate');

    // 2. Simulate remote PostgreSQL using an independent SQLite instance speaking $1..$N SQL
    const remoteStore = createLidDatabase(':memory:');
    let pgQueryCount = 0;
    const pgPool: PgPoolLike = {
      async connect() {
        return {
          async query<T = Record<string, unknown>>(text: string, values?: unknown[]) {
            pgQueryCount += 1;
            const trimmed = text.trim();
            if (trimmed === LID_POSTGRES_SCHEMA_SQL.trim()) {
              return { rows: [] as T[] };
            }
            if (/^(BEGIN|COMMIT|ROLLBACK)$/i.test(trimmed)) {
              remoteStore.sqlite.exec(trimmed);
              return { rows: [] as T[] };
            }
            const sqliteSql = trimmed.replace(/\$\d+/g, '?');
            if (/^SELECT/i.test(sqliteSql)) {
              const rows = remoteStore.sqlite.prepare(sqliteSql).all(...(values ?? [])) as T[];
              return { rows };
            }
            remoteStore.sqlite.prepare(sqliteSql).run(...(values ?? []));
            return { rows: [] as T[] };
          },
          release() {},
        };
      },
      async end() {
        remoteStore.close();
      },
    };

    // 3. Container #1 boots, seeds live Burst Pipe demo over HTTP (auto-flushing to Postgres!)
    const db1 = createLidDatabase(':memory:');
    const pgSync1 = new PostgresSyncBridge(pgPool);
    await pgSync1.initializeAndHydrate(db1);
    const { app: app1 } = createLidApp({ db: db1, pgSync: pgSync1 });

    const healthRes = await app1.fetch(new Request('http://lid.test/health'));
    const health = (await healthRes.json()) as any;
    expect(health.storage).toEqual({ mode: 'POSTGRES_SYNC', persistent: true });

    const seedRes = await app1.fetch(
      new Request('http://lid.test/v1/maintenance/seed-burst-pipe', { method: 'POST' }),
    );
    expect(seedRes.status).toBe(201);
    const seeded = (await seedRes.json()) as any;
    const orgId = seeded.organization.id as string;
    const principalToken = seeded.principalAuthToken as string;

    // Read-only endpoints calling runMaintenanceSweep() with no expired records must NOT flush to Postgres
    const queriesBeforeReads = pgQueryCount;
    const openRes = await app1.fetch(new Request('http://lid.test/v1/tasks/open'));
    expect(openRes.status).toBe(200);
    const principalRes = await app1.fetch(
      new Request(`http://lid.test/v1/principals/${seeded.principal.id}`),
    );
    expect(principalRes.status).toBe(200);
    expect(pgQueryCount).toBe(queriesBeforeReads);

    // 4. Simulate full Render container wipe: close db1, create fresh empty db2, hydrate from Postgres!
    db1.close();
    const db2 = createLidDatabase(':memory:');
    const pgSync2 = new PostgresSyncBridge(pgPool);
    const { hydratedRows } = await pgSync2.initializeAndHydrate(db2);
    expect(hydratedRows).toBeGreaterThan(10);

    const { app: app2 } = createLidApp({ db: db2, pgSync: pgSync2 });
    const queriesBeforeOrgRead = pgQueryCount;
    const orgRes = await app2.fetch(
      new Request(`http://lid.test/v1/orgs/${orgId}`, {
        headers: { 'x-principal-token': principalToken },
      }),
    );
    expect(orgRes.status).toBe(200);
    expect(pgQueryCount).toBe(queriesBeforeOrgRead);
    const restored = (await orgRes.json()) as any;
    expect(restored.organization.title).toBe('Burst Pipe Fix & Insurance Claim');
    expect(restored.organization.balances.lockedMinor).toBe(65_000);
    expect(restored.organization.balances.releasedMinor).toBe(5_000);
    expect(restored.organization.balances.balanced).toBe(true);
    expect(restored.organization.tasks).toHaveLength(3);

    db2.close();
    await pgSync2.close();
  });
});
