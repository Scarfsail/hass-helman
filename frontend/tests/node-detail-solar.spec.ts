import { prepareNodeDetailPage, mountSimpleCard, liveFigures, onDashboard, expectShowMore } from "./support/node-detail-harness";
import { cardTree, forecastPayload, scheduleSlots } from "./support/payload-builders";
import type { ForecastPayload, ForecastStatus, ScheduleActionDTO, SchedulePayload, ScheduleSlotDTO, SnowCoverDTO, CorrectionLayersDTO } from "../cards/helman-api";
import { test, expect, type Locator, type Page } from "@playwright/test";
import { formatKwh } from "../cards/shared/format";

/**
 * The solar node detail on the simple card.
 *
 * Mounted on the real `helman-simple-card` against a fake backend that answers
 * the device tree, `helman/get_node_detail` (the solar overview, its three
 * sections), the schedule and the forecast, at the fixed clock
 * (12:00 UTC). What is pinned is the shared visual language (a status pill,
 * the production curve, the Now/Today flow from the strings around the panel,
 * answer tiles), the disclosure contract (the pictures open the questions
 * they absorb, one open answer under the tiles, today's production read on
 * opening, today's flows and the strings' energy only once Today is chosen)
 * and the solar answers' honesty: actual and forecast compared over the same
 * elapsed slots, gaps kept as gaps, night
 * without a failure, a zero forecast without a percentage, an export cap and
 * DC above the AC rating without a curtailment or clipping claim, unequal
 * strings without a fault, and unresolved solar kept rather than forced into a
 * destination.
 */


const DAY = "2026-10-21";
const DAY_START = Date.parse(`${DAY}T00:00:00Z`);
const SLOT_MS = 15 * 60_000;
const NOW = Date.parse(`${DAY}T12:00:00Z`);
/** Days 0..5 have a forecast; the seventh day of the outlook has none. */
const DAY_FACTORS = [1, 1.1, 0.4, 0.8, 1, 0.6];
const CORRECTION = 0.9;
const ACTUAL_SHARE = 0.92;

type Variant = {
    profile?: boolean;
    /** The solar meter's state, W. */
    power?: string;
    /** The sun is up from 13:00 to 20:00, so 12:00 is before sunrise. */
    night?: boolean;
    exportLimit?: string;
    forecastFails?: boolean;
    /** The forecast's status, as at startup. */
    forecastStatus?: ForecastStatus;
    /** The destinations: complete with some unresolved, battery-only export, or unavailable. */
    destinations?: "normal" | "batteryExport" | "unavailable";
    /** The solar export had no export rate, so its money is unknown. */
    unpricedExport?: boolean;
    /** No export price is configured: the destinations carry no price unit. */
    noPriceUnit?: boolean;
    /** The production section's request fails. */
    sectionFails?: boolean;
    /** The inverter reports off-grid operation. */
    offGrid?: boolean;
    /** No five-minute bucket has both strings recorded yet. */
    noCommonStrings?: boolean;
    /** The solar power sensor's unit. */
    powerUnit?: string;
    /** The grid imports while the battery charges. */
    gridImporting?: boolean;
    /** The profile maps one string only. */
    singleString?: boolean;
    /** The power section has no total meter reading, only the strings. */
    noTotal?: boolean;
    /** The production section's sensor is in a unit that is not power. */
    productionUnit?: boolean;
    /** The house and battery meters' states, W. */
    house?: string;
    battery?: string;
    /** The viewer is an admin. */
    admin?: boolean;
    /** Today's forecast after each correction layer is on the forecast response. */
    correctionLayers?: boolean;
    /** Snow cover: on per string, on for the whole array only, or on with no snow. */
    snow?: "strings" | "total" | "clear";
    /** A snow button press the backend refuses. */
    pressFails?: boolean;
    /** No forecast for tomorrow. */
    noTomorrow?: boolean;
};

/** Snow on the panels since the 19th: string 1 30 %, string 2 97 %, 67 % overall, clear on Friday. */
const SNOW_COVER: SnowCoverDTO = {
    coverPct: 67, strings: { "1": 30, "2": 97 }, source: "weather",
    episodeStart: "2026-10-19T06:00:00+00:00", expectedClear: "2026-10-23T11:00:00+00:00",
    setButtonEntityId: "button.helman_solar_snow_set", clearButtonEntityId: "button.helman_solar_snow_clear",
};
const SNOW_COVERS: Record<NonNullable<Variant["snow"]>, SnowCoverDTO> = {
    strings: SNOW_COVER,
    total: { ...SNOW_COVER, strings: { total: 67 } },
    clear: { ...SNOW_COVER, coverPct: 0, strings: { "1": 0, "2": 0 }, source: null, episodeStart: null, expectedClear: null },
};
/** The share of the forecast snow leaves, today and the next two days, from now on. */
const SNOW_LEFT = [0.33, 0.33, 0.6];

/** A snow day: raw 17.9 kWh, the slot profile −4 %, snow −44 %, the live day ratio −12 %. */
const CORRECTION_LAYERS: CorrectionLayersDTO = { rawWh: 17900, profiledWh: 17200, snowAwareWh: 9600, finalWh: 8450 };

