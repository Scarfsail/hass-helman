import { expect, type Page } from "@playwright/test";

import type { BatteryCapacityForecastHourDTO, GridForecastSlotDTO } from "../../cards/helman-api";
import { loadBundle } from "./card-page";
import { FIXED_NOW_ISO, FIXED_TODAY, installFixedClock } from "./fixed-clock";
import { mountInspector } from "./inspector";
import { forecastPayload, scheduleSlots } from "./payload-builders";

/**
 * The harness the specs of the inspector's days mount against: the calendar's
 * pills and the ribbon's cells, with weeks behind today and a week ahead.
 */

/** Days the inspector offers from today on, counting today as day 0: as many as a real horizon. */
export const OFFERED_DAYS = 8;
/** Days the forecast reaches: short of the days offered, so the last ones have no data. */
export const FORECAST_DAYS = 6;
/** Days the schedule covers. It stops well before the forecast does, as in the
 * real house — the days between the two still have their figures. */
export const SCHEDULED_DAYS = 2;

/** The day `offset` days from today, as the fixture writes its dates. */
export function dayAt(offset: number): string {
    const todayMs = Date.parse(`${FIXED_TODAY}T00:00:00Z`);
    return new Date(todayMs + offset * 86_400_000).toISOString().slice(0, 10);
}

export async function loadCardBundle(page: Page): Promise<void> {
    // The fixture is dated from the page's clock and the expectations below are
    // built from the same one. See `fixed-clock`.
    await installFixedClock(page);
    await loadBundle(page, "helman-solar-inspector");
}

export interface ManyDaysOptions {
    /** How far back navigation reaches; 30 days unless given. */
    minDaysBack?: number;
    firstWeekday?: string;
    /** The reader's language; English unless given. */
    language?: string;
    /**
     * Off by default: the fixture answers the day-aggregate read with past days
     * only, so today is pure forecast. On, the meters have the part of today
     * that has already happened -- which is what the real backend answers
     * mid-day, and what makes today a mixed day.
     */
    measureToday?: boolean;
    /**
     * Off by default: the measured days are otherwise all equally bright, which
     * says nothing about which of them a bar is scaled against. On, the days
     * more than five weeks back are five times as bright, and the house used
     * five times as much on them -- a summer still held while an autumn month is
     * on screen.
     */
    brightPast?: boolean;
    /** What the house was forecast to use on each measured day; it used 7680 Wh. */
    houseForecastWh?: number;
    /** Days whose read of the inspector fails. */
    failedDates?: string[];
    /** Days whose read of the inspector is not answered until `releaseDay` lets it. */
    heldDates?: string[];
    /** Fields set on the element before it mounts. */
    props?: Record<string, unknown>;
}

/**
 * Mount the inspector against a fake backend with days on both sides of today:
 * an empty-ish inspector day, a two-day hourly schedule, a forecast whose solar
 * total falls day by day so a shared scale is visible in the widths, and
 * measured days behind today.
 *
 * `window.__dayAggregates` is the day-aggregate reply on its own, for a test
 * that puts a reply of its own in its place.
 */
