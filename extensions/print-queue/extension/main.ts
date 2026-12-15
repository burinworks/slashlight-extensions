// Slashlight extension: the print queue as launcher screens.
// Speaks the JSON-lines protocol on stdin/stdout and calls the same core functions as the HTTP API and MCP.
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { BAMBU_FILAMENTS } from '../shared/bambu-filaments.ts';
import {
  type Filament,
  type Job,
  type Preview,
  type ScheduledJob,
  type Settings,
  catalogHex,
  filamentKey,
  filamentLabel,
  slotCount,
} from '../shared/types.ts';

// stdout carries protocol JSON only.
console.log = console.error;

// The sandbox only lets the extension write its own data folder, so the database lives there.
process.env.PRINT_QUEUE_DATA ??= process.env.SLASHLIGHT_DATA_DIR ?? path.join(os.tmpdir(), 'print-queue-extension');
const core = await import('../server/core.ts');
const { parseUrl } = await import('../server/makerworld.ts');

// ---------- protocol ----------

type Outcome =
  | { type: 'close' | 'stay' | 'pop' }
  | { type: 'hud' | 'paste'; value: string }
  | { type: 'push'; view: Record<string, unknown> };

interface Action {
  id: string;
  title: string;
  shortcut?: string;
  destructive?: boolean;
  run: () => Outcome | Promise<Outcome>;
}
interface Accessory {
  type: 'pill' | 'text';
  value: string;
  tint?: 'blue' | 'green' | 'orange' | 'red' | 'gray';
}
interface Item {
  id: string;
  title: string;
  subtitle?: string;
  icon?: string;
  accessories?: Accessory[];
  actions: Action[];
}
interface Section {
  title: string;
  items: Item[];
}
interface Screen {
  search: (query: string, mode: string) => Section[];
  /** Handlers of the rows this screen has returned, by item and action id. */
  handlers: Map<string, Action['run']>;
}

const send = (message: unknown) => process.stdout.write(JSON.stringify(message) + '\n');

const ROOT = 'root';
const screens = new Map<string, Screen>();
let viewCounter = 0;

function push(
  view: { title: string; icon?: string; placeholder?: string; initialText?: string },
  search: (query: string, viewId: string) => Section[],
): Outcome {
  const id = `v${++viewCounter}`;
  screens.set(id, { search: (q) => search(q, id), handlers: new Map() });
  return { type: 'push', view: { id, ...view } };
}

const pending = new Set<Promise<void>>();

/** Lets an action that is still writing finish first. */
async function shutdown() {
  await Promise.allSettled([...pending]);
  process.exit(0);
}

async function handle(req: any) {
  const key = req.view ?? ROOT;
  const screen = screens.get(key);
  switch (req.type) {
    case 'hello':
      return send({ type: 'hello', id: req.id, version: 2 });
    case 'search': {
      if (!screen) throw new Error('This screen is closed.');
      const sections = screen.search(String(req.query ?? '').trim(), req.mode ?? 'scoped').filter((s) => s.items.length);
      // Kept across searches: the host may run a row from a search that a newer one has already replaced.
      if (screen.handlers.size > 5000) screen.handlers.clear();
      for (const s of sections) for (const i of s.items) for (const a of i.actions) screen.handlers.set(`${i.id}\n${a.id}`, a.run);
      return send({
        type: 'results',
        id: req.id,
        sections: sections.map((s) => ({
          title: s.title,
          items: s.items.map((i) => ({ ...i, actions: i.actions.map(({ run: _run, ...a }) => a) })),
        })),
      });
    }
    case 'run': {
      const run = screen?.handlers.get(`${req.itemId}\n${req.actionId}`);
      if (!run) throw new Error('That row is gone. Try again.');
      return send({ type: 'outcome', id: req.id, outcome: await run() });
    }
    case 'dispose':
      screens.delete(key);
      return;
  }
}

createInterface({ input: process.stdin }).on('line', (line) => {
  let req: any;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }
  if (req.type === 'shutdown') return shutdown();
  const work: Promise<void> = handle(req)
    .then(
      () => {},
      (e) => {
        if (req.id !== undefined && req.type !== 'dispose') send({ type: 'error', id: req.id, message: (e as Error).message });
      },
    )
    .finally(() => pending.delete(work));
  pending.add(work);
});