/** Raw forecast Wh for the slot starting at `ms`. */
function rawWh(ms: number, night: boolean): number {
    const day = Math.floor((ms - DAY_START) / 86_400_000);
    const factor = DAY_FACTORS[day];
    if (factor === undefined) return NaN;
    const hour = ((ms - DAY_START) % 86_400_000) / 3_600_000;
    const [rise, set] = night ? [13, 20] : [6, 18];
    return hour >= rise && hour < set ? Math.round(1650 * factor * Math.sin(Math.PI * (hour - rise) / (set - rise))) : 0;
}

/** The forecast points; with `snow`, the adjusted ones carry the snow and `snowFree` the same without it. */
function forecastPoints(night: boolean, snow = false) {
    const raw: Array<{ timestamp: string; value: number }> = [];
    const adjusted: Array<{ timestamp: string; value: number }> = [];
    const snowFree: Array<{ timestamp: string; value: number }> = [];
    const actual: Array<{ timestamp: string; value: number }> = [];
    for (let ms = DAY_START; ; ms += SLOT_MS) {
        const wh = rawWh(ms, night);
        if (Number.isNaN(wh)) break;
        const timestamp = new Date(ms).toISOString().replace(".000Z", "+00:00");
        const left = snow && ms >= NOW ? SNOW_LEFT[Math.floor((ms - DAY_START) / 86_400_000)] ?? 1 : 1;
        raw.push({ timestamp, value: wh });
        adjusted.push({ timestamp, value: wh * CORRECTION * left });
        if (snow) snowFree.push({ timestamp, value: wh * CORRECTION });
        if (ms + SLOT_MS <= NOW) actual.push({ timestamp, value: wh * CORRECTION * ACTUAL_SHARE });
    }
    return { raw, adjusted, snowFree, actual };
}

/** The points without tomorrow's, when `drop`. */
function withoutTomorrow(points: ReturnType<typeof forecastPoints>, drop: boolean): ReturnType<typeof forecastPoints> {
    if (!drop) return points;
    const tomorrow = (point: { timestamp: string }) => Math.floor((Date.parse(point.timestamp) - DAY_START) / 86_400_000) === 1;
    return { raw: points.raw.filter((p) => !tomorrow(p)), adjusted: points.adjusted.filter((p) => !tomorrow(p)), snowFree: points.snowFree.filter((p) => !tomorrow(p)), actual: points.actual };
}

declare global {
    interface Window {
        __SolarHass: any;
        __SolarRequests: Array<{ type: string; node?: string; section?: string }>;
    }
}

