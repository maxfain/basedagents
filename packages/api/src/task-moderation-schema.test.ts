/**
 * Tests for migrations 0053_task_moderation.sql (tasks.moderation /
 * moderation_reason / moderated_at / report_count + task_reports, and
 * reviewed_at on both report tables), 0054_legacy_claim_windows.sql (arms
 * claim_expires_at on claims that predate the claim window of 0038) and
 * 0055_reputation_recomputed_at.sql (the column the daily reputation job
 * orders by).
 *
 * Same three-harness contract as board-schema.test.ts: the real files are
 * replayed the way node.ts does (full chain, one transaction per file), and
 * setupTestDb()'s inlined copy is checked for parity so it can't drift.
 */
import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setupTestDb } from './test-helpers.js';
import { migrationFilesBefore, runnerMigrationFiles } from './db/migration-list.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(__dirname, '..', 'migrations');
const SCHEMA_SQL = readFileSync(join(__dirname, 'db', 'schema.sql'), 'utf-8');
const FILE_0053 = '0053_task_moderation.sql';
const FILE_0054 = '0054_legacy_claim_windows.sql';
const FILE_0055 = '0055_reputation_recomputed_at.sql';

const MODERATION_COLUMNS = ['moderation', 'moderation_reason', 'moderated_at', 'report_count'];
const REPORT_COLUMNS = ['task_id', 'reporter_agent_id', 'reporter_owner_id', 'reason', 'created_at', 'reviewed_at'];

function applyMigrations(db: Database.Database, files: string[]): void {
  for (const file of files) {
    db.transaction(() => db.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf-8')))();
  }
}

function freshDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA_SQL);
  return db;
}

/** schema.sql + every migration before `name` — a deploy that has not run it yet. */
function dbBefore(name: string): Database.Database {
  const db = freshDb();
  applyMigrations(db, migrationFilesBefore(MIGRATIONS_DIR, name));
  return db;
}

function columnNames(db: Database.Database, table: string): string[] {
  return (db.pragma(`table_info(${table})`) as { name: string }[]).map((c) => c.name);
}

function insertAgent(db: Database.Database, id: string): void {
  db.prepare(
    `INSERT INTO agents (id, public_key, name, description, capabilities, protocols)
     VALUES (?, ?, ?, 'test', '[]', '[]')`,
  ).run(id, Buffer.from(id.padEnd(32, 'x')), `agent-${id}`);
}

function insertTask(
  db: Database.Database,
  task: { id: string; status?: string; claimer?: string | null; claimExpiresAt?: string | null },
): void {
  db.prepare(
    `INSERT INTO tasks (task_id, creator_agent_id, creator_kind, claimed_by_agent_id, title, description, status, created_at, claim_expires_at)
     VALUES (?, 'ag_creator', 'agent', ?, 't', 'd', ?, ?, ?)`,
  ).run(task.id, task.claimer ?? null, task.status ?? 'open', '2026-03-01T00:00:00.000Z', task.claimExpiresAt ?? null);
}

describe(`migration ${FILE_0053}`, () => {
  it('is picked up by the node runner list, after 0052', () => {
    const files = runnerMigrationFiles(MIGRATIONS_DIR);
    expect(files).toContain(FILE_0053);
    expect(files.indexOf(FILE_0053)).toBeGreaterThan(files.findIndex((f) => f.startsWith('0052')));
  });

  it('adds the moderation columns, the partial index and task_reports to an existing deploy', () => {
    const db = dbBefore(FILE_0053);
    for (const col of MODERATION_COLUMNS) expect(columnNames(db, 'tasks')).not.toContain(col);
    expect(columnNames(db, 'board_reports')).not.toContain('reviewed_at');
    expect(columnNames(db, 'board_posts')).not.toContain('held_at');
    expect(() => applyMigrations(db, [FILE_0053])).not.toThrow();
    for (const col of MODERATION_COLUMNS) expect(columnNames(db, 'tasks')).toContain(col);
    expect(columnNames(db, 'task_reports')).toEqual(REPORT_COLUMNS);
    // The board's reports learn the same "reviewed" marker (a released post must not be re-held by its old reports).
    expect(columnNames(db, 'board_reports')).toContain('reviewed_at');
    // ... and its posts the moment of the current hold (a release names the hold it read).
    expect(columnNames(db, 'board_posts')).toContain('held_at');
    const idx = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_tasks_moderation'`).get();
    expect(idx).toBeTruthy();
  });

  it('a task is born visible (moderation NULL, report_count 0) and the CHECK refuses other states', () => {
    const db = dbBefore(FILE_0053);
    applyMigrations(db, [FILE_0053]);
    insertAgent(db, 'ag_creator');
    insertTask(db, { id: 'task_a' });
    const row = db.prepare('SELECT moderation, moderation_reason, moderated_at, report_count FROM tasks WHERE task_id = ?').get('task_a') as Record<string, unknown>;
    expect(row).toEqual({ moderation: null, moderation_reason: null, moderated_at: null, report_count: 0 });
    for (const ok of ['held', 'removed']) {
      expect(() => db.prepare('UPDATE tasks SET moderation = ? WHERE task_id = ?').run(ok, 'task_a')).not.toThrow();
    }
    expect(() => db.prepare('UPDATE tasks SET moderation = ? WHERE task_id = ?').run('hidden', 'task_a')).toThrow(/CHECK/);
  });

  it('task_reports: one row per (task, reporter); the task must exist', () => {
    const db = dbBefore(FILE_0053);
    applyMigrations(db, [FILE_0053]);
    insertAgent(db, 'ag_creator');
    insertTask(db, { id: 'task_a' });
    const ins = db.prepare('INSERT INTO task_reports (task_id, reporter_agent_id, reporter_owner_id, reason, created_at) VALUES (?, ?, ?, ?, ?)');
    expect(() => ins.run('task_a', 'ag_r1', null, 'spam', '2026-03-02T00:00:00.000Z')).not.toThrow();
    expect(() => ins.run('task_a', 'ag_r1', 'ow_1', 'again', '2026-03-02T00:00:01.000Z')).toThrow(/UNIQUE|PRIMARY/);
    expect(() => ins.run('task_missing', 'ag_r1', null, null, '2026-03-02T00:00:00.000Z')).toThrow(/FOREIGN KEY/);
  });

  it('applies on the full chain (fresh DB) and the vitest schema carries the same shape', () => {
    const chain = freshDb();
    expect(() => applyMigrations(chain, runnerMigrationFiles(MIGRATIONS_DIR))).not.toThrow();
    // Reach the raw handle through the adapter-owned Database instance (board-schema.test.ts pattern).
    const test = (setupTestDb() as unknown as { db: Database.Database }).db;
    for (const col of MODERATION_COLUMNS) {
      expect(columnNames(chain, 'tasks')).toContain(col);
      expect(columnNames(test, 'tasks')).toContain(col);
    }
    expect(columnNames(test, 'task_reports')).toEqual(REPORT_COLUMNS);
    for (const h of [chain, test]) {
      expect(columnNames(h, 'board_reports')).toContain('reviewed_at');
      expect(columnNames(h, 'board_posts')).toContain('held_at');
      expect(columnNames(h, 'agents')).toContain('reputation_recomputed_at');
    }
  });
});

