import { test, expect } from "@playwright/test";

import type { BatteryCapacityForecastHourDTO } from "../cards/helman-api";
import {
    buildDayPillForecast,
    buildHistoryDaysFromAggregates,
    buildSolarInspectorDayPills,
    type DaySource,
    type SolarInspectorDayAggregateRow,
    type SolarInspectorDayPill,
} from "../cards/helman-solar-inspector/day-pill-model";
import { EMPTY_NORMALIZED_SCHEDULE, buildNormalizedScheduleStructure } from "../cards/shared/schedule/model/schedule-normalizer";
import { forecastPayload, scheduleSlots } from "./support/payload-builders";

/**
 * The days as the ribbon and the calendar draw them: what of a day was measured
 * and what is forecast, and the battery's day by the hour -- the level each hour
 * ends at, and what the battery did over it. Pure, so it runs here directly; what
 * is drawn of it is `inspector-day-ribbon.spec.ts`.
 */

const YESTERDAY = "2026-10-20";
const TODAY = "2026-10-21";
const TOMORROW = "2026-10-22";

interface Given {
    /** Measured hourly means by day and hour. */
    measured?: Record<string, Record<number, number>>;
    /** Forecast slots: their start, in the house's time, and the level each ends at. */
    forecast?: Array<[start: string, socPct: number]>;
    currentHour?: number;
}

/** Yesterday, today and tomorrow, or only the days in `drawn`, in a house two hours ahead of UTC. */
function daysOf({ measured = {}, forecast = [], currentHour = 10 }: Given, drawn = [YESTERDAY, TODAY, TOMORROW]): Record<string, SolarInspectorDayPill> {
    const base = forecastPayload();
    const payload = forecastPayload({ battery_capacity: {
        ...base.battery_capacity, status: "available",
        series: forecast.map(([start, socPct]) => ({ timestamp: `${start}:00+02:00`, durationHours: 0.25, socPct }) as BatteryCapacityForecastHourDTO),
    } });
    const pills = buildSolarInspectorDayPills({
        dayKeys: drawn,
        ...buildDayPillForecast(EMPTY_NORMALIZED_SCHEDULE, payload, "en", "Europe/Prague"),
        historyDays: buildHistoryDaysFromAggregates(Object.entries(measured).map(([date, hours]) => ({
            date, solarWh: 1000, gridImportKwh: 1, gridExportKwh: 1,
            batteryMinSocPct: Math.min(...Object.values(hours)) - 1, batteryMaxSocPct: Math.max(...Object.values(hours)) + 1,
            batterySocHourlyPct: Array.from({ length: 24 }, (_, hour) => hours[hour] ?? null),
        }))),
        currentDayKey: TODAY,
        currentHour,
        timeZone: "Europe/Prague",
    });
    return Object.fromEntries(pills.map((pill) => [pill.dayKey, pill]));
}

/** A day's bars, as "50 charging" by hour, with a "~" before a forecast one. */
function bars(pill: SolarInspectorDayPill): Record<number, string> {
    return Object.fromEntries(pill.soc.hours.flatMap((hour, at) =>
        (hour === null ? [] : [[at, `${hour.forecast ? "~" : ""}${hour.pct} ${hour.direction}`]])));
}