async function mount(page: Page, variant: Variant = {}): Promise<void> {
    await prepareNodeDetailPage(page);
    await page.evaluate(({ v, points, tree, forecastDefaults, scheduleDefaults, correctionLayers, snowCovers }) => {
        const profile = v.profile !== false;
        const s = window.__nodeDetailState;
        const night = !!v.night;
        const telemetry: Record<string, [string, string, string?]> = {
            pv_power_1: ["sensor.solax_pv_power_1", night ? "0" : "2400", "W"],
            pv_power_2: ["sensor.solax_pv_power_2", night ? "0" : "1800", "W"],
            pv_voltage_1: ["sensor.solax_pv_voltage_1", "412.3", "V"],
            pv_voltage_2: ["sensor.solax_pv_voltage_2", "388.1", "V"],
            pv_current_1: ["sensor.solax_pv_current_1", "5.8", "A"],
            pv_current_2: ["sensor.solax_pv_current_2", "4.6", "A"],
            shade_fix_pv1: ["select.solax_shadow_fix_function_level_pv1_gmppt", "Off"],
            shade_fix_pv2: ["select.solax_shadow_fix_function_level_pv2_gmppt", "Off"],
            rated_power: ["sensor.solax_inverter_power_type", "10000", "W"],
            mppt_count: ["sensor.solax_inverter_mppt_count", "2"],
            pv_power_limit: ["number.solax_remotecontrol_pv_power_limit", "30000", "W"],
            export_limit: ["number.solax_export_control_user_limit", v.exportLimit ?? "9900", "W"],
            use_mode: ["select.solax_charger_use_mode", "Self Use Mode"],
            manual_mode: ["select.solax_manual_mode_select", "Stop Charge and Discharge"],
            run_mode: ["sensor.solax_run_mode", v.offGrid ? "Off-Grid" : "Normal Mode"],
        };
        const states: Record<string, unknown> = {
            "sensor.solar": s(v.power ?? (night ? "0" : "4200"), v.powerUnit ?? "W"),
            "sensor.grid": s(v.gridImporting ? "2000" : "-300", "W"),
            "sensor.battery": s(v.battery ?? "1500", "W"),
            "sensor.house": s(v.house ?? "1200", "W"),
            "sensor.solar_today": s(night ? "0.0" : "18.4", "kWh"),
            "sensor.export_today": s("7.6", "kWh"),
            "sensor.solar_total": s("51715.3", "kWh"),
        };
        const entities: Record<string, string | null> = {
            power: "sensor.solar", today_energy: "sensor.solar_today",
            today_export: "sensor.export_today", lifetime_energy: "sensor.solar_total",
        };
        if (v.singleString) {
            for (const key of ["pv_power_2", "pv_voltage_2", "pv_current_2", "shade_fix_pv2"]) delete telemetry[key];
        }
        if (profile) {
            for (const [key, [entityId, state, unit]] of Object.entries(telemetry)) {
                entities[key] = entityId;
                states[entityId] = s(state, unit, { friendly_name: key.replace(/_/g, " ") });
            }
        }
        const period = { start: "2026-10-21T00:00:00+00:00", end: "2026-10-22T00:00:00+00:00" };
        const overview = {
            node: "solar",
            asOf: "2026-10-21T12:00:00+00:00",
            profile: profile ? { id: "solax_inverter", label: "SolaX inverter" } : null,
            entities,
            strings: !profile ? [] : v.singleString ? [1] : [1, 2],
            configuredMaxPowerW: 11600,
            maxAllowedExportPower: 9900,
            condition: v.offGrid ? { kind: "off_grid", runMode: "Off-Grid", entityId: "sensor.solax_run_mode" } : null,
            sections: ["production", "power", "destinations"],
        };
        const day = (bucketsW: Array<[string, number]>) => ({
            entityId: "sensor.x", unit: "W", source: "statistics", extrema: "bucket_statistics", bucketMinutes: 5,
            points: bucketsW.map(([start, mean]) => ({ start, mean, min: mean, max: mean, coverage: 1 })),
            mean: null, min: 0, minAt: null,
            max: Math.max(...bucketsW.map(([, w]) => w)),
            maxAt: bucketsW.reduce((best, item) => (item[1] > best[1] ? item : best))[0],
            coverage: 0.98,
        });
        // Recorded from 06:00 with a gap from 10:00 to 11:00, the peak at 11:30.
        const recorded: Array<[string, number]> = [];
        for (let ms = Date.parse("2026-10-21T06:00:00Z"); ms < Date.parse("2026-10-21T12:00:00Z"); ms += 300_000) {
            const at = new Date(ms).toISOString().replace(".000Z", "+00:00");
            const hour = (ms - Date.parse("2026-10-21T00:00:00Z")) / 3_600_000;
            if (hour >= 10 && hour < 11) continue;
            recorded.push([at, night ? 0 : at === "2026-10-21T11:30:00+00:00" ? 7800 : Math.round(6000 * Math.sin(Math.PI * (hour - 6) / 12))]);
        }
        const production = {
            node: "solar", section: "production", asOf: "2026-10-21T12:00:00+00:00", period,
            unit: v.productionUnit ? "MJ" : "W",
            power: v.productionUnit ? null : day(recorded),
        };
        // Five-minute means along yesterday afternoon's and this morning's curve, the second string smaller.
        const curve = (peak: number): Array<[string, number]> => {
            const rows: Array<[string, number]> = [];
            for (let ms = Date.parse("2026-10-20T12:00:00Z"); ms < Date.parse("2026-10-21T12:00:00Z"); ms += 300_000) {
                const hour = ((ms - Date.parse("2026-10-21T00:00:00Z")) / 3_600_000 + 24) % 24;
                rows.push([new Date(ms).toISOString().replace(".000Z", "+00:00"), Math.max(0, Math.round(peak * Math.sin(Math.PI * (hour - 6) / 12)))]);
            }
            return rows;
        };
        const power = {
            node: "solar", section: "power", asOf: "2026-10-21T12:00:00+00:00",
            period: { start: "2026-10-20T12:00:00+00:00", end: "2026-10-21T12:00:00+00:00" },
            power: v.noTotal ? null : day(curve(5900)), unit: v.noTotal ? null : "W",
            strings: {
                "1": { entityId: "sensor.solax_pv_power_1", unit: "W", day: day(curve(3500)) },
                "2": v.singleString ? null : { entityId: "sensor.solax_pv_power_2", unit: "W", day: day(curve(2400)) },
            },
            energy: {
                strings: { "1": { kwh: 10.9, coverage: 0.98 }, "2": { kwh: 7.1, coverage: 0.95 } },
                common: v.noCommonStrings
                    ? { strings: [1, 2], coverage: 0, kwh: { "1": 0, "2": 0 } }
                    : { strings: [1, 2], coverage: 0.93, kwh: { "1": 10.4, "2": 6.9 } },
            },
        };
        const charge = {
            chargedKwh: 6.0, solarKwh: 4.2, gridKwh: 1.5, unknownKwh: 0.3, gridPricedKwh: 1.0, gridTariffKwh: 0, gridUnpricedKwh: 0.5,
            solarPricedKwh: 4.2, solarUnpricedKwh: 0, paidRate: 4.0, forgoneRate: 1.2, paidCost: 4.0, forgoneValue: 5.04,
        };
        const destinationsDTO = v.destinations === "batteryExport"
            ? {
                producedKwh: 5.0, attributedKwh: 5.0, unattributedKwh: 0, houseKwh: 1.0, batteryKwh: 0, exportKwh: 0,
                unresolvedKwh: 4.0, measuredExportKwh: 3.0, otherExportKwh: 3.0, exportMoney: 0, exportPricedKwh: 0,
            }
            : {
                producedKwh: 18.0, attributedKwh: 17.0, unattributedKwh: 1.0, houseKwh: 6.5, batteryKwh: 4.2, exportKwh: 5.8,
                unresolvedKwh: 1.5, measuredExportKwh: 7.4, otherExportKwh: 1.6,
                ...(v.unpricedExport ? { exportMoney: null, exportPricedKwh: 0 } : { exportMoney: 7.25, exportPricedKwh: 5.8 }),
            };
        const destinations = {
            node: "solar", section: "destinations", asOf: "2026-10-21T12:00:00+00:00", period,
            priceUnit: v.noPriceUnit ? null : "CZK/kWh", complete: false,
            unavailable: v.destinations === "unavailable" ? "no_house_meter" : null,
            destinations: v.destinations === "unavailable" ? null : destinationsDTO,
            charge: v.destinations === "unavailable" ? null : charge,
        };
        const sections: Record<string, unknown> = { production, power, destinations };
        const slots: ScheduleSlotDTO[] = [];
        const start = Date.parse("2026-10-21T11:45:00Z");
        for (let i = 0; i < 36 * 4; i += 1) {
            const at = new Date(start + i * 900_000);
            const id = at.toISOString().replace(".000Z", "+00:00");
            const hour = at.getUTCHours() + (at.getUTCDate() - 21) * 24;
            const action: ScheduleActionDTO = hour >= 12 && hour < 13 ? { kind: "stop_export", setBy: "automation" } : { kind: "normal", setBy: "automation" };
            slots.push({ id, controllables: { inverter: action } });
        }
        const schedule: SchedulePayload = {
            ...scheduleDefaults,
            executionEnabled: true,
            slots,
            runtime: {
                activeSlotId: "2026-10-21T12:00:00+00:00",
                controllables: { inverter: { actionKind: "apply", outcome: "success", executedAction: { kind: "stop_export" }, reason: "scheduled" } },
            },
        };
        const forecast: ForecastPayload = {
            ...forecastDefaults,
            solar: {
                ...forecastDefaults.solar,
                status: v.forecastStatus ?? "available", unit: "Wh",
                actualHistory: points.actual, points: points.raw, adjustedPoints: points.adjusted,
                ...(points.snowFree.length ? { snowFreePoints: points.snowFree } : {}),
                biasCorrection: {
                    status: "applied", effectiveVariant: "adjusted",
                    explainability: { fallbackReason: null, trainedAt: "2026-10-21T03:00:00+00:00", usableDays: 21, droppedDays: 2 },
                    ...(v.correctionLayers ? { correctionLayers } : {}),
                    snowCover: v.snow ? snowCovers[v.snow] : null,
                },
            },
        };
        const inverter = window.__inverterOverview();
        window.__SolarHass = window.__configureNodeDetail({
            states, tree, overviews: { solar: overview, inverter }, sections: { solar: { ...sections, ...(v.sectionFails ? { production: "error" } : {}) } }, forecast: v.forecastFails ? "error" : forecast, schedule,
            hass: v.admin ? { user: { is_admin: true } } : {},
            replies: { call_service: () => { if (v.pressFails) throw new Error("Unable to find entity"); return null; } },
        });
        window.__SolarRequests = window.__NodeDetailRequests;
    }, { v: variant, points: withoutTomorrow(forecastPoints(!!variant.night, variant.snow === "strings" || variant.snow === "total"), !!variant.noTomorrow), tree: cardTree(), forecastDefaults: forecastPayload(), scheduleDefaults: scheduleSlots({ slotMinutes: 15 }), correctionLayers: CORRECTION_LAYERS, snowCovers: SNOW_COVERS });
    await mountSimpleCard(page);
}


