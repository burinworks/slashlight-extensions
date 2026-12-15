import {
  type Filament,
  type Job,
  type Queue,
  type ScheduledJob,
  type Settings,
  type Swap,
  filamentKey,
  slotCount,
} from '../shared/types.ts';

const MIN = 60_000;
const EXHAUSTIVE_MAX = 8;

interface Win {
  start: number;
  end: number;
}

interface Ctx {
  windows: Win[];
  tol: number; // ms
  gap: number; // ms
  awakeLen: number; // ms
  n: number;
  now: number;
}

interface Prepared {
  job: Job;
  dur: number; // ms
  fils: Filament[]; // unique
  keys: string[];
}

interface Sim {
  score: number;
  items: ScheduledJob[];
  slots: (Filament | null)[];
}

const parseHM = (s: string) => {
  const [h, m] = s.split(':').map(Number);
  return ((h || 0) * 60 + (m || 0)) % 1440;
};

function buildCtx(settings: Settings, now: number): Ctx {
  const from = parseHM(settings.sleepFrom);
  const to = parseHM(settings.sleepTo);
  const len = (to - from + 1440) % 1440;
  const windows: Win[] = [];
  if (len > 0) {
    const d = new Date(now);
    for (let off = -2; off < 60; off++) {
      const start = new Date(d.getFullYear(), d.getMonth(), d.getDate() + off, 0, from).getTime();
      windows.push({ start, end: start + len * MIN });
    }
  }
  return {
    windows,
    tol: Math.min(Math.max(settings.idleToleranceMin, 0), len) * MIN,
    gap: Math.max(settings.gapMin, 0) * MIN,
    awakeLen: (1440 - len) * MIN,
    n: slotCount(settings),
    now,
  };
}

/** Sleep window containing ts. strict: ts exactly at the window start does not count. */
function winAt(ctx: Ctx, ts: number, strict = false): Win | null {
  for (const w of ctx.windows) {
    if (w.start > ts) return null;
    if (ts < w.end && (strict ? ts > w.start : true)) return w;
  }
  return null;
}

function nextWin(ctx: Ctx, ts: number): Win | null {
  for (const w of ctx.windows) if (w.start >= ts) return w;
  return null;
}

/** Earliest legal start >= earliest (rules 2 and 3). */
function findStart(ctx: Ctx, earliest: number, dur: number, wholeAwake: boolean) {
  let s = earliest;
  for (let i = 0; i < 40; i++) {
    const w = winAt(ctx, s);
    if (w) {
      s = w.end; // rule 3: nobody is awake to start it
      continue;
    }
    const e = s + dur;
    if (wholeAwake) {
      const nw = nextWin(ctx, s);
      if (!nw || e <= nw.start) return { start: s, ok: true };
      if (dur > ctx.awakeLen) return { start: s, ok: false };
      s = nw.end;
      continue;
    }
    const we = winAt(ctx, e, true);
    if (we && e < we.end - ctx.tol) {
      s = we.end - ctx.tol - dur; // delay so it ends within tolerance of wake-up
      continue;
    }
    return { start: s, ok: true };
  }
  return { start: s, ok: false };
}

function prepare(job: Job): Prepared {
  const seen = new Set<string>();
  const fils: Filament[] = [];
  for (const f of job.filaments) {
    const k = filamentKey(f);
    if (!seen.has(k)) {
      seen.add(k);
      fils.push(f);
    }
  }
  return { job, dur: Math.max(job.durationMin, 1) * MIN, fils, keys: fils.map(filamentKey) };
}

/**
 * Walk the timeline for one order. Score = swaps × 1000 + idle minutes.
 * Stops early (returns Infinity) once the score reaches `bound`.
 */
function simulate(
  ctx: Ctx,
  order: Prepared[],
  t0: number,
  slots0: (Filament | null)[],
  detail: boolean,
  bound = Infinity,
  limit = order.length,
): Sim {
  const slots = slots0.slice(0, ctx.n);
  while (slots.length < ctx.n) slots.push(null);
  const slotKeys = slots.map((f) => (f ? filamentKey(f) : null));
  const items: ScheduledJob[] = [];
  let t = t0;
  let score = 0;

  for (let i = 0; i < limit; i++) {
    const p = order[i];
    const before = Math.min(p.fils.length, ctx.n);
    const duringCount = p.fils.length - before;
    const { start, ok } = findStart(ctx, t, p.dur, duringCount > 0);
    const end = start + p.dur;
    const swaps: Swap[] = [];
    const swapTime = Math.max(ctx.now, Math.min(start, Math.max(t - ctx.gap, start - ctx.gap)));

    for (let k = 0; k < before; k++) {
      const key = p.keys[k];
      if (slotKeys.includes(key)) continue;
      // Pick the slot to replace: empty first, else the filament needed furthest in the future.
      let best = -1;
      let bestNext = -1;
      for (let s = 0; s < ctx.n; s++) {
        const sk = slotKeys[s];
        if (sk !== null && p.keys.slice(0, before).includes(sk)) continue;
        let next = Infinity;
        if (sk === null) next = Infinity;
        else {
          for (let j = i + 1; j < order.length; j++) {
            if (order[j].keys.includes(sk)) {
              next = j;
              break;
            }
          }
        }
        const rank = sk === null ? Number.MAX_VALUE : next;
        if (rank > bestNext) {
          bestNext = rank;
          best = s;
        }
      }
      if (best < 0) best = 0;
      if (detail)
        swaps.push({ jobId: p.job.id, time: swapTime, slot: best + 1, from: slots[best], to: p.fils[k], during: false });
      slots[best] = p.fils[k];
      slotKeys[best] = key;
      score += 1000;
    }
    for (let k = 0; k < duringCount; k++) {
      const s = k % ctx.n;
      const f = p.fils[before + k];
      if (detail) swaps.push({ jobId: p.job.id, time: start, slot: s + 1, from: slots[s], to: f, during: true });
      slots[s] = f;
      slotKeys[s] = p.keys[before + k];
      score += 1000;
    }

    score += (start - t) / MIN;
    if (!ok) score += 1e7;
    if (score >= bound) return { score: Infinity, items, slots };

    if (detail) {
      const nw = nextWin(ctx, start);
      items.push({
        ...p.job,
        plannedStart: start,
        plannedEnd: end,
        overnight: !!nw && end > nw.start,
        swapDuringPrint: duringCount > 0,
        warning: ok ? null : 'No legal time slot: this print needs attention longer than the waking day.',
        swaps,
      });
    }
    t = end + ctx.gap;
  }
  return { score, items, slots };
}

