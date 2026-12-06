import { DEFAULT_SLOT_MINUTES as SLOT_MINUTES } from "../shared/time/slot-time";
import type { ChartEntry } from "./chart-power";
import { EDGE_LEVELS, edgeLevelIndex } from "../shared/band-look";

/**
 * One band of a stacked area: a colour, and average power per 15-minute slot in
 * the chart's supply-positive convention.
 *
 * Battery and grid appear in both the supply and the demand stack — the same
 * layer object, clamped to one side of zero at render time, since a single slot
 * is either charging or discharging but never both.
 */
export type StackLayer = { color: string; values: Map<number, number> };

/** Supply stacks upwards from zero, demand downwards, each in its own order. */
export type StackSet = { positive: StackLayer[]; negative: StackLayer[] };

export type StackBand = {
  layer: StackLayer;
  base: Map<number, number>;
  top: Map<number, number>;
};

export { DEFAULT_SLOT_MINUTES as SLOT_MINUTES } from "../shared/time/slot-time";

export function toSlotMap(entries: ChartEntry[]): Map<number, number> {
  return new Map(entries.map((entry) => [entry.minutes, entry.powerW]));
}

/** Clamp a slot's power to one side of zero: supply above, demand below. */
export function clampToSign(powerW: number, sign: 1 | -1): number {
  return sign > 0 ? Math.max(0, powerW) : Math.min(0, powerW);
}

/**
 * The contiguous run of slots the stack spans, from its first sample to its
 * last. Slots with no sample count as zero rather than as a hole, so a band
 * closes down to the baseline instead of bridging the gap at its own height.
 */
export function stackSlots(set: StackSet, slotMinutes: number = SLOT_MINUTES): number[] {
  let first = Number.POSITIVE_INFINITY;
  let last = Number.NEGATIVE_INFINITY;
  for (const layer of [...set.positive, ...set.negative]) {
    for (const minutes of layer.values.keys()) {
      if (minutes < first) first = minutes;
      if (minutes > last) last = minutes;
    }
  }
  if (!Number.isFinite(first)) return [];
  const slots: number[] = [];
  for (let m = first; m <= last; m += slotMinutes) slots.push(m);
  return slots;
}

/**
 * The last slot any layer of the stack has a sample for, or null when empty.
 *
 * Applied to the measured stack this is where history stops and the forecast
 * takes over as the only account of the day.
 */
export function lastStackSlot(set: StackSet): number | null {
  let last = Number.NEGATIVE_INFINITY;
  for (const layer of [...set.positive, ...set.negative]) {
    for (const minutes of layer.values.keys()) {
      if (minutes > last) last = minutes;
    }
  }
  return Number.isFinite(last) ? last : null;
}

/** Per-slot totals of both halves of a stack, for sizing the power axis. */
export function stackTotals(set: StackSet): number[] {
  const slots = stackSlots(set);
  const totals: number[] = [];
  for (const sign of [1, -1] as const) {
    const layers = sign > 0 ? set.positive : set.negative;
    for (const minutes of slots) {
      let total = 0;
      for (const layer of layers) total += clampToSign(layer.values.get(minutes) ?? 0, sign);
      totals.push(total);
    }
  }
  return totals;
}

/**
 * Running totals of a stack, band by band from the zero baseline outwards.
 *
 * Each band's `top` is the cumulative power at its outer edge and `base` the
 * inner one. Bands that never leave the baseline are dropped, so an
 * all-charging battery contributes nothing to the supply stack.
 */
/**
 * The slots where a band has height, grouped into contiguous runs.
 *
 * A band that is flat in a slot — a battery that charges at noon contributes
 * nothing to the supply stack there — would otherwise be drawn as a
 * zero-height sliver whose stroke lands exactly on the band beneath it. Each
 * run becomes its own path, so those slots are simply not drawn.
 */
export function bandRuns(band: StackBand, slots: number[]): number[][] {
  const runs: number[][] = [];
  let current: number[] = [];
  for (const minutes of slots) {
    if (band.top.get(minutes) !== band.base.get(minutes)) {
      current.push(minutes);
    } else if (current.length) {
      runs.push(current);
      current = [];
    }
  }
  if (current.length) runs.push(current);
  return runs;
}