export async function mountManyDays(page: Page, options: ManyDaysOptions = {}): Promise<void> {
    const { minDaysBack = 30, firstWeekday = "language", language = "en", measureToday = false, brightPast = false, houseForecastWh = 7200, failedDates = [], heldDates = [], props } = options;
    const fixtureTodayMs = Date.parse(`${FIXED_TODAY}T00:00:00Z`);
    const slotIds: string[] = [];
    for (let day = 0; day < SCHEDULED_DAYS; day += 1) {
        const firstHour = day === 0 && measureToday ? new Date(FIXED_NOW_ISO).getUTCHours() : 0;
        for (let hour = firstHour; hour < 24; hour += 1) {
            slotIds.push(new Date(fixtureTodayMs + day * 86_400_000 + hour * 3_600_000).toISOString());
        }
    }
    const schedule = scheduleSlots({
        slotMinutes: 60,
        overrides: { slots: slotIds.map((id) => ({ id, controllables: {} })) },
    });

    const solarPoints: Array<{ timestamp: string; value: number }> = [];
    const batterySeries: BatteryCapacityForecastHourDTO[] = [];
    const gridSeries: GridForecastSlotDTO[] = [];
    for (let day = 0; day < FORECAST_DAYS; day += 1) {
        for (let hour = 0; hour < 24; hour += 1) {
            const timestamp = new Date(fixtureTodayMs + day * 86_400_000 + hour * 3_600_000).toISOString();
            const daylight = hour >= 8 && hour < 16;
            solarPoints.push({ timestamp, value: daylight ? 1000 / 2 ** day : 0 });
            batterySeries.push({
                timestamp, durationHours: 1, socPct: 40 + hour,
                solarKwh: 0, baselineHouseKwh: 0, netKwh: 0, chargedKwh: 0,
                dischargedKwh: hour >= 18 ? 0.3 : 0, remainingEnergyKwh: 0, importedFromGridKwh: 0,
                exportedToGridKwh: 0, hitMinSoc: false, hitMaxSoc: false,
                limitedByChargePower: false, limitedByDischargePower: false,
            });
            gridSeries.push({
                timestamp, durationHours: 1,
                importedFromGridKwh: daylight ? 0 : 0.4,
                exportedToGridKwh: daylight ? 0.6 : 0,
                availableSurplusKwh: 0,
            });
        }
    }
    const base = forecastPayload();
    const forecast = forecastPayload({
        solar: { ...base.solar, status: "available", points: solarPoints },
        grid: { ...base.grid, status: "available", series: gridSeries },
        battery_capacity: {
            ...base.battery_capacity, status: "available",
            nominalCapacityKwh: 10, currentRemainingEnergyKwh: 5, currentSoc: 50,
            minSoc: 10, maxSoc: 100, chargeEfficiency: 1, dischargeEfficiency: 1,
            maxChargePowerW: 5000, maxDischargePowerW: 5000, series: batterySeries,
        },
    });
    await mountInspector(page, {
        replies: ({ pillDays, minDaysBack, measureToday, brightPast, houseForecastWh, failedDates, heldDates, schedule, forecast }) => {
            const dayMs = 86_400_000;
            const todayMs = Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`);
            const isoDay = (offset: number) => new Date(todayMs + offset * dayMs).toISOString().slice(0, 10);

            // A day already lived through carries actuals instead of a schedule:
            // production, a measured SoC range, and what the grid took and gave.
            const isPast = (date: string) => date < isoDay(0);
            const hourlyWh = (wh: (hour: number) => number) => Array.from({ length: 24 }, (_, hour) => ({
                slot: `${String(hour).padStart(2, "0")}:00`,
                valueWh: wh(hour),
            }));
            const historySeries = (date: string) => isPast(date)
                ? {
                    batterySocActual: [
                        { slot: "00:00", pct: 30 },
                        { slot: "12:00", pct: 84 },
                        { slot: "23:00", pct: 47 },
                    ],
                    gridImportActual: hourlyWh((hour) => (hour >= 8 && hour < 16 ? 0 : 300)),
                    gridExportActual: hourlyWh((hour) => (hour >= 8 && hour < 16 ? 500 : 0)),
                }
                : { batterySocActual: [], gridImportActual: [], gridExportActual: [] };

            const inspectorPayload = (date: string) => (window.__inspectorDay({ date,
                status: "ok",
                range: { minDate: isoDay(-minDaysBack),
                    maxDate: isoDay(pillDays - 1),
                    canGoPrevious: true,
                    canGoNext: date < isoDay(pillDays - 1),
                    isToday: date === isoDay(0),
                    isFuture: date > isoDay(0),
                },
                series: {
                    ...historySeries(date),
                    corrected: Array.from({ length: 96 }, (_, index) => ({
                        slot: `${String(Math.floor(index / 4)).padStart(2, "0")}:${String((index % 4) * 15).padStart(2, "0")}`,
                        valueWh: index >= 32 && index < 64 ? 250 : 0,
                    })),
                },
                totals: { actualWh: isPast(date) ? 6000 : null },
                availability: { hasProfile: true },
            }));

            const requestedDates: string[] = [];
            (window as unknown as Record<string, unknown>).__requestedDates = requestedDates;
            /** Every `start..end` the day-aggregate read was asked for, in order. */
            const requestedRanges: string[] = [];
            (window as unknown as Record<string, unknown>).__requestedRanges = requestedRanges;

            type AggregatesRequest = { start_date?: string; end_date?: string; source_hourly?: boolean; house_forecast?: boolean };
            const hourly = (msg: AggregatesRequest, wh: Record<"solar" | "batteryDischarge" | "gridImport", (hour: number) => number | null>) =>
                (msg.source_hourly ? Object.fromEntries(Object.entries(wh).map(([source, of]) =>
                    [`${source}HourlyWh`, Array.from({ length: 24 }, (_, hour) => of(hour))])) : {});
            const hourlySoc = (msg: AggregatesRequest, of: (hour: number) => number | null) =>
                (msg.source_hourly ? { batterySocHourlyPct: Array.from({ length: 24 }, (_, hour) => of(hour)) } : {});
            const dayAggregates = (msg: AggregatesRequest) => {
                const days: unknown[] = [];
                for (let cursor = Date.parse(`${msg.start_date}T00:00:00Z`); cursor <= Date.parse(`${msg.end_date}T00:00:00Z`); cursor += dayMs) {
                    const day = new Date(cursor).toISOString().slice(0, 10);
                    if (day === isoDay(0) && measureToday) {
                        // Today so far: a morning's production and a
                        // battery that has been round part of a cycle.
                        days.push({
                            date: day,
                            solarWh: 1400,
                            ...hourly(msg, {
                                solar: (hour) => (hour >= 8 && hour < 12 ? 350 : hour < 12 ? 0 : null),
                                batteryDischarge: (hour) => (hour < 4 ? 200 : hour < 12 ? 0 : null),
                                gridImport: (hour) => (hour >= 5 && hour < 8 ? 300 : hour < 12 ? 0 : null),
                            }),
                            // Down to 44 % by four, up from eight on, into the hour that is running.
                            ...hourlySoc(msg, (hour) => (hour < 4 ? 60 - 4 * hour : hour < 8 ? 44 : hour <= 12 ? 44 + 4 * (hour - 8) : null)),
                            gridImportKwh: 0.9,
                            gridExportKwh: 0.4,
                            batteryMinSocPct: 44,
                            batteryMaxSocPct: 61,
                        });
                        continue;
                    }
                    if (!isPast(day)) {
                        continue;
                    }
                    const scale = brightPast && day < isoDay(-35) ? 5 : 1;
                    const solarWh = 6000 * scale;
                    days.push({
                        date: day,
                        solarWh,
                        ...hourly(msg, {
                            solar: (hour) => (hour >= 8 && hour < 16 ? solarWh / 8 : 0),
                            batteryDischarge: (hour) => (hour >= 18 ? 400 : 0),
                            gridImport: (hour) => (hour < 8 ? 400 : 0),
                        }),
                        // Down to 38 % by the last hour, and to 30 % as the next day begins.
                        ...hourlySoc(msg, (hour) => (hour < 8 ? 30 : hour < 16 ? 30 + 6 * (hour - 7) : 78 - 5 * (hour - 15))),
                        ...(msg.house_forecast ? { houseWh: 7680 * scale, houseForecastWh } : {}),
                        gridImportKwh: 3.2,
                        gridExportKwh: 1.4,
                        batteryMinSocPct: 30,
                        batteryMaxSocPct: 84,
                    });
                }
                return { days };
            };
            const releases = new Map<string, () => void>();
            Object.assign(window, { __dayAggregates: dayAggregates, __releaseDay: (date: string) => releases.get(date)!() });

            return {
                "helman/get_forecast": forecast,
                "helman/get_schedule": schedule,
                "helman/solar_bias/inspector": async (msg: { date?: string }) => {
                    requestedDates.push(msg.date ?? "");
                    if (failedDates.includes(msg.date ?? "")) throw new Error("No such day");
                    if (heldDates.includes(msg.date ?? "")) await new Promise<void>((resolve) => releases.set(msg.date!, resolve));
                    return inspectorPayload(msg.date ?? "");
                },
                "helman/solar_bias/day_aggregates": async (msg: AggregatesRequest) => {
                    requestedRanges.push(`${msg.start_date}..${msg.end_date}`);
                    return dayAggregates(msg);
                },
            };
        },
        arg: { pillDays: OFFERED_DAYS, minDaysBack, measureToday, brightPast, houseForecastWh, failedDates, heldDates, schedule, forecast },
        props,
        hass: { language, locale: { language, first_weekday: firstWeekday } },
        ready: "helman-solar-day-chart",
    });
    await expect(page.locator(`helman-solar-day-ribbon .day[data-day="${dayAt(0)}"]`)).toBeAttached();
}
