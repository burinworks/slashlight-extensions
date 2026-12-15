// The core functions. HTTP routes and MCP tools are thin wrappers over these.
import {
  type Filament,
  type Job,
  type JobStatus,
  type NextPrint,
  type Preview,
  type Settings,
  type Queue,
  DEFAULT_MATERIAL,
} from '../shared/types.ts';
import * as db from './db.ts';
import { ScrapeError, cacheCover, parseUrl, scrape, variantPage } from './makerworld.ts';
import { computeSchedule, slotsAfterStart } from './scheduler.ts';

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function cleanFilaments(input: unknown): Filament[] {
  if (!Array.isArray(input)) return [];
  return input
    .map((f: any) => ({ material: String(f?.material || DEFAULT_MATERIAL).trim() || DEFAULT_MATERIAL, color: String(f?.color || '').trim() }))
    .filter((f) => f.color);
}

export const publicSettings = (): Settings => db.getSettings();

export function updateSettings(patch: any): Settings {
  const s = db.getSettings();
  if (patch.feederMode === 'single' || patch.feederMode === 'multi') s.feederMode = patch.feederMode;
  if (patch.multiColorMode === 'overwrite' || patch.multiColorMode === 'keep') s.multiColorMode = patch.multiColorMode;
  if (Array.isArray(patch.loaded))
    s.loaded = [0, 1, 2, 3].map((i) => {
      const f = patch.loaded[i];
      return f && String(f.color || '').trim()
        ? { material: String(f.material || DEFAULT_MATERIAL).trim(), color: String(f.color).trim() }
        : null;
    });
  for (const k of ['sleepFrom', 'sleepTo'] as const)
    if (typeof patch[k] === 'string' && /^\d{1,2}:\d{2}$/.test(patch[k])) s[k] = patch[k];
  for (const k of ['gapMin', 'idleToleranceMin'] as const)
    if (Number.isFinite(Number(patch[k])) && patch[k] !== null && patch[k] !== '') s[k] = Math.max(0, Math.round(Number(patch[k])));
  db.saveSettings(s);
  return publicSettings();
}

export const getSchedule = (): Queue => computeSchedule(db.activeJobs(), db.getSettings());

export function nextPrint(): NextPrint {
  const q = getSchedule();
  const job = q.jobs[0] ?? null;
  return {
    job,
    canStartNow: !!job && !q.printing && job.plannedStart <= q.now,
    swaps: job ? job.swaps : [],
  };
}

export const preview = async (url: string): Promise<Preview> => {
  try {
    return await scrape(url);
  } catch (e) {
    throw new HttpError(e instanceof ScrapeError ? 422 : 502, (e as Error).message);
  }
};

export interface AddInput {
  url?: string;
  filaments?: unknown;
  /** Manual fallback when the link cannot be scraped. */
  name?: string;
  durationMin?: number;
}

export async function addJob(input: AddInput): Promise<{ jobs: Job[]; queue: Queue }> {
  const url = String(input.url || '').trim();
  const settings = db.getSettings();
  let filaments = cleanFilaments(input.filaments);
  const manualName = String(input.name || '').trim();
  const manualDur = Math.round(Number(input.durationMin) || 0);

  if (settings.multiColorMode === 'overwrite' && filaments.length !== 1)
    throw new HttpError(400, 'Overwrite mode takes exactly one filament (material + colour).');

  let p: Preview | null = null;
  try {
    p = await scrape(url);
  } catch (e) {
    if (!(manualName && manualDur > 0))
      throw new HttpError(422, `${(e as Error).message} Enter a name and duration to add it by hand.`);
  }

  const jobs: Job[] = [];
  if (p) {
    const cover = await cacheCover(p.coverUrl, db.COVERS_DIR, `${p.designId}-${p.instanceId}`);
    p.plates.forEach((plate, i) => {
      const fils = filaments.length ? filaments : plate.filaments;
      if (!fils.length) throw new HttpError(400, 'Give at least one filament.');
      jobs.push(
        db.insertJob({
          url,
          designId: p.designId,
          instanceId: p.instanceId,
          modelName: manualName || p.modelName,
          variantName: p.variantName,
          plate: i + 1,
          plateTotal: p.plates.length,
          cover,
          durationMin: p.plates.length === 1 && manualDur > 0 ? manualDur : plate.durationMin,
          filaments: fils,
        }),
      );
    });
  } else {
    if (!filaments.length) throw new HttpError(400, 'Give at least one filament.');
    const ids = parseUrl(url);
    jobs.push(
      db.insertJob({
        url,
        designId: ids?.designId ?? null,
        instanceId: ids?.instanceId ?? null,
        modelName: manualName,
        variantName: '',
        plate: 1,
        plateTotal: 1,
        cover: null,
        durationMin: manualDur,
        filaments,
      }),
    );
  }
  return { jobs, queue: getSchedule() };
}

export function editJob(id: number, patch: any): Queue {
  const job = db.getJob(id);
  if (!job) throw new HttpError(404, 'No such job.');
  const out: { durationMin?: number; filaments?: Filament[] } = {};
  if (patch.durationMin !== undefined) {
    const d = Math.round(Number(patch.durationMin));
    if (!(d > 0)) throw new HttpError(400, 'Duration must be a positive number of minutes.');
    out.durationMin = d;
  }
  if (patch.filaments !== undefined) {
    const f = cleanFilaments(patch.filaments);
    if (!f.length) throw new HttpError(400, 'Give at least one filament.');
    out.filaments = f;
  }
  db.updateJob(id, out);
  return getSchedule();
}

export function setJobStatus(id: number, status: JobStatus): Queue {
  const job = db.getJob(id);
  if (!job) throw new HttpError(404, 'No such job.');
  if (!['queued', 'printing', 'done', 'cancelled'].includes(status)) throw new HttpError(400, 'Unknown status.');
  if (status === 'printing') {
    const q = getSchedule();
    if (q.printing && q.printing.id !== id) throw new HttpError(409, `"${q.printing.modelName}" is still printing. Mark it done first.`);
    if (job.status === 'queued') {
      // Starting a print means its swaps were done: remember what is loaded now.
      const s = db.getSettings();
      s.loaded = slotsAfterStart(q, id, s);
      db.saveSettings(s);
    }
    db.setStatus(id, 'printing', Date.now());
  } else {
    db.setStatus(id, status, status === 'queued' ? null : job.startedAt);
  }
  return getSchedule();
}

export function removeJob(id: number): Queue {
  if (!db.getJob(id)) throw new HttpError(404, 'No such job.');
  db.deleteJob(id);
  return getSchedule();
}

/** The MakerWorld page of the chosen variant; its own button opens Bambu Studio. */
export function openLink(id: number): string {
  const job = db.getJob(id);
  if (!job) throw new HttpError(404, 'No such job.');
  return job.designId ? variantPage(job.designId, job.instanceId) : job.url;
}
