import type { DayAggregateRow } from "../shared/data/helman-commands";
import { resolveSocDirection, type SocDirection } from "../shared/soc-columns";
import { addDays, parseDayKey } from "../shared/time/day-key";
import { getScheduleLocalTimeParts } from "../shared/schedule/model/schedule-time";
import { buildScheduleTimelineModel } from "../shared/schedule/model/schedule-timeline-builder";
import {
    buildSlotForecastMap,
    EMPTY_SLOT_FORECAST_MAP,
    type SlotForecastMap,
} from "../shared/schedule/model/slot-forecast-model";
import type { NormalizedScheduleModel, ScheduleDisplaySlot } from "../shared/schedule/schedule-types";
import type { ForecastPayload } from "../helman-api";

/**
 * The days the inspector can be switched to, as its ribbon and its calendar draw
 * them: each with its hours, its battery and its figures, from what was measured
 * and what is forecast.
 */

/** Three months (at most 92 days), rounded outward to complete weeks. */
const MAX_CALENDAR_DAYS = 105;

/** The column of a calendar whose weeks start on `firstWeekday` that a day stands in, from 0. */
export function weekColumn(dayKey: string, firstWeekday: number): number {
    return (new Date(`${dayKey}T00:00:00Z`).getUTCDay() - firstWeekday + 7) % 7;
}

export function calendarWindow(anchor: string, from: string, to: string, weekday: number): { start: string; end: string } {
    const month = new Date(`${anchor.slice(0, 7)}-01T00:00:00Z`);
    const key = (date: Date) => date.toISOString().slice(0, 10);
    let start = key(new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() - 1, 1)));
    let end = key(new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 2, 0)));
    if (from && start < from.slice(0, 7) + "-01") start = from.slice(0, 7) + "-01";
    if (to && end.slice(0, 7) > to.slice(0, 7)) {
        const last = new Date(`${to}T00:00:00Z`);
        end = key(new Date(Date.UTC(last.getUTCFullYear(), last.getUTCMonth() + 1, 0)));
    }
    return { start: addDays(start, -weekColumn(start, weekday)), end: addDays(end, 6 - weekColumn(end, weekday)) };
}

/** Home Assistant's `first_weekday` values, in `getUTCDay` order. */
const WEEKDAY_NAMES = [
    "sunday",
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
];

export type SolarInspectorDayState = "measured" | "mixed" | "forecast";

/** A past day's house energy: what the meter measured and what the house forecast had predicted for it. */
export interface SolarInspectorDayHouse {
    actualWh: number | null;
    forecastWh: number | null;
}

/** Where a day's power came from, in the order the chart stacks it above zero. */
export const DAY_SOURCES = ["solar", "battery", "grid"] as const;
export type DaySource = (typeof DAY_SOURCES)[number];

/** Energy by local hour, 24 values: null where there is no figure for the hour. */
type HourlyWh = readonly (number | null)[];

/**
 * One source's gross energy by the hour: what was measured, and what is still
 * forecast. The current hour has both, and they add up.
 */
export interface SolarInspectorSourceHours {
    measuredWh: HourlyWh | null;
    forecastWh: HourlyWh | null;
}

/** A battery level by local hour, 24 values: null where there is none. */
type HourlyPct = readonly (number | null)[];

/** One hour of the battery's day: the level it ends at, and how it got there. */
export interface SolarInspectorSocHour {
    pct: number;
    direction: SocDirection;
    forecast: boolean;
}

export interface SocBounds {
    minPct: number;
    maxPct: number;
}

/**
 * The battery's day by the hour, and its lowest and highest level. Today has
 * both kinds of bounds, kept apart because a card may show only one of them.
 */
export interface SolarInspectorDaySoc {
    /** 24 values; null where the level is not known. */
    hours: readonly (SolarInspectorSocHour | null)[];
    measured: SocBounds | null;
    forecast: SocBounds | null;
}

export interface SolarInspectorDayPill {
    /** Local ISO date; the same string the inspector selects days by. */
    dayKey: string;
    /** The day's solar energy, measured and forecast together; null where there is neither. */
    solarWh: number | null;
    /**
     * Where the day's numbers come from.
     *
     * Today is the day that has both halves: the meters have the part behind,
     * and the schedule -- which prunes elapsed slots -- has exactly the part
     * ahead. A day like that is neither a measurement nor a prediction, and
     * drawing it as either one would lie about the day the reader is
     * standing in.
     */
    dayState: SolarInspectorDayState;
    /** The measured half of a mixed day; null on any other day. */
    measuredSolarWh: number | null;
    /** The house's actual vs predicted energy; only on a fully elapsed day. */
    house: SolarInspectorDayHouse | null;
    /** What each source gave in each of the day's hours. */
    sourceHours: Record<DaySource, SolarInspectorSourceHours>;
    soc: SolarInspectorDaySoc;
}

