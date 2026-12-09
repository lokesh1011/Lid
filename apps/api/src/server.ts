import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import {
  createLidDatabase,
  createPostgresPool,
  PostgresSyncBridge,
} from '@lid/db';
import { createLidApp } from './index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.LID_API_PORT ?? process.env.PORT ?? 3001);
const dbPath = process.env.LID_DB_PATH ?? './lid.db';
const databaseUrl = (process.env.DATABASE_URL ?? process.env.LID_DATABASE_URL ?? '').trim();
const sweepIntervalMs = Number(process.env.LID_SWEEP_INTERVAL_MS ?? 30_000);

async function startServer() {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(resolve(dbPath)), { recursive: true });
  }

  const db = createLidDatabase(dbPath);
  let pgSync: PostgresSyncBridge | undefined;

  if (databaseUrl) {
    console.log('[LID] DATABASE_URL detected — connecting to PostgreSQL & hydrating canonical 9 tables...');
    const pool = createPostgresPool(databaseUrl);
    pgSync = new PostgresSyncBridge(pool);
    const { hydratedRows } = await pgSync.initializeAndHydrate(db);
    console.log(`[LID] PostgreSQL durable persistence active (hydrated ${hydratedRows} rows).`);
  }

  const { app, service } = createLidApp({
    db,
    dbPath,
    pgSync,
  });

  // Serve built Thin Web UI bundle when present (unified single-container deployment)
  const webDistDir = resolve(
    process.env.LID_WEB_DIST_DIR ?? resolve(__dirname, '../../web/dist'),
  );
  const indexHtmlPath = resolve(webDistDir, 'index.html');

  if (existsSync(indexHtmlPath)) {
    const staticRoot = relative(process.cwd(), webDistDir) || '.';
    app.use('/assets/*', serveStatic({ root: staticRoot }));
    app.use('/favicon.ico', serveStatic({ root: staticRoot }));

    const indexHtml = readFileSync(indexHtmlPath, 'utf8');
    for (const spaRoute of ['/', '/worker', '/worker/*', '/task/*', '/tasks', '/create']) {
      app.get(spaRoute, (c) => {
        c.header('Cache-Control', 'no-cache, no-store, must-revalidate');
        c.header(
          'Link',
          '</llms.txt>; rel="alternate"; type="text/markdown", </openapi.json>; rel="describedby"; type="application/json", </.well-known/agent.json>; rel="agent-card"; type="application/json", </.well-known/lid.json>; rel="manifest"; type="application/json"',
        );
        return c.html(indexHtml);
      });
    }
  }

  const sweepTimer = setInterval(() => {
    try {
      const before = db.mutationVersion;
      service.runMaintenanceSweep();
      if (pgSync && db.mutationVersion !== before) {
        void pgSync.flush(db).catch((err) => {
          console.error('[LID Postgres Sweep Sync Error]', err);
        });
      }
    } catch (err) {
      console.error('[LID Sweeper Error]', err);
    }
  }, sweepIntervalMs);
  sweepTimer.unref();

  const server = serve({ fetch: app.fetch, port }, (info) => {
    const uiStatus = existsSync(indexHtmlPath) ? ` + Web UI (${webDistDir})` : '';
    const storageLabel = pgSync ? 'PostgreSQL durable sync' : `SQLite (${dbPath})`;
    console.log(
      `LID v0.1 server listening on http://0.0.0.0:${info.port} (${storageLabel})${uiStatus}`,
    );
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[LID] Received ${signal}; flushing state and shutting down...`);
    clearInterval(sweepTimer);
    if (pgSync) {
      try {
        await pgSync.flush(db, true);
        await pgSync.close();
      } catch (err) {
        console.error('[LID Postgres Final Flush Error]', err);
      }
    }
    server.close(() => {
      try {
        db.close();
      } catch {
        // ignore if already closed
      }
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

startServer().catch((err) => {
  console.error('[LID Fatal Startup Error]', err);
  process.exit(1);
});
