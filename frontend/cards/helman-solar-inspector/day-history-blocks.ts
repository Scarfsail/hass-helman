import type { DayAggregatesPayload } from "../shared/data/helman-commands";
import { addDays } from "../shared/time/day-key";
import { buildHistoryDaysFromAggregates, type SolarInspectorHistoryDay } from "./day-pill-model";
import type { DaySpan } from "./day-ribbon-geometry";

/** The most days one request covers. */
const BLOCK_DAYS = 14;

/** What the ribbon and the calendar draw of it: the days measured, and every day that has an answer, data or not. */
export interface DayHistory {
  days: readonly SolarInspectorHistoryDay[];
  answered: ReadonlySet<string>;
}

/**
 * The measured days behind the ribbon and the calendar, read in blocks as the reader comes
 * to them and kept by date from then on.
 *
 * A date is loaded, pending, failed or not asked for. Requests run on their
 * own: each answer settles the dates still waiting for it, so neither the order
 * they land in nor a read of one day again can overwrite a newer answer.
 */
export class DayHistoryBlocks {
  /** The latest answers, one object per change of them. */
  history: DayHistory = { days: [], answered: new Set() };
  private readonly _answers = new Map<string, SolarInspectorHistoryDay | null>();
  /** The request each pending date waits for. */
  private readonly _pending = new Map<string, symbol>();
  private readonly _failed = new Set<string>();
  /** Loaded dates whose figures went stale: drawn as they are until they are read again. */
  private readonly _due = new Set<string>();

  constructor(
    private readonly _fetch: (start: string, end: string) => Promise<DayAggregatesPayload>,
    private readonly _changed: () => void,
  ) {}

  /** Ask for this one day unless it is loaded, on its way or failed. */
  ensureDay(date: string): void {
    if (this._needs(date)) void this._read(date, date);
  }

  /** Ask for the days from `first` to `last` that need it, newest first, in blocks that may reach back to `floor`. */
  ensureSpan(first: string, last: string, floor: string): void {
    for (let end = last; end >= first; end = addDays(end, -1)) {
      if (!this._needs(end)) continue;
      let start = end;
      for (let days = 1; days < BLOCK_DAYS; days += 1) {
        const before = addDays(start, -1);
        if (before < floor || !this._needs(before)) break;
        start = before;
      }
      void this._read(start, end);
      end = start;
    }
  }

  /** Read these days again; what is known of them stands until the answer. */
  refresh(...dates: readonly string[]): void {
    for (const date of dates) {
      // An answer on its way was measured before whatever made the day stale.
      this._pending.delete(date);
      this._failed.delete(date);
      this._due.add(date);
    }
  }

  /** Ask for the days {@link refresh} named. */
  ensureRefreshed(): void {
    for (const date of [...this._due]) this.ensureDay(date);
  }

  /** The reader went from `previous` to `view`: a failed day that came into view may be asked for again. */
  forgetFailuresEntering(view: DaySpan, previous: DaySpan | null): void {
    const inside = (span: DaySpan, date: string) => date >= span.first && date <= span.last;
    for (const date of this._failed) {
      if (inside(view, date) && (previous === null || !inside(previous, date))) this._failed.delete(date);
    }
  }

  /** Every failed day may be asked for again. */
  forgetFailures(): void {
    this._failed.clear();
  }

  /** Forget everything, the requests on their way included. */
  clear(): void {
    this._answers.clear();
    this._pending.clear();
    this._failed.clear();
    this._due.clear();
    this._publish();
  }

  private _needs(date: string): boolean {
    return !this._pending.has(date) && !this._failed.has(date) && (!this._answers.has(date) || this._due.has(date));
  }

  private async _read(start: string, end: string): Promise<void> {
    const request = Symbol();
    for (let date = start; date <= end; date = addDays(date, 1)) {
      this._pending.set(date, request);
      this._due.delete(date);
    }
    const answer = await this._fetch(start, end).catch(() => null);
    const measured = answer === null || answer.statisticsFailed
      ? null
      : new Map(buildHistoryDaysFromAggregates(answer.days).map((day) => [day.dayKey, day]));
    let settled = false;
    for (const [date, waitsFor] of [...this._pending]) {
      if (waitsFor !== request) continue;
      settled = true;
      this._pending.delete(date);
      if (measured !== null) {
        this._answers.set(date, measured.get(date) ?? null);
        continue;
      }
      this._failed.add(date);
      // A day already known keeps what it had, and stays due.
      if (this._answers.has(date)) this._due.add(date);
    }
    if (settled && measured !== null) this._publish();
  }

  private _publish(): void {
    this.history = {
      days: [...this._answers.values()].filter((day) => day !== null),
      answered: new Set(this._answers.keys()),
    };
    this._changed();
  }
}