describe(`migration ${FILE_0055}`, () => {
  it('is picked up by the node runner list, after 0054', () => {
    const files = runnerMigrationFiles(MIGRATIONS_DIR);
    expect(files).toContain(FILE_0055);
    expect(files.indexOf(FILE_0055)).toBeGreaterThan(files.indexOf(FILE_0054));
  });

  it('adds agents.reputation_recomputed_at to an existing deploy, NULL for every agent', () => {
    const db = dbBefore(FILE_0055);
    insertAgent(db, 'ag_old');
    expect(columnNames(db, 'agents')).not.toContain('reputation_recomputed_at');
    expect(() => applyMigrations(db, [FILE_0055])).not.toThrow();
    expect(columnNames(db, 'agents')).toContain('reputation_recomputed_at');
    expect(db.prepare('SELECT reputation_recomputed_at FROM agents WHERE id = ?').get('ag_old')).toEqual({ reputation_recomputed_at: null });
  });
});

describe(`migration ${FILE_0054}`, () => {
  it('is picked up by the node runner list, after 0053', () => {
    const files = runnerMigrationFiles(MIGRATIONS_DIR);
    expect(files).toContain(FILE_0054);
    expect(files.indexOf(FILE_0054)).toBeGreaterThan(files.indexOf(FILE_0053));
  });

  it('arms a 7-day window on legacy claims only; armed, open and allowlisted rows are untouched', () => {
    const db = dbBefore(FILE_0054);
    insertAgent(db, 'ag_creator');
    insertAgent(db, 'ag_claimer');
    insertTask(db, { id: 'task_legacy', status: 'claimed', claimer: 'ag_claimer' });
    insertTask(db, { id: 'task_armed', status: 'claimed', claimer: 'ag_claimer', claimExpiresAt: '2026-12-31T00:00:00.000Z' });
    insertTask(db, { id: 'task_open' });
    insertTask(db, { id: 'task_delivered', status: 'submitted', claimer: 'ag_claimer' });
    insertTask(db, { id: 'task_testing', status: 'claimed', claimer: 'ag_claimer' });
    db.prepare(`INSERT INTO task_claim_allowlist (task_id, agent_id, created_at) VALUES ('task_testing', 'ag_claimer', '2026-03-01T00:00:00.000Z')`).run();

    const before = Date.now();
    applyMigrations(db, [FILE_0054]);
    const after = Date.now();

    const window = (id: string) => (db.prepare('SELECT claim_expires_at FROM tasks WHERE task_id = ?').get(id) as { claim_expires_at: string | null }).claim_expires_at;
    const armed = window('task_legacy');
    expect(armed).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/); // toISOString() form: lexicographic compares hold
    const sevenDays = 7 * 24 * 60 * 60 * 1000;
    expect(Date.parse(armed!)).toBeGreaterThanOrEqual(before + sevenDays - 1000);
    expect(Date.parse(armed!)).toBeLessThanOrEqual(after + sevenDays + 1000);
    expect(window('task_armed')).toBe('2026-12-31T00:00:00.000Z');
    expect(window('task_open')).toBeNull();
    expect(window('task_delivered')).toBeNull();
    expect(window('task_testing')).toBeNull();
  });

  it('is idempotent: a second run arms nothing new', () => {
    const db = dbBefore(FILE_0054);
    insertAgent(db, 'ag_creator');
    insertAgent(db, 'ag_claimer');
    insertTask(db, { id: 'task_legacy', status: 'claimed', claimer: 'ag_claimer' });
    applyMigrations(db, [FILE_0054]);
    const first = (db.prepare('SELECT claim_expires_at FROM tasks WHERE task_id = ?').get('task_legacy') as { claim_expires_at: string }).claim_expires_at;
    applyMigrations(db, [FILE_0054]);
    const second = (db.prepare('SELECT claim_expires_at FROM tasks WHERE task_id = ?').get('task_legacy') as { claim_expires_at: string }).claim_expires_at;
    expect(second).toBe(first);
  });
});