const content = (page: Page) => page.locator("node-detail-solar-content");

test("solar Overview shows the P1 detail layout", async ({ page }) => {
    await mount(page);
    await page.locator(".node-cell:has(simple-card-solar)").click();
    const c = content(page);
    await expect(c.locator("[data-overview]")).toBeVisible();
    await expect(c.locator("helman-detail-headline")).toContainText("4.2 kW");
    await expect(c.locator("helman-flow-gauge")).toHaveCount(1);
});

test("solar headline, gauge and power card agree where the grid meter disagrees with the balance", async ({ page }) => {
    // 4.2 kW of solar, 1.2 kW of house and 1.5 kW of charge leave 1.5 kW to export; the grid meter reads 0.3 kW.
    await mount(page);
    await page.locator(".node-cell:has(simple-card-solar)").click();
    const figures = await liveFigures(page, "node-detail-solar-content", "solar");
    expect(figures).toMatchObject({ card: 4200, gauge: 4200 });
    expect(figures.headline).toContain("4.2 kW");
});

test("solar Overview shows the off-grid warning", async ({ page }) => {
    await mount(page, { offGrid: true });
    await page.locator(".node-cell:has(simple-card-solar)").click();
    const overview = content(page).locator("[data-overview]");
    await expect(overview).toContainText("off-grid operation");
});

test("solar names its inverter rating, shows both strings, and routes a destination", async ({ page }) => {
    await mount(page);
    await page.locator(".node-cell:has(simple-card-solar)").click();
    const c = content(page);
    await expect(c.locator("helman-detail-headline")).toContainText("42% of the 10.0 kW inverter rating");
    await expect(c.locator("[data-string]")).toHaveCount(2);
    await c.locator('helman-flow-gauge button').first().click();
    await expect(page.locator("node-detail-house-content")).toHaveCount(1);
});

test("solar headline opens its meter in Home Assistant", async ({ page }) => {
    await mount(page);
    await page.evaluate(() => { (window as any).__headlineInfo = []; document.addEventListener("hass-more-info", (e: Event) => (window as any).__headlineInfo.push((e as CustomEvent).detail.entityId)); });
    await page.locator(".node-cell:has(simple-card-solar)").click();
    await content(page).locator("helman-detail-headline [data-headline]").click();
    expect(await page.evaluate(() => (window as any).__headlineInfo)).toContain("sensor.solar");
});

// Forecast -------------------------------------------------------------------