function bestOrder(ctx: Ctx, jobs: Prepared[], t0: number, slots: (Filament | null)[]): Prepared[] {
  if (jobs.length <= 1) return jobs;

  if (jobs.length <= EXHAUSTIVE_MAX) {
    // Lexicographic permutations + strict "<" keep insertion order as the final tie-breaker.
    let best = jobs;
    let bestScore = Infinity;
    const cur: Prepared[] = [];
    const used = new Array(jobs.length).fill(false);
    const rec = () => {
      if (cur.length === jobs.length) {
        const { score } = simulate(ctx, cur, t0, slots, false, bestScore);
        if (score < bestScore) {
          bestScore = score;
          best = cur.slice();
        }
        return;
      }
      for (let i = 0; i < jobs.length; i++) {
        if (used[i]) continue;
        used[i] = true;
        cur.push(jobs[i]);
        rec();
        cur.pop();
        used[i] = false;
      }
    };
    rec();
    return best;
  }

  // Greedy: at each position take the job that is cheapest to run next…
  let order = jobs.slice();
  for (let pos = 0; pos < order.length - 1; pos++) {
    let bestIdx = pos;
    let bestScore = Infinity;
    for (let c = pos; c < order.length; c++) {
      const trial = order.slice();
      const [x] = trial.splice(c, 1);
      trial.splice(pos, 0, x);
      const { score } = simulate(ctx, trial, t0, slots, false, Infinity, pos + 1);
      if (score < bestScore) {
        bestScore = score;
        bestIdx = c;
      }
    }
    const [x] = order.splice(bestIdx, 1);
    order.splice(pos, 0, x);
  }
  // …then pairwise-swap improvement.
  let bestScore = simulate(ctx, order, t0, slots, false).score;
  for (let pass = 0; pass < 20; pass++) {
    let improved = false;
    for (let a = 0; a < order.length - 1; a++) {
      for (let b = a + 1; b < order.length; b++) {
        const trial = order.slice();
        [trial[a], trial[b]] = [trial[b], trial[a]];
        const { score } = simulate(ctx, trial, t0, slots, false, bestScore);
        if (score < bestScore) {
          bestScore = score;
          order = trial;
          improved = true;
        }
      }
    }
    if (!improved) break;
  }
  return order;
}

export function computeSchedule(allJobs: Job[], settings: Settings, nowMs = Date.now()): Queue {
  const now = Math.ceil(nowMs / MIN) * MIN;
  const ctx = buildCtx(settings, now);
  const printingJob = allJobs.find((j) => j.status === 'printing') ?? null;
  const queued = allJobs
    .filter((j) => j.status === 'queued')
    .sort((a, b) => a.createdAt - b.createdAt || a.id - b.id)
    .map(prepare);

  let t0 = now;
  let printing: Queue['printing'] = null;
  if (printingJob) {
    const endsAt = (printingJob.startedAt ?? now) + printingJob.durationMin * MIN;
    printing = { ...printingJob, endsAt };
    t0 = Math.max(now, endsAt + ctx.gap);
  }

  const order = bestOrder(ctx, queued, t0, settings.loaded);
  const { items } = simulate(ctx, order, t0, settings.loaded, true);
  const first = items[0];
  return {
    now,
    printing,
    jobs: items,
    swaps: items.flatMap((i) => i.swaps),
    waitUntil: !printing && first && first.plannedStart > now ? first.plannedStart : null,
  };
}

/** Slot contents right after `jobId` starts now (its before-print swaps done). */
export function slotsAfterStart(queue: Queue, jobId: number, settings: Settings, nowMs = Date.now()) {
  const ctx = buildCtx(settings, nowMs);
  const target = queue.jobs.find((j) => j.id === jobId);
  if (!target) return settings.loaded;
  const order = [target, ...queue.jobs.filter((j) => j.id !== jobId)].map(prepare);
  const { slots } = simulate(ctx, order, nowMs, settings.loaded, false, Infinity, 1);
  const loaded = settings.loaded.slice();
  slots.forEach((f, i) => (loaded[i] = f));
  return loaded;
}
