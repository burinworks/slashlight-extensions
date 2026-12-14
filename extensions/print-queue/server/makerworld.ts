// MakerWorld access (public data only, no account needed). Unofficial API: keep everything that touches it in this file.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Filament, Preview } from '../shared/types.ts';

const BASE = 'https://api.bambulab.com/v1';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) print-queue';

export class ScrapeError extends Error {}

export function parseUrl(url: string): { designId: string; instanceId: string | null } | null {
  const design = /makerworld\.com\/(?:[a-z-]+\/)?models\/(\d+)/i.exec(url);
  if (!design) return null;
  const inst = /profileId-(\d+)/i.exec(url);
  return { designId: design[1], instanceId: inst ? inst[1] : null };
}

async function getJson(pathname: string): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = { 'User-Agent': UA, Accept: 'application/json' };
  const res = await fetch(BASE + pathname, { headers, signal: AbortSignal.timeout(15_000) });
  let body: any = null;
  try {
    body = await res.json();
  } catch {
    /* non-JSON body */
  }
  return { status: res.status, body };
}

// One small function per field, so a renamed field is a one-line fix.
const modelName = (d: any): string => d.title || 'Untitled model';
const pickInstance = (d: any, instanceId: string | null): any => {
  const list: any[] = d.instances ?? [];
  return (
    (instanceId && list.find((i) => String(i.id) === instanceId)) ||
    list.find((i) => i.isDefault) ||
    list[0] ||
    null
  );
};
const variantName = (i: any): string => i?.title || '';
const coverUrl = (d: any, i: any): string | null => i?.cover || d.coverUrl || null;
const toFilaments = (list: any): Filament[] =>
  (Array.isArray(list) ? list : [])
    .filter((f) => f && (f.type || f.color))
    .map((f) => ({ material: f.type || 'PLA', color: String(f.color || '').toUpperCase() }));
const plates = (i: any): Preview['plates'] => {
  const raw: any[] = i?.extention?.modelInfo?.plates ?? [];
  const out = raw
    .filter((p) => Number(p.prediction) > 0)
    .map((p) => ({ durationMin: Math.ceil(Number(p.prediction) / 60), filaments: toFilaments(p.filaments) }));
  if (out.length) return out;
  const total = Number(i?.prediction) || 0;
  return [{ durationMin: Math.max(1, Math.ceil(total / 60)), filaments: toFilaments(i?.instanceFilaments) }];
};

export async function scrape(url: string): Promise<Preview> {
  const ids = parseUrl(url);
  if (!ids) throw new ScrapeError('Not a MakerWorld model link.');
  let r: { status: number; body: any };
  try {
    r = await getJson(`/design-service/design/${ids.designId}`);
  } catch (e) {
    throw new ScrapeError(`MakerWorld is unreachable (${(e as Error).message}).`);
  }
  if (r.status !== 200 || !r.body?.id) throw new ScrapeError(`MakerWorld did not return this model (HTTP ${r.status}).`);
  const inst = pickInstance(r.body, ids.instanceId);
  if (!inst) throw new ScrapeError('This model has no print profiles.');
  return {
    designId: ids.designId,
    instanceId: String(inst.id),
    modelName: modelName(r.body),
    variantName: variantName(inst),
    coverUrl: coverUrl(r.body, inst),
    plates: plates(inst),
  };
}

/** Download the cover once and serve it locally instead of hot-linking the CDN. */
export async function cacheCover(remote: string | null, dir: string, name: string): Promise<string | null> {
  if (!remote) return null;
  try {
    const res = await fetch(remote, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return null;
    const ext = (/\.(jpe?g|png|webp|gif)(?:\?|$)/i.exec(remote)?.[1] ?? 'jpg').toLowerCase();
    mkdirSync(dir, { recursive: true });
    const file = `${name}.${ext}`;
    writeFileSync(path.join(dir, file), Buffer.from(await res.arrayBuffer()));
    return `/covers/${file}`;
  } catch {
    return null;
  }
}

/** MakerWorld page of exactly the chosen variant (its own button opens Bambu Studio). */
export const variantPage = (designId: string, instanceId: string | null) =>
  `https://makerworld.com/en/models/${designId}${instanceId ? `#profileId-${instanceId}` : ''}`;