test("solar Forecast header says what is still to come today and tomorrow, and the body its key moments", async ({ page }) => {
    await mount(page);
    await page.locator(".node-cell:has(simple-card-solar)").click();
    const section = content(page).locator("helman-detail-section[data-forecast]");
    const points = forecastPoints(false).adjusted;
    const kwh = (from: number, to: number) => points.filter((point) => Date.parse(point.timestamp) >= from && Date.parse(point.timestamp) < to)
        .reduce((sum, point) => sum + point.value, 0) / 1000;
    const rest = kwh(NOW, DAY_START + 86_400_000);
    const tomorrow = kwh(DAY_START + 86_400_000, DAY_START + 2 * 86_400_000);
    await expect(section.locator("[slot=summary]")).toHaveText(`≈ ${formatKwh(rest)} kWh still to come · tomorrow ${formatKwh(tomorrow)} kWh`);
    await expect(section.locator("[slot=summary] b")).toHaveCount(2);
    await expect(section.locator("[data-forecast-body]")).toHaveCount(0);
    // The production section is the body's alone: read once the section opens.
    expect(await page.evaluate(() => window.__SolarRequests.filter((r) => r.section === "production").length)).toBe(0);
    await section.locator("button").first().click();
    await expect(section.locator("[data-row=total] .value")).toHaveText(`≈ ${formatKwh(18.4 + rest)} kWh (18 so far + ${formatKwh(rest)} to come)`);
    await expect(section.locator("[data-row=peak] .value")).toHaveText("5.9 kW at 12:00");
    await expect(section.locator("[data-row=ends] .value")).toHaveText("≈ 18:00");
    await expect(section.locator("[data-row=versus]")).toHaveCount(0);
    // Without a gauge in the payload (the correction not applied), there is no gauge block.
    await expect(section.locator("[data-today-gauge]")).toHaveCount(0);
    await expect(section.locator("[data-days] [data-day]")).toHaveCount(5);
    await expect(section.locator("[data-days] [data-day]").first()).toContainText(`${formatKwh(tomorrow)} kWh`);
    const chart = section.locator("helman-day-line-chart");
    await expect(chart.locator("path.line")).toHaveCount(2);
    await expect(chart.locator("path.line.dashed")).toHaveCount(1);
    await expect(chart.locator("line.reference")).toHaveCount(1);
    await expect(chart.locator(".reference-label")).toContainText("10.0 kW");
    expect(await section.locator("helman-help-tip").evaluate((tip: any) => tip.explanation)).toContain("over the last 21 days");
    expect(await page.evaluate(() => window.__SolarRequests.filter((r) => r.section === "production").length)).toBe(1);
});

// History & statistics, Technical details -------------------------------------

async function openSolar(page: Page): Promise<void> {
    await page.locator(".node-cell:has(simple-card-solar)").click();
    await expect(content(page).locator("[data-overview]")).toBeVisible();
}

test("solar History header gives today's production, collapsed; the body has where it went, the last 24 hours' power and the lifetime total", async ({ page }) => {
    await mount(page);
    await openSolar(page);
    const section = content(page).locator("helman-detail-section[data-history]");
    await expect(section.locator("[slot=summary]")).toHaveText("18 kWh produced today");
    await expect(section.locator("[slot=summary] b")).toHaveText("18 kWh");
    await expect(section.locator("[data-history-body]")).toHaveCount(0);
    expect(await page.evaluate(() => window.__SolarRequests.some((r) => r.section === "destinations" || r.section === "power"))).toBe(false);
    await section.locator("button").first().click();
    await expect(section.locator("[data-row=used_house] .value")).toHaveText("6.5 kWh");
    await expect(section.locator("[data-row=stored_battery] .value")).toHaveText("4.2 kWh");
    await expect(section.locator("[data-row=sold_grid] .value")).toHaveText("5.8 kWh · ≈ 7.25 CZK");
    await expect(section.locator("[data-row=not_resolved] .value")).toHaveText("1.5 kWh");
    // Where it went adds up to the production the header gives.
    const parts = await section.locator("[data-destinations] .value").allTextContents();
    expect(parts.reduce((sum, text) => sum + parseFloat(text), 0)).toBeCloseTo(18, 5);
    // The total and each string, over the last 24 hours.
    await expect(section.locator(".section-title", { hasText: "Last 24 hours" })).toHaveCount(1);
    const chart = section.locator("helman-day-line-chart[data-power-chart]");
    await expect(chart.locator("path.line")).toHaveCount(3);
    expect(await chart.evaluate((el: any) => ({ series: el.series.map((series: any) => [series.key, series.color]), start: el.start, end: el.end, now: el.now }))).toEqual({
        series: [["total", "var(--helman-solar)"], ["pv1", "#fb8c00"], ["pv2", "#3949ab"]],
        start: Date.parse("2026-10-20T12:00:00Z"), end: Date.parse("2026-10-21T12:00:00Z"),
        // The window ends at the read: the now marker sits at its end.
        now: Date.parse("2026-10-21T12:00:00Z"),
    });
    await expect(chart.locator("[data-now]")).toHaveCount(1);
    await expect(section.locator("[data-row=lifetime] .value")).toHaveText("51.7 MWh");
});