/** A past day, rebuilt from what the inspector measured for it. */
export interface SolarInspectorHistoryDay {
    dayKey: string;
    /** Whether the meters have anything of it: solar, battery or grid. A day known for its house alone is still the forecast's. */
    measured: boolean;
    solarWh: number | null;
    soc: SocBounds | null;
    house: SolarInspectorDayHouse | null;
    /** Null unless the read asked for the hours. */
    hourlyWh: Record<DaySource, HourlyWh | null>;
    hourlySocPct: HourlyPct | null;
}

/** Every local date from `startDayKey` to `endDayKey`, inclusive, however far a bad range reaches. */
export function buildDayPillKeys(startDayKey: string, endDayKey: string): string[] {
    if (!_isDayKey(startDayKey) || !_isDayKey(endDayKey) || endDayKey < startDayKey) {
        return [];
    }

    const keys: string[] = [];
    let cursor = startDayKey;
    while (cursor <= endDayKey && keys.length < MAX_CALENDAR_DAYS) {
        keys.push(cursor);
        cursor = addDays(cursor, 1);
    }

    return keys;
}

/**
 * Which weekday a calendar starts on, from Home Assistant's locale settings.
 *
 * This is HA's `firstWeekdayIndex` (`common/datetime/first_weekday`)
 * reimplemented rather than imported, and the reason is mechanical: that module
 * falls back to the `weekstart` package, which is a dependency of HA's
 * frontend and is not installed for the card bundle, so importing it fails the
 * build. What is left is the same logic without that fallback — an explicit
 * setting wins, `"language"` asks `Intl`, and anything `Intl` cannot answer is
 * Monday, which is what the upstream fallback returns too.
 */
export function resolveFirstWeekdayIndex(
    locale: { language?: string; first_weekday?: string } | undefined,
): number {
    const explicit = locale?.first_weekday;
    if (explicit !== undefined && explicit !== "language") {
        const index = WEEKDAY_NAMES.indexOf(explicit);
        return index === -1 ? 1 : index;
    }

    try {
        const info = (new Intl.Locale(locale?.language || "en") as unknown as {
            weekInfo?: { firstDay?: number };
            getWeekInfo?: () => { firstDay?: number };
        });
        const firstDay = info.getWeekInfo?.().firstDay ?? info.weekInfo?.firstDay;
        if (typeof firstDay === "number") {
            // `Intl` counts Monday as 1 and Sunday as 7; `getUTCDay` counts
            // Sunday as 0, and `weekColumn` counts against the latter.
            return firstDay % 7;
        }
    } catch {
        // A language string `Intl` will not parse is not worth a broken row.
    }
    return 1;
}

/** The forecast SoC of a day: for each of its 24 hours the levels its slots end at, in order. */
type SocSlotsByHour = readonly (readonly number[])[];

/** The forecast the days ahead are filled from: its slots, and each one's figures. */
export interface DayPillForecast {
    slots: readonly ScheduleDisplaySlot[];
    slotForecastMap: SlotForecastMap;
    /** By day, and for every day forecast: a day's first step starts on the day before it. */
    socForecast: ReadonlyMap<string, SocSlotsByHour>;
}

/**
 * The schedule stops well short of the forecast — it only reaches as far as the
 * optimizer has placed actions. The timeline builder pads the rest of the
 * horizon with forecast-only slots, which is what the later days need.
 */
export function buildDayPillForecast(
    normalizedSchedule: NormalizedScheduleModel,
    forecast: ForecastPayload | null,
    locale: string,
    timeZone: string,
): DayPillForecast {
    const slots = buildScheduleTimelineModel({ normalizedSchedule, forecast, locale, timeZone }).slots;
    return {
        slots,
        slotForecastMap: forecast === null || slots.length === 0
            ? EMPTY_SLOT_FORECAST_MAP
            : buildSlotForecastMap(forecast, slots),
        socForecast: _socForecastByDay(forecast, timeZone),
    };
}