for (const { name, given, day = TODAY, expected } of [
    {
        name: "a measured hour ends at the next reading, coloured by the step to it; within the deadband it holds",
        given: { measured: { [TODAY]: { 4: 50, 5: 60, 6: 60.4, 7: 40, 8: 40, 9: 45, 10: 47 } } },
        // The running hour's reading closes nine o'clock, and without a forecast draws itself.
        expected: { 4: "60 charging", 5: "60.4 idle", 6: "40 discharging", 7: "40 idle", 8: "45 charging", 9: "47 charging", 10: "47 idle" },
    },
    {
        name: "no step across a gap in the readings",
        given: { measured: { [TODAY]: { 4: 50, 6: 70, 7: 80 } } },
        expected: { 4: "50 idle", 6: "80 charging", 7: "80 idle" },
    },
    {
        name: "a day's last measured hour closes with the next day's first reading",
        day: YESTERDAY,
        given: { measured: { [YESTERDAY]: { 22: 50, 23: 40 }, [TODAY]: { 0: 30 } } },
        expected: { 22: "40 discharging", 23: "30 discharging" },
    },
    {
        name: "and holds its level until that day is known",
        day: YESTERDAY,
        given: { measured: { [YESTERDAY]: { 22: 50, 23: 40 } } },
        expected: { 22: "40 discharging", 23: "40 idle" },
    },
    {
        name: "a forecast hour ends at its last slot, coloured by the step from the hour before, also across midnight",
        day: TOMORROW,
        given: { forecast: [[`${TODAY}T23:45`, 30], [`${TOMORROW}T00:00`, 90], [`${TOMORROW}T00:45`, 40], [`${TOMORROW}T01:45`, 40.2], [`${TOMORROW}T02:45`, 35]] },
        expected: { 0: "~40 charging", 1: "~40.2 idle", 2: "~35 discharging" },
    },
    {
        name: "a forecast hour after a gap holds its level",
        day: TOMORROW,
        given: { forecast: [[`${TOMORROW}T05:45`, 40], [`${TOMORROW}T07:45`, 60]] },
        expected: { 5: "~40 idle", 7: "~60 idle" },
    },
    {
        name: "today goes over to the forecast at the running hour, and no step crosses the seam",
        given: {
            measured: { [TODAY]: { 8: 20, 9: 30, 10: 34 } },
            forecast: [[`${TODAY}T10:00`, 70], [`${TODAY}T10:15`, 68], [`${TODAY}T10:45`, 66], [`${TODAY}T11:45`, 80]],
        },
        expected: { 8: "30 charging", 9: "34 charging", 10: "~66 discharging", 11: "~80 charging" },
    },
    {
        name: "a forecast made late in the running hour, off the quarter hour, has one slot of it left",
        given: {
            measured: { [TODAY]: { 9: 30, 10: 34 } },
            forecast: [[`${TODAY}T10:52`, 71], [`${TODAY}T11:00`, 72], [`${TODAY}T11:45`, 75]],
        },
        expected: { 9: "34 charging", 10: "~71 idle", 11: "~75 charging" },
    },
    {
        name: "a forecast made early in it, off the quarter hour, shows the hour's own movement",
        given: { forecast: [[`${TODAY}T10:07`, 60], [`${TODAY}T10:15`, 62], [`${TODAY}T10:30`, 64], [`${TODAY}T10:45`, 66]] },
        expected: { 10: "~66 charging" },
    },
    {
        name: "a forecast made in an hour now over does not draw it, but the running hour still has its own slots",
        given: { forecast: [[`${TODAY}T09:45`, 60], [`${TODAY}T10:00`, 50], [`${TODAY}T10:45`, 55]] },
        expected: { 10: "~55 charging" },
    },
    {
        name: "a running hour without a forecast is drawn as measured, and the next one takes no step from it",
        given: { measured: { [TODAY]: { 9: 30, 10: 34 } }, forecast: [[`${TODAY}T11:45`, 80]] },
        expected: { 9: "34 charging", 10: "34 idle", 11: "~80 idle" },
    },
    {
        name: "at midnight the running hour's reading closes yesterday",
        day: YESTERDAY,
        given: { currentHour: 0, measured: { [YESTERDAY]: { 23: 40 }, [TODAY]: { 0: 46 } }, forecast: [[`${TODAY}T00:45`, 90]] },
        expected: { 23: "46 charging" },
    },
] as Array<{ name: string; given: Given; day?: string; expected: Record<number, string> }>) {
    test(name, () => {
        // Also with only that day drawn: what it needs of its neighbours is looked up in all days known.
        for (const drawn of [undefined, [day]]) expect(bars(daysOf(given, drawn)[day])).toEqual(expected);
    });
}

test("today's bounds are kept apart, and the forecast's cover only what is still ahead", () => {
    const given: Given = {
        measured: { [YESTERDAY]: { 12: 50 }, [TODAY]: { 3: 20, 9: 30 } },
        forecast: [[`${YESTERDAY}T23:45`, 1], [`${TODAY}T09:45`, 5], [`${TODAY}T10:15`, 90], [`${TODAY}T10:45`, 60], [`${TODAY}T23:45`, 40], [`${TOMORROW}T01:45`, 35]],
    };
    const days = daysOf(given);
    expect([YESTERDAY, TODAY, TOMORROW].map((day) => [days[day].soc.measured, days[day].soc.forecast])).toEqual([
        [{ minPct: 49, maxPct: 51 }, null],
        [{ minPct: 19, maxPct: 31 }, { minPct: 40, maxPct: 90 }],
        [null, { minPct: 35, maxPct: 35 }],
    ]);
});