test("solar History opens HA's history of the total and the strings from its chart", async ({ page }) => {
    await onDashboard(page);
    await mount(page);
    await openSolar(page);
    const section = content(page).locator("helman-detail-section[data-history]");
    await section.locator("button").first().click();
    await expect(section.locator("helman-day-line-chart[data-power-chart]")).toHaveCount(1);
    await expectShowMore(page, section.locator("[data-show-more]"), ["sensor.solar", "sensor.solax_pv_power_1", "sensor.solax_pv_power_2"]);
});

test("solar History points to the Forecast chart, and the pointer opens and scrolls to it", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 500 });
    await mount(page);
    await openSolar(page);
    const history = content(page).locator("helman-detail-section[data-history]");
    await history.locator("button").first().click();
    const pointer = history.locator("[data-forecast-pointer]");
    await expect(pointer).toHaveText("Today's actual vs forecast chart is in Forecast");
    const forecast = content(page).locator("helman-detail-section[data-forecast]");
    await expect(forecast.locator("[data-forecast-body]")).toHaveCount(0);
    await pointer.click();
    await expect(forecast.locator("helman-day-line-chart[data-forecast-chart]")).toBeVisible();
    await expect(forecast.locator("helman-day-line-chart[data-forecast-chart]")).toBeInViewport();
});

test("solar History has no Forecast pointer while the forecast cannot be loaded", async ({ page }) => {
    await mount(page, { forecastFails: true });
    await openSolar(page);
    const history = content(page).locator("helman-detail-section[data-history]");
    await history.locator("button").first().click();
    await expect(history.locator("[data-row=lifetime]")).toHaveCount(1);
    await expect(history.locator("[data-forecast-pointer]")).toHaveCount(0);
});

test("solar Forecast chart opens HA's history of the solar meter", async ({ page }) => {
    await onDashboard(page);
    await mount(page);
    await openSolar(page);
    const forecast = content(page).locator("helman-detail-section[data-forecast]");
    await forecast.locator("button").first().click();
    await expectShowMore(page, forecast.locator("[data-show-more]"), ["sensor.solar"]);
});

test("solar History sells kWh only when none of the export was priced", async ({ page }) => {
    await mount(page, { unpricedExport: true });
    await openSolar(page);
    const section = content(page).locator("helman-detail-section[data-history]");
    await section.locator("button").first().click();
    await expect(section.locator("[data-row=sold_grid] .value")).toHaveText("5.8 kWh");
});

test("solar History sells kWh only without an export price, even when nothing was sold", async ({ page }) => {
    await mount(page, { destinations: "batteryExport", noPriceUnit: true });
    await openSolar(page);
    const section = content(page).locator("helman-detail-section[data-history]");
    await section.locator("button").first().click();
    await expect(section.locator("[data-row=sold_grid] .value")).toHaveText(`${formatKwh(0)} kWh`);
});

test("solar History charts the total alone with one string", async ({ page }) => {
    await mount(page, { singleString: true });
    await openSolar(page);
    const section = content(page).locator("helman-detail-section[data-history]");
    await section.locator("button").first().click();
    await expect(section.locator("[data-row=lifetime]")).toHaveCount(1);
    const chart = section.locator("helman-day-line-chart[data-power-chart]");
    await expect(chart.locator("path.line")).toHaveCount(1);
    expect(await chart.evaluate((el: any) => el.series.map((series: any) => series.key))).toEqual(["total"]);
});

test("solar History charts the one string without a total meter", async ({ page }) => {
    await mount(page, { singleString: true, noTotal: true });
    await openSolar(page);
    const section = content(page).locator("helman-detail-section[data-history]");
    await section.locator("button").first().click();
    const chart = section.locator("helman-day-line-chart[data-power-chart]");
    await expect(chart.locator("path.line")).toHaveCount(1);
    expect(await chart.evaluate((el: any) => el.series.map((series: any) => series.key))).toEqual(["pv1"]);
});

test("solar Technical details compares the raw and corrected forecast for an admin", async ({ page }) => {
    await mount(page, { admin: true });
    await openSolar(page);
    const section = content(page).locator("helman-detail-section[data-technical]");
    await section.locator("button").first().click();
    await expect(section.locator("[data-row=correction]")).toHaveCount(0);
    await expect(section.locator("[data-row=live-day-ratio]")).toHaveCount(0);
    await expect(section.locator("[data-row=bias-status] .value")).toHaveText("applied");
    await expect(section.locator("[data-row=bias-days] .value")).toHaveText("21");
    await expect(section.locator("[data-row=raw] .value")).toContainText("kWh");
    await expect(section.locator("[data-row=corrected] .value")).toContainText("kWh");
    await expect(section.locator("[data-entities]")).toHaveCount(1);
    await expect(section.locator('[data-entities] [data-entity="sensor.solar"]')).toHaveCount(1);
    await expect(section.locator('[data-entities] [data-entity="sensor.solar_today"]')).toHaveCount(1);
});

async function openForecast(page: Page, variant: Variant) {
    await mount(page, variant);
    await openSolar(page);
    const section = content(page).locator("helman-detail-section[data-forecast]");
    await section.locator("button").first().click();
    return section;
}