export function buildSolarInspectorDayPills({
    dayKeys,
    slots,
    slotForecastMap,
    socForecast,
    historyDays,
    currentDayKey,
    currentHour,
    timeZone,
}: DayPillForecast & {
    dayKeys: readonly string[];
    /** The days measured; one that is not among `dayKeys` is not drawn. */
    historyDays: readonly SolarInspectorHistoryDay[];
    currentDayKey: string;
    /**
     * The hour the clock is in, counted from `currentDayKey`'s midnight: where
     * today's SoC goes from measured to forecast.
     */
    currentHour: number;
    timeZone: string;
}): SolarInspectorDayPill[] {
    const slotsByDayKey = new Map<string, ScheduleDisplaySlot[]>();
    for (const slot of slots) {
        const daySlots = slotsByDayKey.get(slot.dayKey);
        if (daySlots === undefined) {
            slotsByDayKey.set(slot.dayKey, [slot]);
        } else {
            daySlots.push(slot);
        }
    }
    const historyByDayKey = new Map(historyDays.map((day) => [day.dayKey, day]));

    return dayKeys.map((dayKey) => {
        const history = historyByDayKey.get(dayKey);
        const forecastHours = _forecastByHour(slotsByDayKey.get(dayKey) ?? [], slotForecastMap, timeZone);
        // Only today mixes, and only when both halves are actually there: a
        // measured day behind it has no forecast left to add, and a today the
        // schedule does not reach is a measurement and nothing more.
        const hasForecast = socForecast.has(dayKey) || DAY_SOURCES.some((source) => forecastHours[source] !== null);
        const dayState = !history?.measured ? "forecast" : dayKey === currentDayKey && hasForecast ? "mixed" : "measured";
        const measuredWh = dayState === "forecast" ? null : history!.solarWh;
        const expectedWh = dayState === "measured" ? null : _sumWh(forecastHours.solar);
        return {
            dayKey,
            // The two halves of a mixed day are disjoint, so they add up.
            solarWh: measuredWh === null && expectedWh === null ? null : (measuredWh ?? 0) + (expectedWh ?? 0),
            dayState,
            measuredSolarWh: dayState === "mixed" ? measuredWh : null,
            // Only a day that is over: today's forecast covers the whole day and
            // its actual only the part lived through, so the two do not compare.
            house: dayKey < currentDayKey ? history?.house ?? null : null,
            sourceHours: _sourceHours(
                dayState === "forecast" ? null : history!.hourlyWh,
                dayState === "measured" ? null : forecastHours,
            ),
            soc: _daySoc(dayKey, historyByDayKey, socForecast, currentDayKey, currentHour),
        };
    });
}

/** One day of `helman/solar_bias/day_aggregates`. */
export type SolarInspectorDayAggregateRow = Pick<DayAggregateRow,
    "date" | "solarWh" | "gridImportKwh" | "gridExportKwh" | "batteryMinSocPct" | "batteryMaxSocPct">
    & Partial<Pick<DayAggregateRow, "houseWh" | "houseForecastWh" | "solarHourlyWh" | "batteryDischargeHourlyWh" | "gridImportHourlyWh" | "batterySocHourlyPct">>;

/**
 * The measured days of a read. A day the meters have nothing for is dropped
 * rather than returned empty: it falls back to whatever the forecast says, which
 * for a past day is nothing -- without claiming a measured zero.
 */
export function buildHistoryDaysFromAggregates(
    rows: readonly SolarInspectorDayAggregateRow[],
): SolarInspectorHistoryDay[] {
    const days: SolarInspectorHistoryDay[] = [];
    for (const row of rows) {
        const solarWh = _finiteOrNull(row.solarWh);
        const soc = row.batteryMinSocPct === null || row.batteryMaxSocPct === null
            ? null
            : { minPct: row.batteryMinSocPct, maxPct: row.batteryMaxSocPct };
        const actualWh = _finiteOrNull(row.houseWh);
        const forecastWh = _finiteOrNull(row.houseForecastWh);
        const house = actualWh === null && forecastWh === null ? null : { actualWh, forecastWh };
        const hourlyWh = {
            solar: row.solarHourlyWh ?? null,
            battery: row.batteryDischargeHourlyWh ?? null,
            grid: row.gridImportHourlyWh ?? null,
        };
        const hourlySocPct = row.batterySocHourlyPct ?? null;
        const measured = solarWh !== null || soc !== null || row.gridImportKwh !== null || row.gridExportKwh !== null
            || [...Object.values(hourlyWh), hourlySocPct].some((hours) => hours?.some((value) => value !== null));
        if (!measured && house === null) {
            continue;
        }

        days.push({
            dayKey: row.date,
            measured,
            solarWh,
            soc,
            house,
            hourlyWh,
            hourlySocPct,
        });
    }
    return days;
}

/** The largest house figure, actual or predicted, of these days. */
export function houseMaxWh(pills: readonly SolarInspectorDayPill[]): number {
    return Math.max(0, ...pills.flatMap(({ house }) => [house?.actualWh ?? 0, house?.forecastWh ?? 0]));
}

function _sumWh(hours: HourlyWh | null): number | null {
    return hours === null ? null : hours.reduce<number>((sum, wh) => sum + (wh ?? 0), 0);
}