/** Today's forecast from ten o'clock on: 1 kWh of sun by eleven, and 0.5 kWh from the grid in the hour after. */
const ahead = () => {
    const base = forecastPayload();
    return forecastPayload({
        solar: { ...base.solar, status: "available", points: [{ timestamp: `${TODAY}T10:00:00+02:00`, value: 1000 }] },
        grid: { ...base.grid, status: "available", series: [{ timestamp: `${TODAY}T11:00:00+02:00`, durationHours: 1, importedFromGridKwh: 0.5, exportedToGridKwh: 0 }] },
    });
};
const byHour = (hours: Record<number, number>) => Array.from({ length: 24 }, (_, hour) => hours[hour] ?? null);
/** The schedule reaches ten to eleven; the forecast goes on alone from there. */
const scheduled = buildNormalizedScheduleStructure({
    schedule: scheduleSlots({ slotMinutes: 60, start: `${TODAY}T08:00:00.000Z`, count: 1 }), locale: "en", timeZone: "Europe/Prague",
});
const noTotals = { solarWh: null, gridImportKwh: null, gridExportKwh: null, batteryMinSocPct: null, batteryMaxSocPct: null };
/** A day's meters with a reading of the grid at eight o'clock and nothing else, not even the day's totals. */
const gridOnly = (date: string) => ({ date, ...noTotals, gridImportHourlyWh: byHour({ 8: 700 }) });

for (const { name, rows, forecast, day = TODAY, source = "grid", expected } of [
    {
        name: "a past day only its grid meters measured is measured, with its hours",
        rows: [gridOnly(YESTERDAY)], day: YESTERDAY,
        expected: { dayState: "measured", solarWh: null, measuredSolarWh: null, hours: [{ 8: 700 }, null] },
    },
    {
        name: "and so is one only the battery's discharge was measured on",
        rows: [{ date: YESTERDAY, ...noTotals, batteryDischargeHourlyWh: byHour({ 20: 900 }) }], day: YESTERDAY, source: "battery",
        expected: { dayState: "measured", solarWh: null, measuredSolarWh: null, hours: [{ 20: 900 }, null] },
    },
    {
        name: "today only its grid meters measured is mixed, with both kinds of hours",
        rows: [gridOnly(TODAY)], forecast: true,
        expected: { dayState: "mixed", solarWh: 1000, measuredSolarWh: null, hours: [{ 8: 700 }, { 11: 500 }] },
    },
    {
        name: "today's measured sun and the forecast rest add up",
        rows: [{ ...gridOnly(TODAY), solarWh: 400 }], forecast: true,
        expected: { dayState: "mixed", solarWh: 1400, measuredSolarWh: 400, hours: [{ 8: 700 }, { 11: 500 }] },
    },
    {
        name: "today without a forecast is measured, and nothing more",
        rows: [{ ...gridOnly(TODAY), solarWh: 400 }],
        expected: { dayState: "measured", solarWh: 400, measuredSolarWh: null, hours: [{ 8: 700 }, null] },
    },
    {
        name: "a day known for its house alone is still the forecast's",
        rows: [{ ...gridOnly(TODAY), gridImportHourlyWh: null, houseWh: 5000 }], forecast: true,
        expected: { dayState: "forecast", solarWh: 1000, measuredSolarWh: null, hours: [null, { 11: 500 }] },
    },
] as Array<{ name: string; rows: SolarInspectorDayAggregateRow[]; forecast?: boolean; day?: string; source?: DaySource; expected: { dayState: string; solarWh: number | null; measuredSolarWh: number | null; hours: Array<Record<number, number> | null> } }>) {
    test(name, () => {
        const [pill] = buildSolarInspectorDayPills({
            dayKeys: [day],
            ...buildDayPillForecast(scheduled, forecast ? ahead() : null, "en", "Europe/Prague"),
            historyDays: buildHistoryDaysFromAggregates(rows),
            currentDayKey: TODAY,
            currentHour: 10,
            timeZone: "Europe/Prague",
        });
        const { dayState, solarWh, measuredSolarWh, sourceHours: { [source]: { measuredWh, forecastWh } } } = pill;
        const filled = (hours: readonly (number | null)[] | null) =>
            hours && Object.fromEntries(hours.flatMap((wh, hour) => (wh ? [[hour, Math.round(wh)]] : [])));
        expect({ dayState, solarWh, measuredSolarWh, hours: [filled(measuredWh), filled(forecastWh)] }).toEqual(expected);
    });
}