test("solar Forecast shows today's forecast corrections as rows between the chart and the summary rows", async ({ page }) => {
    const section = await openForecast(page, { correctionLayers: true });
    const block = section.locator("[data-corrections]");
    await expect(block).toHaveCount(1);
    expect(await section.evaluate((el) => {
        const order = [...el.querySelectorAll("helman-day-line-chart, [data-corrections], [data-row=total]")];
        return order.map((node) => node.matches("[data-corrections]") ? "corrections" : node.matches("[data-row]") ? "rows" : "chart");
    })).toEqual(["chart", "corrections", "rows"]);
    // The title line carries the column titles.
    const head = section.locator(".section-title", { hasText: "Forecast corrections" });
    await expect(head).toHaveCount(1);
    await expect(head.locator(".ledger-column")).toHaveText(["correction", "Forecast"]);
    // Collapsed: the raw forecast with the total correction, then the corrected forecast.
    const raw = block.locator("[data-layer=raw]");
    await expect(raw).toHaveAttribute("aria-expanded", "false");
    await expect(raw.locator(".correction")).toHaveText(/^−9\.4 kWh\s*−53 %$/);
    await expect(raw.locator(".metric-chip")).toHaveText("17.9 kWh");
    await expect(block.locator("[data-layer=slots], [data-layer=snow], [data-layer=live]")).toHaveCount(0);
    await expect(block.locator("[data-layer=result] .metric-label")).toHaveText("Corrected forecast");
    const corrected = (await block.locator("[data-layer=result] .metric-chip").textContent())!.trim();
    // A click opens a row per layer, the corrected forecast still closing them.
    await raw.click();
    await expect(raw).toHaveAttribute("aria-expanded", "true");
    await expect(block.locator("[data-layer=slots] .correction")).toHaveText(/^−700 Wh\s*−4 %$/);
    await expect(block.locator("[data-layer=snow] .correction")).toHaveText(/^−7\.6 kWh\s*−44 %$/);
    await expect(block.locator("[data-layer=snow] .metric-chip")).toHaveText("9.6 kWh");
    await expect(block.locator("[data-layer=live] .correction")).toHaveText(/−12 %$/);
    await expect(block.locator("[data-layer=live] .metric-chip")).toHaveText(corrected);
    expect(await block.locator(".row").evaluateAll((rows) => rows.map((row) => row.getAttribute("data-layer"))))
        .toEqual(["raw", "slots", "snow", "live", "result"]);
    await expect(section.locator("[data-today-gauge]")).toHaveCount(0);
});

test("solar Forecast's corrections start collapsed on every open", async ({ page }) => {
    let section = await openForecast(page, { correctionLayers: true });
    await section.locator("[data-corrections] [data-layer=raw]").click();
    await expect(section.locator("[data-corrections] [data-layer=live]")).toHaveCount(1);
    section = await openForecast(page, { correctionLayers: true });
    await expect(section.locator("[data-corrections] [data-layer=raw]")).toHaveAttribute("aria-expanded", "false");
    await expect(section.locator("[data-corrections] [data-layer=live]")).toHaveCount(0);
});

test("solar Forecast fits the correction rows in a narrow dialog, lined up under their titles", async ({ page }) => {
    for (const width of [490, 360]) {
        await page.setViewportSize({ width, height: 900 });
        const section = await openForecast(page, { correctionLayers: true });
        const block = section.locator("[data-corrections]");
        await block.locator("[data-layer=raw]").click();
        expect(await block.locator(".row").evaluateAll((rows) => rows.filter((row) => row.scrollWidth > row.clientWidth).length)).toBe(0);
        const right = async (locator: Locator) => { const box = (await locator.boundingBox())!; return box.x + box.width; };
        const [correctionTitle, forecastTitle] = await Promise.all(
            [0, 1].map((index) => right(section.locator(".corrections-head .ledger-column").nth(index))));
        for (const layer of ["raw", "slots", "snow", "live"]) {
            expect(await right(block.locator(`[data-layer=${layer}] .correction`))).toBeCloseTo(correctionTitle, 0);
            expect(await right(block.locator(`[data-layer=${layer}] .metric-chip`))).toBeCloseTo(forecastTitle, 0);
        }
    }
});

test("solar Forecast without correction layers shows no corrections block", async ({ page }) => {
    const section = await openForecast(page, {});
    await expect(section.locator("helman-day-line-chart")).toHaveCount(1);
    await expect(section.locator("[data-corrections]")).toHaveCount(0);
});

test("solar Technical details is not rendered for a non-admin", async ({ page }) => {
    await mount(page);
    await openSolar(page);
    await expect(content(page).locator("helman-detail-section[data-history]")).toHaveCount(1);
    await expect(content(page).locator("helman-detail-section[data-technical]")).toHaveCount(0);
});

// Snow cover -------------------------------------------------------------------

/** The snow buttons pressed, as their entity ids. */
const pressed = (page: Page) => page.evaluate(() => window.__SolarRequests
    .filter((r: any) => r.type === "call_service" && r.domain === "button" && r.service === "press")
    .map((r: any) => r.service_data.entity_id));

test("solar Overview shows each string's snow cover, the snow chip and Panels are clear during snow", async ({ page }) => {
    await mount(page, { snow: "strings" });
    await openSolar(page);
    const c = content(page);
    await expect(c.locator("[data-string]")).toHaveCount(2);
    await expect(c.locator("[data-snow-cover]")).toHaveText(["❄ 30 % covered", "❄ 97 % covered"]);
    await expect(c.locator("[data-snow-cover='2'] .meter-fill")).toHaveAttribute("style", /width: 97%/);
    await expect(c.locator("[data-overall]")).toHaveCount(0);
    await expect(c.locator("[data-snow-chip]")).toHaveText("❄ Snow on panels · 67 % · since 19 Oct");
    await expect(c.locator("[data-snow-note]")).toHaveText("Snowfall in the weather forecast, measured by production in daylight. Expected clear ≈ Fri 11:00.");
    await expect(c.locator("[data-snow-set]")).toHaveCount(0);
    await c.locator("[data-snow-clear]").click();
    await expect.poll(() => pressed(page)).toEqual(["button.helman_solar_snow_clear"]);
});

