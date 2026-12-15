import { BAMBU_FILAMENTS } from './bambu-filaments.ts';

export interface Filament {
  /** Bambu Lab filament type, e.g. "PLA Basic", "PETG HF". */
  material: string;
  /** Bambu Lab colour name, e.g. "Jade White". */
  color: string;
}

export type JobStatus = 'queued' | 'printing' | 'done' | 'cancelled';

export interface Job {
  id: number;
  url: string;
  designId: string | null;
  instanceId: string | null;
  modelName: string;
  variantName: string;
  plate: number;
  plateTotal: number;
  cover: string | null;
  durationMin: number;
  filaments: Filament[];
  status: JobStatus;
  startedAt: number | null;
  createdAt: number;
}

export interface Settings {
  feederMode: 'single' | 'multi';
  multiColorMode: 'overwrite' | 'keep';
  /** One entry per slot (always 4 stored; single spool uses the first). */
  loaded: (Filament | null)[];
  sleepFrom: string; // "HH:MM"
  sleepTo: string; // "HH:MM"
  gapMin: number;
  idleToleranceMin: number;
}

export interface Swap {
  jobId: number;
  time: number;
  /** 1-based slot number. */
  slot: number;
  from: Filament | null;
  to: Filament;
  during: boolean;
}

export interface ScheduledJob extends Job {
  plannedStart: number;
  plannedEnd: number;
  overnight: boolean;
  swapDuringPrint: boolean;
  /** Set when no legal slot exists (e.g. a swap-during-print job longer than the waking day). */
  warning: string | null;
  swaps: Swap[];
}

export interface Queue {
  now: number;
  printing: (Job & { endsAt: number }) | null;
  jobs: ScheduledJob[];
  swaps: Swap[];
  /** When nothing can legally start now: the next start time. */
  waitUntil: number | null;
}

export interface NextPrint {
  job: ScheduledJob | null;
  canStartNow: boolean;
  swaps: Swap[];
}

export interface Preview {
  designId: string;
  instanceId: string;
  modelName: string;
  variantName: string;
  coverUrl: string | null;
  plates: { durationMin: number; filaments: Filament[] }[];
}

export const MATERIALS = BAMBU_FILAMENTS.map((t) => t.type);
export const DEFAULT_MATERIAL = 'PLA Basic';

/** Catalogue hex values for a filament, or null when it is not an official Bambu Lab colour. */
export const catalogHex = (f: Filament): string[] | null => {
  const type = BAMBU_FILAMENTS.find((t) => t.type.toLowerCase() === f.material.trim().toLowerCase());
  const color = type?.colors.find((c) => c.name.toLowerCase() === f.color.trim().toLowerCase());
  return color ? color.hex : null;
};

export const slotCount = (s: Pick<Settings, 'feederMode'>) => (s.feederMode === 'multi' ? 4 : 1);

export const filamentKey = (f: Filament) =>
  `${f.material.trim().toLowerCase()}|${f.color.trim().toLowerCase()}`;

export const filamentLabel = (f: Filament | null) => (f ? `${f.material} ${f.color}` : 'empty');