/** The forecast's energy by the hour on the clock; a source is null on a day it has no forecast for. */
function _forecastByHour(
    slots: readonly ScheduleDisplaySlot[],
    slotForecastMap: SlotForecastMap,
    timeZone: string,
): Record<DaySource, HourlyWh | null> {
    const hours: Record<DaySource, (number | null)[] | null> = { solar: null, battery: null, grid: null };
    const kwhToWh = (kwh: number | null) => (kwh === null ? null : kwh * 1000);
    for (const slot of slots) {
        const point = slotForecastMap.points.get(slot.id);
        const hour = point && getScheduleLocalTimeParts(slot.startMs, timeZone)?.hour;
        if (point === undefined || hour === undefined) continue;
        const slotWh = {
            solar: point.solarWh,
            battery: kwhToWh(point.batteryDischargeKwh),
            grid: kwhToWh(point.gridImportKwh),
        };
        for (const source of DAY_SOURCES) {
            const wh = slotWh[source];
            if (wh === null) continue;
            const day = hours[source] ??= Array<number | null>(24).fill(null);
            day[hour] = (day[hour] ?? 0) + wh;
        }
    }
    return hours;
}

/**
 * The battery's forecast levels by day and hour on the clock. Straight from the
 * feed rather than from the slot map, which mixes in the measured history and
 * the live level, and has no place for a first slot that starts off the quarter
 * hour.
 */
function _socForecastByDay(forecast: ForecastPayload | null, timeZone: string): DayPillForecast["socForecast"] {
    const days = new Map<string, number[][]>();
    for (const { timestamp, socPct } of forecast?.battery_capacity.series ?? []) {
        const at = getScheduleLocalTimeParts(timestamp, timeZone);
        if (at === null) continue;
        let hours = days.get(at.dayKey);
        if (hours === undefined) days.set(at.dayKey, hours = Array.from({ length: 24 }, () => []));
        hours[at.hour].push(socPct);
    }
    return days;
}

/**
 * The battery's day by the hour, in the terms of the chart's columns
 * (`buildSocBars`): each hour at the level it ends at, coloured by the step
 * across it. A measured hour ends at the next one's reading, a forecast hour at
 * its last slot's level.
 *
 * A step crosses midnight, so it is looked up in all the days known. It never
 * crosses a gap, nor the seam between what was measured and what is forecast:
 * an hour with a level and no neighbour holds that level.
 */
function _daySoc(
    dayKey: string,
    history: ReadonlyMap<string, SolarInspectorHistoryDay>,
    forecast: DayPillForecast["socForecast"],
    currentDayKey: string,
    currentHour: number,
): SolarInspectorDaySoc {
    const isToday = dayKey === currentDayKey;
    const elapsedHours = isToday ? currentHour : dayKey < currentDayKey ? 24 : 0;
    const slotsByHour = forecast.get(dayKey) ?? [];
    const measuredAt = (hour: number): number | null =>
        (hour < 24 ? history.get(dayKey)?.hourlySocPct?.[hour] : history.get(addDays(dayKey, 1))?.hourlySocPct?.[0]) ?? null;
    const forecastAt = (hour: number): number | null =>
        (hour >= 0 ? slotsByHour[hour] : forecast.get(addDays(dayKey, -1))?.[23])?.slice(-1)[0] ?? null;
    const hourOf = (pct: number, from: number | null, to: number | null, isForecast: boolean): SolarInspectorSocHour =>
        ({ pct, direction: resolveSocDirection(from === null || to === null ? 0 : to - from), forecast: isForecast });

    const hours = Array.from({ length: 24 }, (_, hour) => {
        const running = isToday && hour === currentHour;
        if (hour >= elapsedHours) {
            const level = forecastAt(hour);
            // The running hour has only its remaining slots to go by: the level
            // it began at was measured.
            if (level !== null) return hourOf(level, running ? slotsByHour[hour][0] : forecastAt(hour - 1), level, true);
            if (!running) return null;
        }
        const reading = measuredAt(hour);
        // The running hour's reading closes the hour before it, and nothing closes its own yet.
        const next = running ? null : measuredAt(hour + 1);
        return reading === null ? null : hourOf(next ?? reading, reading, next, false);
    });

    const ahead = slotsByHour.slice(Math.max(0, elapsedHours)).flat();
    return {
        hours,
        measured: history.get(dayKey)?.soc ?? null,
        forecast: ahead.length === 0 ? null : { minPct: Math.min(...ahead), maxPct: Math.max(...ahead) },
    };
}

function _sourceHours(
    measured: Record<DaySource, HourlyWh | null> | null,
    forecast: Record<DaySource, HourlyWh | null> | null,
): Record<DaySource, SolarInspectorSourceHours> {
    const of = (source: DaySource) => ({ measuredWh: measured?.[source] ?? null, forecastWh: forecast?.[source] ?? null });
    return { solar: of("solar"), battery: of("battery"), grid: of("grid") };
}

function _finiteOrNull(value: number | null | undefined): number | null {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function _isDayKey(value: string): boolean {
    return parseDayKey(value) !== null;
}