export function accumulateBands(
  layers: StackLayer[],
  slots: number[],
  sign: 1 | -1,
): StackBand[] {
  const bands: StackBand[] = [];
  let base = new Map(slots.map((minutes) => [minutes, 0]));
  for (const layer of layers) {
    const top = new Map<number, number>();
    let occupied = false;
    for (const minutes of slots) {
      const value = clampToSign(layer.values.get(minutes) ?? 0, sign);
      if (value !== 0) occupied = true;
      top.set(minutes, base.get(minutes)! + value);
    }
    if (occupied) bands.push({ layer, base, top });
    base = top;
  }
  return bands;
}

/**
 * Each band's share of its own side of the stack, per slot: its height over
 * that slot's total supply (above zero) or total demand (below zero). The total
 * is the outermost band's |top|, so `bands` must be one side's
 * `accumulateBands`. A slot whose side is empty gives every band a share of 0.
 *
 * What a band's lit edge is weighed by: the same rule as the node rows, with
 * the share taken within the side the band sits on.
 */
export function bandShares(bands: readonly StackBand[], slots: readonly number[]): Map<number, number>[] {
  const outer = bands[bands.length - 1];
  return bands.map((band) => new Map(slots.map((slot) => {
    const total = Math.abs(outer.top.get(slot) ?? 0);
    const height = Math.abs((band.top.get(slot) ?? 0) - (band.base.get(slot) ?? 0));
    return [slot, total > 0 ? Math.min(1, height / total) : 0];
  })));
}

/** One brightness step of a lit edge: its stroke opacity and every subpath drawn at it. */
export type EdgePath = { opacity: number; d: string };

/**
 * A band's stepped outer edge, split by brightness step: one `EdgePath` per
 * `EDGE_LEVELS` step in use, so a band draws at most five edge paths.
 *
 * Each run is consecutive slots (or bucket indices) that all have height; each
 * slot draws flat from `x0` to `x1` at `y`, at the level of its own share.
 * The riser between two neighbours takes the brighter of the two, so a step up
 * into a bright slot is not drawn dim. Runs never join: the caller splits them
 * wherever the band has no height or the drawing changes (the forecast seam),
 * and the pen lifts between them.
 */
export function steppedEdgePaths(
  runs: readonly (readonly number[])[],
  at: {
    x0: (slot: number) => number;
    x1: (slot: number) => number;
    y: (slot: number) => number;
    share: (slot: number) => number;
  },
): EdgePath[] {
  // Every flat top and every riser as one piece at its own level, in drawing order.
  const point = (x: number, y: number) => `${x.toFixed(1)},${y.toFixed(1)}`;
  const pieces: { level: number; from: string; to: string }[] = [];
  for (const run of runs) {
    let previous: { x: number; y: number; level: number } | null = null;
    for (const slot of run) {
      const y = at.y(slot);
      const level = edgeLevelIndex(at.share(slot));
      if (previous !== null && previous.y !== y) {
        pieces.push({ level: Math.max(previous.level, level), from: point(previous.x, previous.y), to: point(at.x0(slot), y) });
      }
      pieces.push({ level, from: point(at.x0(slot), y), to: point(at.x1(slot), y) });
      previous = { x: at.x1(slot), y, level };
    }
  }
  // Consecutive pieces at one level that meet become one subpath.
  const parts: string[][] = EDGE_LEVELS.map(() => []);
  let open: { level: number; d: string; end: string } | null = null;
  for (const piece of pieces) {
    if (open !== null && open.level === piece.level && open.end === piece.from) {
      open.d += ` L${piece.to}`;
      open.end = piece.to;
      continue;
    }
    if (open !== null) parts[open.level].push(open.d);
    open = piece.level < 0 ? null : { level: piece.level, d: `M${piece.from} L${piece.to}`, end: piece.to };
  }
  if (open !== null) parts[open.level].push(open.d);
  return parts.flatMap((d, index) => (d.length ? [{ opacity: EDGE_LEVELS[index], d: d.join(" ") }] : []));
}
