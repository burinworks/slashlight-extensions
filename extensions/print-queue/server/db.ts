import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Filament, Job, JobStatus, Settings } from '../shared/types.ts';

export const DATA_DIR = process.env.PRINT_QUEUE_DATA ?? path.resolve(import.meta.dirname, '..', 'data');
export const COVERS_DIR = path.join(DATA_DIR, 'covers');
mkdirSync(COVERS_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'print-queue.db'));
db.exec(`
  CREATE TABLE IF NOT EXISTS jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    url TEXT NOT NULL,
    design_id TEXT,
    instance_id TEXT,
    model_name TEXT NOT NULL,
    variant_name TEXT NOT NULL DEFAULT '',
    plate INTEGER NOT NULL DEFAULT 1,
    plate_total INTEGER NOT NULL DEFAULT 1,
    cover TEXT,
    duration_min INTEGER NOT NULL,
    filaments TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    started_at INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`);

const DEFAULTS: Settings = {
  feederMode: 'single',
  multiColorMode: 'overwrite',
  loaded: [null, null, null, null],
  sleepFrom: '00:00',
  sleepTo: '08:00',
  gapMin: 15,
  idleToleranceMin: 60,
};

export function getSettings(): Settings {
  const row = db.prepare('SELECT value FROM kv WHERE key = ?').get('settings') as { value: string } | undefined;
  const stored = row ? JSON.parse(row.value) : {};
  // Copy known keys only, so anything an older version stored (e.g. an account token) is dropped.
  const s = { ...DEFAULTS };
  for (const k of Object.keys(DEFAULTS) as (keyof Settings)[]) if (stored[k] !== undefined) (s as any)[k] = stored[k];
  s.loaded = [0, 1, 2, 3].map((i) => s.loaded?.[i] ?? null);
  return s;
}

export function saveSettings(s: Settings) {
  db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
    'settings',
    JSON.stringify(s),
  );
}

// Rewrite once at startup: erases keys that are no longer part of the settings.
saveSettings(getSettings());

const toJob = (r: any): Job => ({
  id: r.id,
  url: r.url,
  designId: r.design_id,
  instanceId: r.instance_id,
  modelName: r.model_name,
  variantName: r.variant_name,
  plate: r.plate,
  plateTotal: r.plate_total,
  cover: r.cover,
  durationMin: r.duration_min,
  filaments: JSON.parse(r.filaments),
  status: r.status,
  startedAt: r.started_at,
  createdAt: r.created_at,
});

export const activeJobs = (): Job[] =>
  db.prepare("SELECT * FROM jobs WHERE status IN ('queued', 'printing') ORDER BY created_at, id").all().map(toJob);

export const getJob = (id: number): Job | null => {
  const r = db.prepare('SELECT * FROM jobs WHERE id = ?').get(id);
  return r ? toJob(r) : null;
};

export function insertJob(j: Omit<Job, 'id' | 'status' | 'startedAt' | 'createdAt'>): Job {
  const res = db
    .prepare(
      `INSERT INTO jobs (url, design_id, instance_id, model_name, variant_name, plate, plate_total, cover, duration_min, filaments, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      j.url,
      j.designId,
      j.instanceId,
      j.modelName,
      j.variantName,
      j.plate,
      j.plateTotal,
      j.cover,
      j.durationMin,
      JSON.stringify(j.filaments),
      Date.now(),
    );
  return getJob(Number(res.lastInsertRowid))!;
}

export function updateJob(id: number, patch: { durationMin?: number; filaments?: Filament[] }) {
  if (patch.durationMin !== undefined) db.prepare('UPDATE jobs SET duration_min = ? WHERE id = ?').run(patch.durationMin, id);
  if (patch.filaments !== undefined)
    db.prepare('UPDATE jobs SET filaments = ? WHERE id = ?').run(JSON.stringify(patch.filaments), id);
}

export function setStatus(id: number, status: JobStatus, startedAt: number | null) {
  db.prepare('UPDATE jobs SET status = ?, started_at = ? WHERE id = ?').run(status, startedAt, id);
}

export const deleteJob = (id: number) => db.prepare('DELETE FROM jobs WHERE id = ?').run(id);