// ---------- formatting ----------

const fmtDuration = (min: number) => {
  const h = Math.floor(min / 60);
  const m = Math.round(min % 60);
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`;
};

const fmtTime = (ts: number, now = Date.now()) => {
  const d = new Date(ts);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  return d.toDateString() === new Date(now).toDateString()
    ? time
    : `${d.toLocaleDateString([], { weekday: 'short' })} ${time}`;
};

const jobTitle = (j: Job) => (j.plateTotal > 1 ? `${j.modelName} · plate ${j.plate}/${j.plateTotal}` : j.modelName);
const filamentsLabel = (list: Filament[]) => list.map(filamentLabel).join(' + ');

/** Every word of the query appears somewhere in the text. */
const matches = (query: string, text: string) => {
  const hay = text.toLowerCase();
  return query.toLowerCase().split(/\s+/).every((word) => hay.includes(word));
};

// The launcher draws no colour swatches, so a filament gets the closest coloured circle.
const DOTS: [string, number, number, number][] = [
  ['🔴', 220, 40, 40],
  ['🟠', 255, 140, 20],
  ['🟡', 250, 210, 40],
  ['🟢', 60, 180, 75],
  ['🔵', 40, 110, 230],
  ['🟣', 150, 80, 200],
  ['🟤', 140, 90, 50],
  ['⚫', 25, 25, 25],
  ['⚪', 240, 240, 240],
];
function dot(f: Filament | null): string {
  const hex = f && catalogHex(f)?.[0];
  if (!hex) return 'sf:circle.dashed';
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  let best = DOTS[0];
  let bestDistance = Infinity;
  for (const d of DOTS) {
    const distance = (d[1] - r) ** 2 + (d[2] - g) ** 2 + (d[3] - b) ** 2;
    if (distance < bestDistance) [best, bestDistance] = [d, distance];
  }
  return `text:${best[0]}`;
}

// ---------- shared actions ----------

const stay: Outcome = { type: 'stay' };

const hint = (id: string, title: string, subtitle?: string, icon = 'sf:info.circle'): Item => ({
  id,
  title,
  subtitle,
  icon,
  actions: [{ id: 'ok', title: 'OK', run: () => stay }],
});

/** The host has no "open a link" outcome, so the page is opened with macOS's own `open`. */
function openJob(id: number): Outcome {
  const target = core.openLink(id);
  if (!/^https?:\/\//i.test(target)) throw new Error('This job has no link.');
  spawn('/usr/bin/open', [target], { stdio: 'ignore', detached: true }).unref();
  return { type: 'close' };
}

function copyLink(id: number): Outcome {
  send({ type: 'copy', text: core.openLink(id) });
  return { type: 'hud', value: 'Link copied' };
}

/** A screen where the typed text is the new value. */
const valueScreen = (title: string, current: string, label: (text: string) => string, save: (text: string) => void) =>
  push({ title, icon: 'sf:pencil', placeholder: 'Type the new value', initialText: current }, (query) => [
    {
      title,
      items: query
        ? [
            {
              id: 'set',
              title: label(query),
              icon: 'sf:checkmark.circle',
              actions: [
                {
                  id: 'save',
                  title: 'Save',
                  run: () => {
                    save(query);
                    return { type: 'pop' };
                  },
                },
              ],
            },
          ]
        : [hint('empty', 'Type the new value')],
    },
  ]);

const ALL_FILAMENTS: Filament[] = BAMBU_FILAMENTS.flatMap((t) => t.colors.map((c) => ({ material: t.type, color: c.name })));

/** Pick one filament, or several with ⌘↵ when `multi` is set. `done` gets the choice and says what happens next. */
function filamentScreen(title: string, multi: boolean, done: (filaments: Filament[]) => Outcome | Promise<Outcome>): Outcome {
  const chosen = new Map<string, Filament>();
  return push({ title, icon: 'sf:paintpalette', placeholder: 'Filter filaments, e.g. "matte white"' }, (query) => {
    const row = (f: Filament, group: string): Item => ({
      id: `${group}:${filamentKey(f)}`,
      title: filamentLabel(f),
      icon: dot(f),
      accessories: chosen.has(filamentKey(f)) ? [{ type: 'pill', value: 'Selected', tint: 'green' }] : [],
      actions: [
        { id: 'use', title: 'Use This Filament', run: () => done([f]) },
        ...(multi
          ? [
              {
                id: 'toggle',
                title: chosen.has(filamentKey(f)) ? 'Deselect' : 'Select for a Multi-Colour Print',
                run: () => {
                  if (!chosen.delete(filamentKey(f))) chosen.set(filamentKey(f), f);
                  return stay;
                },
              },
            ]
          : []),
      ],
    });
    const loaded = core.publicSettings().loaded.filter((f): f is Filament => !!f);
    const fits = (f: Filament) => !query || matches(query, filamentLabel(f));
    return [
      {
        title: 'Selected',
        items: chosen.size
          ? [
              {
                id: 'use-selected',
                title: `Use ${chosen.size} selected`,
                subtitle: filamentsLabel([...chosen.values()]),
                icon: 'sf:checkmark.circle.fill',
                actions: [{ id: 'use', title: 'Use Selected Filaments', run: () => done([...chosen.values()]) }],
              },
            ]
          : [],
      },
      { title: 'Loaded now', items: loaded.filter(fits).map((f) => row(f, 'loaded')) },
      { title: 'Bambu Lab filaments', items: ALL_FILAMENTS.filter(fits).slice(0, 60).map((f) => row(f, 'all')) },
    ];
  });
}

// ---------- queue (root screen) ----------

function jobActions(j: Job): Action[] {
  const set = (status: 'printing' | 'done' | 'cancelled' | 'queued') => () => {
    core.setJobStatus(j.id, status);
    return stay;
  };
  const printing = j.status === 'printing';
  return [
    printing
      ? { id: 'done', title: 'Mark Done', run: set('done') }
      : { id: 'start', title: 'Start Printing', run: set('printing') },
    { id: 'open', title: 'Open on MakerWorld', run: () => openJob(j.id) },
    { id: 'copy', title: 'Copy Link', shortcut: 'cmd+shift+c', run: () => copyLink(j.id) },
    {
      id: 'duration',
      title: 'Edit Duration…',
      run: () =>
        valueScreen(
          `Duration of ${j.modelName}`,
          String(j.durationMin),
          (text) => {
            const min = parseDuration(text);
            return min ? `Set duration to ${fmtDuration(min)}` : 'Type minutes, e.g. 95 or 1h35m';
          },
          (text) => void core.editJob(j.id, { durationMin: parseDuration(text) }),
        ),
    },
    {
      id: 'filament',
      title: 'Change Filament…',
      run: () =>
        filamentScreen(`Filament for ${j.modelName}`, core.publicSettings().multiColorMode === 'keep', (filaments) => {
          core.editJob(j.id, { filaments });
          return { type: 'pop' };
        }),
    },
    printing
      ? { id: 'requeue', title: 'Back to Queue', run: set('queued') }
      : { id: 'done', title: 'Mark Done', run: set('done') },
    ...(printing ? [{ id: 'cancel', title: 'Cancel Print', destructive: true, run: set('cancelled') }] : []),
    {
      id: 'remove',
      title: 'Remove from Queue',
      destructive: true,
      run: () => {
        core.removeJob(j.id);
        return stay;
      },
    },
  ];
}

const addItem = (): Item => ({
  id: 'add',
  title: 'Add Print…',
  subtitle: 'Paste a MakerWorld link',
  icon: 'sf:plus.circle',
  actions: [{ id: 'open', title: 'Add Print', run: () => addScreen('') }],
});

const settingsItem = (): Item => ({
  id: 'settings',
  title: 'Print Queue Settings…',
  subtitle: 'Feeder, loaded filaments, sleep hours, gap',
  icon: 'sf:gearshape',
  actions: [{ id: 'open', title: 'Open Settings', run: settingsScreen }],
});

function queueItem(j: ScheduledJob, now: number): Item {
  const accessories: Accessory[] = [{ type: 'text', value: `${fmtTime(j.plannedStart, now)} – ${fmtTime(j.plannedEnd, now)}` }];
  if (j.swaps.length) accessories.push({ type: 'pill', value: j.swaps.length === 1 ? '1 swap' : `${j.swaps.length} swaps`, tint: 'orange' });
  if (j.swapDuringPrint) accessories.push({ type: 'pill', value: 'Swap mid-print', tint: 'orange' });
  if (j.overnight) accessories.push({ type: 'pill', value: 'Overnight', tint: 'blue' });
  if (j.warning) accessories.push({ type: 'pill', value: 'Warning', tint: 'red' });
  return {
    id: `job:${j.id}`,
    title: jobTitle(j),
    subtitle: j.warning ?? `${filamentsLabel(j.filaments)} · ${fmtDuration(j.durationMin)}`,
    icon: dot(j.filaments[0] ?? null),
    accessories,
    actions: jobActions(j),
  };
}

function rootSearch(query: string, mode: string): Section[] {
  const q = core.getSchedule();
  const next = q.jobs[0];

  // `/` mode: only rows that match what was typed.
  if (mode !== 'scoped') {
    const rows = [addItem(), ...(next ? [{ ...queueItem(next, q.now), id: 'next', title: `Next print: ${jobTitle(next)}` }] : []), settingsItem()];
    return [{ title: 'Print Queue', items: rows.filter((r) => !query || matches(query, `print queue ${r.title}`)) }];
  }

  if (parseUrl(query))
    return [
      {
        title: 'Print Queue',
        items: [
          {
            id: 'add-link',
            title: 'Add this link to the queue…',
            subtitle: query,
            icon: 'sf:plus.circle',
            actions: [{ id: 'open', title: 'Add Print', run: () => addScreen(query) }],
          },
        ],
      },
    ];

  const fits = (text: string) => !query || matches(query, text);
  const jobText = (j: Job) => `${jobTitle(j)} ${j.variantName} ${filamentsLabel(j.filaments)}`;
  const nameOf = (id: number) => {
    const job = q.jobs.find((j) => j.id === id);
    return job ? jobTitle(job) : 'a print';
  };
  const wait = !q.printing && q.waitUntil ? ` · next start ${fmtTime(q.waitUntil, q.now)}` : '';

  return [
    {
      title: 'Printing now',
      items:
        q.printing && fits(jobText(q.printing))
          ? [
              {
                id: `job:${q.printing.id}`,
                title: jobTitle(q.printing),
                subtitle: `${filamentsLabel(q.printing.filaments)} · ${fmtDuration(q.printing.durationMin)}`,
                icon: 'sf:printer.fill',
                accessories: [
                  { type: 'text', value: `ends ${fmtTime(q.printing.endsAt, q.now)}` },
                  { type: 'pill', value: 'Printing', tint: 'green' },
                ],
                actions: jobActions(q.printing),
              },
            ]
          : [],
    },
    { title: `Queue${wait}`, items: q.jobs.filter((j) => fits(jobText(j))).map((j) => queueItem(j, q.now)) },
    {
      title: 'Filament swaps',
      items: q.swaps
        .map((s, i): Item => {
          const text = `Slot ${s.slot}: ${filamentLabel(s.from)} → ${filamentLabel(s.to)}`;
          return {
            id: `swap:${s.jobId}:${s.slot}:${i}`,
            title: text,
            subtitle: `${s.during ? 'During' : 'Before'} ${nameOf(s.jobId)} · ${fmtTime(s.time, q.now)}`,
            icon: 'sf:arrow.triangle.2.circlepath',
            actions: [
              {
                id: 'copy',
                title: 'Copy',
                run: () => {
                  send({ type: 'copy', text });
                  return { type: 'hud', value: 'Copied' };
                },
              },
            ],
          };
        })
        .filter((i) => fits(`swap ${i.title} ${i.subtitle}`)),
    },
    { title: 'Print Queue', items: [addItem(), settingsItem()].filter((i) => fits(i.title)) },
  ];
}

screens.set(ROOT, { search: rootSearch, handlers: new Map() });

// ---------- add a print ----------

/** "95", "95m", "1h35m", "1h 35m" → minutes; anything else → 0. */
function parseDuration(text: string): number {
  const t = text.trim().toLowerCase().replace(/\s+/g, '');
  if (/^\d+m?$/.test(t)) return parseInt(t, 10);
  const m = /^(\d+)h(?:(\d+)m?)?$/.exec(t);
  return m ? Number(m[1]) * 60 + Number(m[2] ?? 0) : 0;
}

type Lookup = { state: 'loading' } | { state: 'ok'; preview: Preview } | { state: 'error'; message: string; at: number };
const lookups = new Map<string, Lookup>();

function addScreen(initialText: string): Outcome {
  return push(
    { title: 'Add Print', icon: 'sf:plus.circle', placeholder: 'Paste a MakerWorld link', initialText },
    (query, viewId) => {
      const [url = '', ...rest] = query.split(/\s+/);
      if (!/^https?:\/\//i.test(url))
        return [{ title: 'Add Print', items: [hint('paste', 'Paste a MakerWorld link', 'Ideally the link of a print profile (…#profileId-…)', 'sf:link')] }];

      // Text after the link: a name, then a duration. Only needed when the link cannot be read.
      const durationMin = rest.length ? parseDuration(rest[rest.length - 1]) : 0;
      const name = (durationMin ? rest.slice(0, -1) : rest).join(' ');

      let lookup = lookups.get(url);
      // A failed lookup is tried again after a few seconds, so a network blip does not stick.
      if (lookup?.state === 'error' && Date.now() - lookup.at > 10_000) lookup = undefined;
      if (!lookup) {
        lookups.set(url, (lookup = { state: 'loading' }));
        // MakerWorld can take longer than the host waits for a search, so the answer arrives as a refresh.
        core
          .preview(url)
          .then((preview) => lookups.set(url, { state: 'ok', preview }))
          .catch((e) => lookups.set(url, { state: 'error', message: (e as Error).message, at: Date.now() }))
          .finally(() => send({ type: 'refresh', view: viewId }));
      }
      if (lookup.state === 'loading') return [{ title: 'Add Print', items: [hint('loading', 'Looking up the model…', url, 'sf:hourglass')] }];

      const settings = core.publicSettings();
      const multi = settings.multiColorMode === 'keep';
      const add = async (filaments: Filament[] | undefined, label: string): Promise<Outcome> => {
        const { jobs, queue } = await core.addJob({ url, filaments, name, durationMin });
        const planned = queue.jobs.find((j) => j.id === jobs[0].id);
        const when = planned ? ` · starts ${fmtTime(planned.plannedStart, queue.now)}` : '';
        return { type: 'hud', value: `Added ${label}${when}` };
      };
      const choose = (label: string): Action => ({
        id: 'choose',
        title: 'Choose Filament…',
        run: () => filamentScreen(`Filament for ${label}`, multi, (filaments) => add(filaments, label)),
      });

      if (lookup.state === 'error')
        return [
          {
            title: 'Add Print',
            items: [
              hint('error', lookup.message, url, 'sf:exclamationmark.triangle'),
              name && durationMin
                ? { id: 'manual', title: `Add by hand: ${name}`, subtitle: fmtDuration(durationMin), icon: 'sf:plus.circle', actions: [choose(name)] }
                : hint('manual-hint', 'Add it by hand', 'Type a name and the minutes after the link, e.g. "… Bracket 95"', 'sf:keyboard'),
            ],
          },
        ];

      const p = lookup.preview;
      const label = name || p.modelName;
      const total = p.plates.reduce((sum, plate) => sum + plate.durationMin, 0);
      const profile = multi && p.plates.every((plate) => plate.filaments.length);
      const actions: Action[] = [
        choose(label),
        ...(profile ? [{ id: 'profile', title: "Add with the Profile's Filaments", run: () => add(undefined, label) }] : []),
      ];
      return [
        {
          title: 'Add Print',
          items: [
            {
              id: 'model',
              title: label,
              subtitle: [p.variantName, p.plates.length > 1 ? `${p.plates.length} plates` : '', fmtDuration(total)].filter(Boolean).join(' · '),
              icon: 'sf:cube',
              actions,
            },
          ],
        },
        {
          title: 'Plates',
          items:
            p.plates.length > 1
              ? p.plates.map((plate, i) => ({
                  id: `plate:${i}`,
                  title: `Plate ${i + 1} of ${p.plates.length}`,
                  subtitle: [fmtDuration(plate.durationMin), filamentsLabel(plate.filaments)].filter(Boolean).join(' · '),
                  icon: 'sf:square.stack.3d.up',
                  actions,
                }))
              : [],
        },
      ];
    },
  );
}

// ---------- settings ----------

function settingsScreen(): Outcome {
  return push({ title: 'Print Queue Settings', icon: 'sf:gearshape', placeholder: 'Filter settings' }, (query) => {
    const s = core.publicSettings();
    const save = (patch: Partial<Settings>) => void core.updateSettings(patch);
    const toggle = (id: string, title: string, value: string, patch: Partial<Settings>, then: string): Item => ({
      id,
      title,
      icon: 'sf:switch.2',
      accessories: [{ type: 'text', value }],
      actions: [
        {
          id: 'toggle',
          title: `Switch to ${then}`,
          run: () => {
            save(patch);
            return stay;
          },
        },
      ],
    });
    const text = (id: string, key: 'sleepFrom' | 'sleepTo' | 'gapMin' | 'idleToleranceMin', title: string, unit: string): Item => ({
      id,
      title,
      icon: key.startsWith('sleep') ? 'sf:moon' : 'sf:timer',
      accessories: [{ type: 'text', value: `${s[key]}${unit}` }],
      actions: [
        {
          id: 'edit',
          title: 'Change…',
          run: () =>
            valueScreen(
              title,
              String(s[key]),
              (value) => `Set to ${value}${unit}`,
              (value) => {
                const ok = key.startsWith('sleep') ? /^\d{1,2}:\d{2}$/.test(value) : /^\d+$/.test(value);
                if (!ok) throw new Error(key.startsWith('sleep') ? 'Type a time as HH:MM.' : 'Type a whole number of minutes.');
                save({ [key]: key.startsWith('sleep') ? value : Number(value) });
              },
            ),
        },
      ],
    });
    const slot = (i: number): Item => {
      const setSlot = (f: Filament | null) => save({ loaded: s.loaded.map((old, n) => (n === i ? f : old)) });
      return {
        id: `slot:${i}`,
        title: slotCount(s) === 1 ? 'Loaded filament' : `Slot ${i + 1}`,
        icon: dot(s.loaded[i]),
        accessories: [{ type: 'text', value: filamentLabel(s.loaded[i]) }],
        actions: [
          {
            id: 'pick',
            title: 'Change Filament…',
            run: () =>
              filamentScreen(slotCount(s) === 1 ? 'Loaded filament' : `Filament in slot ${i + 1}`, false, ([f]) => {
                setSlot(f);
                return { type: 'pop' };
              }),
          },
          {
            id: 'empty',
            title: 'Mark as Empty',
            run: () => {
              setSlot(null);
              return stay;
            },
          },
        ],
      };
    };
    const single = s.feederMode === 'single';
    const overwrite = s.multiColorMode === 'overwrite';
    const fits = (i: Item) => !query || matches(query, `${i.title} ${i.accessories?.[0]?.value ?? ''}`);
    return [
      {
        title: 'Printer',
        items: [
          toggle('feeder', 'Feeder', single ? 'Single spool' : 'AMS / BMCU (4 slots)', { feederMode: single ? 'multi' : 'single' }, single ? 'AMS / BMCU (4 Slots)' : 'Single Spool'),
          toggle(
            'multicolor',
            'Multi-colour models',
            overwrite ? 'One chosen filament' : 'Keep colours',
            { multiColorMode: overwrite ? 'keep' : 'overwrite' },
            overwrite ? 'Keep Colours' : 'One Chosen Filament',
          ),
        ].filter(fits),
      },
      { title: 'Loaded', items: Array.from({ length: slotCount(s) }, (_, i) => slot(i)).filter(fits) },
      {
        title: 'Schedule',
        items: [
          text('sleep-from', 'sleepFrom', 'Sleep from', ''),
          text('sleep-to', 'sleepTo', 'Sleep to', ''),
          text('gap', 'gapMin', 'Gap between prints', ' min'),
          text('idle', 'idleToleranceMin', 'Idle tolerance', ' min'),
        ].filter(fits),
      },
    ];
  });
}