test("solar Overview without snow offers only a quiet Snow on panels", async ({ page }) => {
    await mount(page, { snow: "clear" });
    await openSolar(page);
    const c = content(page);
    await expect(c.locator("[data-string]")).toHaveCount(2);
    await expect(c.locator("[data-snow-cover], [data-snow-chip], [data-snow-clear], [data-overall]")).toHaveCount(0);
    await expect(c.locator("[data-snow-set]")).toHaveText("❄ Snow on panels");
    await expect(c.locator("[data-snow-set]")).toHaveClass("outline-button");
    await c.locator("[data-snow-set]").click();
    await expect.poll(() => pressed(page)).toEqual(["button.helman_solar_snow_set"]);
});

for (const [name, variant] of [["strings facing different ways", { snow: "total" }], ["a single string", { snow: "strings", singleString: true }]] as Array<[string, Variant]>) {
    test(`solar Overview shows the snow cover in one Overall row for ${name}`, async ({ page }) => {
        await mount(page, variant);
        await openSolar(page);
        const c = content(page);
        await expect(c.locator("[data-overall]")).toContainText("Overall");
        await expect(c.locator("[data-overall]")).toContainText("4.2 kW");
        await expect(c.locator("[data-snow-cover]")).toHaveText(["❄ 67 % covered"]);
    });
}

test("solar snow cover stays out of a dialog when snow cover is off", async ({ page }) => {
    await mount(page);
    await openSolar(page);
    await expect(content(page).locator("[data-snow-cover], [data-snow-chip], [data-snow-set], [data-snow-clear]")).toHaveCount(0);
});

test("solar Forecast draws the without-snow line and hatches what snow takes, only during snow", async ({ page }) => {
    const section = await openForecast(page, { snow: "strings" });
    const chart = section.locator("helman-day-line-chart");
    await expect(chart.locator("path.line.dashed[data-series=snow_free]")).toHaveCount(1);
    await expect(chart.locator(".legend")).toContainText("without snow");
    // Tomorrow and the day after carry snow; their totals stay snow-aware.
    const { adjusted, snowFree } = forecastPoints(false, true);
    const day = (points: typeof adjusted, offset: number) => points.filter((point) => {
        const ms = Date.parse(point.timestamp) - DAY_START;
        return ms >= offset * 86_400_000 && ms < (offset + 1) * 86_400_000;
    }).reduce((sum, point) => sum + point.value, 0) / 1000;
    const days = section.locator("[data-days] [data-day]");
    await expect(days.nth(0)).toContainText(`${formatKwh(day(adjusted, 1))} kWh`);
    await expect(days.nth(0).locator("[data-snow-lost]")).toHaveCount(1);
    await expect(days.nth(1).locator("[data-snow-lost]")).toHaveCount(1);
    await expect(days.nth(2).locator("[data-snow-lost]")).toHaveCount(0);
    const loss = day(snowFree, 1) - day(adjusted, 1) + day(snowFree, 2) - day(adjusted, 2);
    await expect(section.locator("[data-snow-loss]")).toHaveText(`❄ Snow takes about ${formatKwh(loss)} kWh over the next 2 days`);
});

test("solar Forecast counts calendar days to the last day snow takes from", async ({ page }) => {
    const section = await openForecast(page, { snow: "strings", noTomorrow: true });
    const { adjusted, snowFree } = forecastPoints(false, true);
    const day = (points: typeof adjusted, offset: number) => points.filter((point) => {
        const ms = Date.parse(point.timestamp) - DAY_START;
        return ms >= offset * 86_400_000 && ms < (offset + 1) * 86_400_000;
    }).reduce((sum, point) => sum + point.value, 0) / 1000;
    // Tomorrow has no forecast; the day after is still two days out.
    await expect(section.locator("[data-days] [data-day]").nth(0).locator("[data-snow-lost]")).toHaveCount(1);
    await expect(section.locator("[data-snow-loss]")).toHaveText(`❄ Snow takes about ${formatKwh(day(snowFree, 2) - day(adjusted, 2))} kWh over the next 2 days`);
});

test("solar Overview shows why a snow button press failed", async ({ page }) => {
    await mount(page, { snow: "strings", pressFails: true });
    await openSolar(page);
    const c = content(page);
    await expect(c.locator("[data-error]")).toHaveCount(0);
    await c.locator("[data-snow-clear]").click();
    await expect(c.locator("[data-snow] [data-error]")).toHaveText("Unable to find entity");
    await expect(c.locator("[data-snow-clear]")).toBeEnabled();
});

test("solar Forecast without snow has no without-snow line and no hatched days", async ({ page }) => {
    const clear = await openForecast(page, { snow: "clear" });
    await expect(clear.locator("[data-days] [data-day]")).toHaveCount(5);
    await expect(clear.locator("helman-day-line-chart path.line[data-series=snow_free]")).toHaveCount(0);
    await expect(clear.locator("[data-snow-lost], [data-snow-loss]")).toHaveCount(0);
});
