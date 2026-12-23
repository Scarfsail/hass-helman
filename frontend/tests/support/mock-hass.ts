import type { Page } from "@playwright/test";

import { FIXED_TODAY, installFixedClock } from "./fixed-clock";
import { configDoc, configSnapshot, forecastPayload, inspectorDay, scheduleSlots, treePayload, type InspectorDayOverrides } from "./payload-builders";
import type { ConfigDocument, ForecastPayload, InspectorPayload, SchedulePayload } from "../../cards/helman-api";

export type MockRequest = { type: string; [key: string]: unknown };
export type MockReply = unknown | Error | ((request: MockRequest) => unknown | Promise<unknown>);
export type MockReplies = Record<string, MockReply>;

/**
 * Replies a spec hands a mount helper: plain data, or a function the page runs
 * on an argument to build them. It runs in the page, so it cannot close over
 * anything in the spec, and it is where a spec's page-side setup (counters,
 * held promises, element stubs) goes too.
 */
export type PageReplies<A> = MockReplies | ((arg: A) => MockReplies);
export type SerializedReplies = { data: MockReplies } | { source: string };

/** Ready to cross into the page, where `window.__pageReplies` builds them back. */
export function serializeReplies<A>(replies: PageReplies<A> = {}): SerializedReplies {
    return typeof replies === "function" ? { source: replies.toString() } : { data: replies };
}

/** What `window.__mockHass` hands a card: the router, and the connection it subscribes through. */
export interface MockHass {
    callWS: (request: MockRequest) => Promise<unknown>;
    setReply: (command: string, response: MockReply) => void;
    connection: {
        sendMessagePromise: (request: MockRequest) => Promise<unknown>;
        subscribeMessage: (listener: (message: unknown) => void, request: MockRequest) => Promise<() => void>;
        addEventListener: (event: string, listener: () => void) => void;
        removeEventListener: (event: string, listener: () => void) => void;
    };
}

declare global {
    interface Window {
        __inspectorDayBase: InspectorPayload;
        __inspectorDay: typeof inspectorDay;
        __configDocBase: ConfigDocument;
        __configRevision: (config: unknown) => string;
        __mockRequests: MockRequest[];
        __setMockReply: (hass: { callWS: (request: MockRequest) => Promise<unknown> }, command: string, response: MockReply) => void;
        __clearMockReply: (hass: { callWS: (request: MockRequest) => Promise<unknown> }, command: string) => void;
        __mockHass: (overrides?: MockReplies, onRequest?: (request: MockRequest) => void) => MockHass;
        /** Home Assistant is back on the connection it had. Answers how many listened. */
        __fireReconnected: () => number;
        /** The replies `serializeReplies` sent over, built in the page. */
        __pageReplies: (replies: SerializedReplies, arg: unknown) => MockReplies;
        /** An admin's `hass` in `language`, answering through the shared router. */
        __adminHass: (overrides?: MockReplies, language?: string) => MockHass & {
            language: string;
            locale: { language: string };
            user: { is_admin: boolean };
        };
    }
}

/** Install the shared router in the page, where override closures and counters live. */
export async function installMockHass(page: Page): Promise<void> {
    const fixtureDefaults = {
        schedule: scheduleSlots({ slotMinutes: 15 }),
        tree: treePayload(),
        forecast: forecastPayload(),
        config: JSON.stringify(configSnapshot(configDoc())),
        inspector: JSON.stringify(inspectorDay()),
    };
    await page.evaluate(({ schedule, tree, forecast, config, inspector }) => {
        if (typeof window.__mockHass === "function") return;
        window.__mockRequests = [];
        window.__pageReplies = (replies, arg) => "data" in replies
            ? replies.data
            : (new Function("arg", `return (${replies.source})(arg);`) as (arg: unknown) => MockReplies)(arg);
        window.__inspectorDayBase = JSON.parse(inspector) as InspectorPayload;
        window.__inspectorDay = ({ range, series, totals, availability, ...overrides } = {}) => ({
            ...window.__inspectorDayBase,
            ...overrides,
            range: { ...window.__inspectorDayBase.range, ...range },
            series: { ...window.__inspectorDayBase.series, ...series },
            totals: { ...window.__inspectorDayBase.totals, ...totals },
            availability: { ...window.__inspectorDayBase.availability, ...availability },
        });
        window.__configDocBase = (JSON.parse(config) as { config: ConfigDocument }).config;
        window.__configRevision = (value: unknown): string => {
            const canonical = (item: unknown): unknown => {
                if (Array.isArray(item)) return item.map(canonical);
                if (item && typeof item === "object") return Object.fromEntries(
                    Object.entries(item).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => [key, canonical(child)]),
                );
                return item;
            };
            return JSON.stringify(canonical(value));
        };
        const listeners: Array<(message: unknown) => void> = [];
        const readyListeners = new Set<() => void>();
        window.__fireReconnected = () => {
            const heard = [...readyListeners];
            for (const listener of heard) listener();
            return heard.length;
        };
        const controls = new WeakMap<Function, { set: (command: string, response: MockReply) => void; clear: (command: string) => void }>();
        window.__setMockReply = (hass, command, response) => {
            const control = controls.get(hass.callWS);
            if (!control) throw new Error("Home Assistant mock does not use the shared router");
            control.set(command, response);
        };
        window.__clearMockReply = (hass, command) => {
            const control = controls.get(hass.callWS);
            if (!control) throw new Error("Home Assistant mock does not use the shared router");
            control.clear(command);
        };
        window.__fireDataChanged = (kind: string, revision?: string) => {
            for (const listener of [...listeners]) listener({ kind, revision });
        };
        window.__mockHass = (overrides = {}, onRequest) => {
            let storedConfig = structuredClone(window.__configDocBase);
            const reply = async (request: MockRequest): Promise<unknown> => {
                window.__mockRequests.push(structuredClone(request));
                onRequest?.(request);
                const command = request.type;
                if (!Object.prototype.hasOwnProperty.call(overrides, command)) {
                    if (command === "helman/get_config") return {
                        config: storedConfig, revision: window.__configRevision(storedConfig),
                    };
                    if (command === "helman/save_config") {
                        if (request.expected_revision !== undefined && request.expected_revision !== window.__configRevision(storedConfig)) {
                            return { success: false, conflict: true, config: storedConfig, revision: window.__configRevision(storedConfig) };
                        }
                        storedConfig = { ...(request.config as ConfigDocument), config_version: window.__configDocBase.config_version };
                        return { success: true, validation: { valid: true, errors: [], warnings: [] },
                            reloadStarted: true, config: storedConfig, revision: window.__configRevision(storedConfig) };
                    }
                }
                const served = async (name: string, message: MockRequest): Promise<unknown> => {
                    const response = Object.prototype.hasOwnProperty.call(overrides, name)
                        ? overrides[name]
                        : Object.prototype.hasOwnProperty.call(defaults, name) ? defaults[name] : {};
                    if (response instanceof Error) throw response;
                    return typeof response === "function" ? response(message) : response;
                };
                // A schedule write answers with the document it produced: the
                // schedule this mock serves, which no write changes. Read
                // without logging, so a spec sees only the requests the card made.
                if (!Object.prototype.hasOwnProperty.call(overrides, command)
                    && (command === "helman/set_schedule" || command === "helman/set_schedule_execution")) {
                    const schedule = await served("helman/get_schedule", { type: "helman/get_schedule" }) as object;
                    return command === "helman/set_schedule_execution"
                        ? { ...schedule, executionEnabled: request.enabled }
                        : schedule;
                }
                const result = await served(command, request);
                // A bare document is wrapped as the backend serves it; a `config`
                // with no `revision` passes through, as a backend from before
                // revisions answered.
                if (command === "helman/get_config" && result && typeof result === "object" && !("revision" in result) && !("config" in result)) {
                    storedConfig = result as ConfigDocument;
                    return { config: result, revision: window.__configRevision(result) };
                }
                if (command === "helman/get_config" && result && typeof result === "object" && "config" in result) {
                    storedConfig = (result as { config: ConfigDocument }).config;
                }
                if (command === "helman/save_config" && result && typeof result === "object" && !("config" in result)) {
                    if ("conflict" in result || ("validation" in result && (result as { validation?: { valid?: boolean } }).validation?.valid === false)) return result;
                    const stored = { ...(request.config as object), config_version: window.__configDocBase.config_version };
                    storedConfig = stored as ConfigDocument;
                    return { ...result, config: stored, revision: window.__configRevision(stored) };
                }
                if (command === "helman/save_config" && result && typeof result === "object" && "config" in result && !("conflict" in result)) {
                    storedConfig = (result as { config: ConfigDocument }).config;
                }
                return result;
            };
            controls.set(reply, {
                set: (command, response) => { overrides[command] = response; },
                clear: (command) => { delete overrides[command]; },
            });
            return {
                callWS: reply,
                setReply: (command, response) => { overrides[command] = response; },
                connection: {
                    sendMessagePromise: reply,
                    subscribeMessage: async (listener: (message: unknown) => void, request: MockRequest) => {
                        if (request.type !== "helman/subscribe_updates") return () => undefined;
                        listeners.push(listener);
                        return () => {
                            const index = listeners.indexOf(listener);
                            if (index !== -1) listeners.splice(index, 1);
                        };
                    },
                    addEventListener: (event, listener) => { if (event === "ready") readyListeners.add(listener); },
                    removeEventListener: (event, listener) => { if (event === "ready") readyListeners.delete(listener); },
                },
            };
        };
        window.__adminHass = (overrides = {}, language = "en") => ({
            language,
            locale: { language },
            user: { is_admin: true },
            ...window.__mockHass(overrides),
        });
        const defaults: Record<string, unknown> = {
            "helman/get_appliances": { appliances: [] },
            "helman/get_node_history": { unavailable: "no_house_node" },
            "helman/get_house_modes": {
                modes: [{ id: "normal", option: "normal", name: null, icon: null, color: null, ownForecast: true, learnedHours: 1344, inUse: true }, { id: "vacation", option: "vacation", name: null, icon: "mdi:beach", color: "#f97316", ownForecast: true, learnedHours: 0, inUse: false }],
                periods: [], forecastPeriods: [],
            },
            "helman/get_automation_coverage": { masterEnabled: true, controllables: {} },
            "helman/get_optimizer_schema": { version: 29, kinds: [], applianceKinds: ["climate", "ev_charger", "generic"] },
            "helman/get_node_detail": (request: MockRequest) => {
                const node = request.node;
                const asOf = new Date().toISOString();
                const period = {
                    start: `${asOf.slice(0, 10)}T00:00:00.000Z`,
                    end: new Date(Date.parse(`${asOf.slice(0, 10)}T00:00:00.000Z`) + 86_400_000).toISOString(),
                };
                if (!["inverter", "grid", "battery", "solar", "house", "ev_charger"].includes(String(node))) {
                    throw new Error(`No node detail for '${String(node)}'`);
                }
                if (request.section) {
                    const section = request.section;
                    const empty = { node, section, asOf, period, priceUnit: null, complete: false, unavailable: "not_loaded" };
                    if (node === "battery" && section === "charge") return { ...empty, charge: null };
                    if (node === "house" && section === "today") return { ...empty, house: null, independence: null, selfConsumption: null, consumers: null };
                    if (node === "solar" && section === "destinations") return { ...empty, destinations: null, charge: null };
                    if (node === "ev_charger" && section === "segment") return { node, section, deviceId: request.device_id, asOf, period, chargingSince: null, charging: null };
                    throw new Error(`The ${String(node)} detail has no section '${String(section)}'`);
                }
                const base = { node, asOf, profile: null, entities: {}, sections: [] };
                switch (node) {
                    case "inverter": return {
                        ...base, configured: false, mode: null, maxAllowedExportPower: null,
                        agreement: { status: "unknown", reason: "no_profile", commanded: null, observedOption: null, observedFrom: [], registers: [] },
                        condition: null,
                    };
                    case "grid": return { ...base, phasePowerPolarity: null, maxAllowedExportPower: null, condition: null };
                    case "battery": return {
                        ...base, sections: ["charge"], configured: { maxChargePowerW: null, maxDischargePowerW: null },
                        cycles: { cycles: null, inputKwh: null, outputKwh: null, capacityKwh: null, reason: "no_counters" },
                        condition: null,
                    };
                    case "solar": return { ...base, sections: ["destinations"], strings: [], configuredMaxPowerW: null, maxAllowedExportPower: null, condition: null };
                    case "house": return { ...base, sections: ["today"], phasePowerPolarity: null, condition: null };
                    case "ev_charger": return { ...base, sections: ["today", "segment"], deviceId: request.device_id, status: null };
                    default: throw new Error(`No node detail for '${String(node)}'`);
                }
            },
            "helman/inspect_entities": { results: [] },
            "helman/get_schedule": schedule,
            "helman/get_device_tree": tree,
            "helman/get_history": { entity_history: {} },
            "helman/validate_config": { valid: true, errors: [], warnings: [] },
            "helman/get_forecast": forecast,
            "helman/solar_bias/inspector": (request: MockRequest) => window.__inspectorDay({ date: String(request.date ?? "") }),
            "helman/solar_bias/explainability": null,
            "helman/solar_bias/day_aggregates": { days: [], bucket: "day", priceUnit: "CZK/kWh", range: { minDate: "", maxDate: "" } },
        };
    }, fixtureDefaults);
}

export async function mockRequests(page: Page): Promise<MockRequest[]> {
    return page.evaluate(() => window.__mockRequests);
}

/**
 * The fake Home Assistant the inspector specs mount against.
 *
 * Every payload the solar inspector's subtree asks for, with none of a running
 * Home Assistant's timing: inspector requests are held open until the test
 * releases them, so "what is on screen while the request is in flight" is an
 * assertion rather than a race, and nothing is replaced under the card unless a
 * test replaces it.
 *
 * That control is the point. `render-discipline.spec.ts` has to know that
 * *nothing whatsoever* changed between two `hass` objects, which a real Home
 * Assistant cannot promise — it replaces `hass` 17-24 times a second with a new
 * `states` map underneath. Here the test owns every field.
 *
 * The builder runs inside the page: `installFakeHass` hands it to
 * `page.evaluate`, so it must stay self-contained — no references to anything
 * in this module's scope, everything it needs arrives through its argument.
 */

declare global {
    interface Window {
        /** The `hass` object to hand a card. Set by `installFakeHass`. */
        __fakeHass: Record<string, unknown>;
        /** Every date `helman/solar_bias/inspector` was asked for, in order. */
        __requestedDates: string[];
        /**
         * Every `helman/solar_bias/day_aggregates` read, in order.
         *
         * The pills and the aggregate views share the command, so `bucket` is
         * how a spec tells a span read from a pill window: only the views ask
         * for a bucket.
         */
        __aggregateRequests: Array<{ start: string; end: string; bucket: string | null }>;
        /** How many `helman/get_forecast` calls the subtree has made. */
        __forecastCalls: number;
        /** Let the oldest still-pending inspector request return. */
        __releaseInspector: () => void;
        /** How many inspector requests are waiting to be released. */
        __pendingInspector: () => number;
        /** Change the solar total the next payload carries. */
        __setActualWh: (value: number) => void;
        __fireDataChanged: (kind: string, revision?: string) => void;
    }
}

export interface FakeHassOptions {
    /** Days the inspector offers, counting today as day 0. */
    pillDays: number;
    /** Put the page's timers under the test's control too. See `fixed-clock`. */
    fakeTimers?: boolean;
    /** Merged over every day the inspector is served, section by section: `series`, `totals`, ... */
    day?: InspectorDayOverrides;
    /** The schedule `helman/get_schedule` serves; none of its slots unless given. The card reads the forecast only against slots. */
    schedule?: SchedulePayload;
    /** Rewrites the forecast `helman/get_forecast` serves; runs here, not in the page. */
    forecast?: (served: ForecastPayload) => ForecastPayload;
}

/**
 * Build the fake backend in the page and leave it on `window.__fakeHass`.
 *
 * Mounting is left to the caller: the specs mount different elements against
 * the same backend — the inspector element on its own, or
 * `helman-solar-inspector-card` when the card's `hass` filter is what is under
 * test.
 */
export async function installFakeHass(page: Page, options: FakeHassOptions): Promise<void> {
    // The payloads below are dated from the page's clock, so it is fixed first.
    // See `fixed-clock`.
    await installFixedClock(page, { timers: options.fakeTimers === true });
    await installMockHass(page);
    const schedule = options.schedule ?? scheduleSlots({ slotMinutes: 60 });
    const fixtureTodayMs = Date.parse(`${FIXED_TODAY}T00:00:00Z`);
    const forecastBase = forecastPayload();
    const servedForecast = forecastPayload({
        solar: {
            ...forecastBase.solar,
            status: "available",
            points: Array.from({ length: options.pillDays * 24 }, (_, index) => ({
                timestamp: new Date(fixtureTodayMs + index * 3_600_000).toISOString(),
                value: index % 24 >= 8 && index % 24 < 16 ? 800 : 0,
            })),
        },
        battery_capacity: {
            ...forecastBase.battery_capacity,
            nominalCapacityKwh: 10,
            currentRemainingEnergyKwh: 5,
            currentSoc: 50,
            minSoc: 10,
            maxSoc: 100,
            chargeEfficiency: 1,
            dischargeEfficiency: 1,
            maxChargePowerW: 5000,
            maxDischargePowerW: 5000,
        },
    });
    const forecast = options.forecast?.(servedForecast) ?? servedForecast;
    await page.evaluate(({ pillDays, schedule, forecast, day }) => {
        const dayMs = 86_400_000;
        const todayMs = Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`);
        const isoDay = (offset: number) =>
            new Date(todayMs + offset * dayMs).toISOString().slice(0, 10);

        let actualWh = 6000;
        window.__setActualWh = (value: number) => {
            actualWh = value;
        };

        const solarDay = Array.from({ length: 96 }, (_, index) => ({
            slot: `${String(Math.floor(index / 4)).padStart(2, "0")}:${String(index % 4 * 15).padStart(2, "0")}`,
            valueWh: index >= 8 * 4 && index < 16 * 4 ? 125 : 0,
        }));
        // A day with real series, so the card draws its chart and totals rather
        // than the "no data" note — the note is indistinguishable from a blank.
        const served = (date: string): InspectorDayOverrides => ({
            date,
            timezone: "UTC",
            status: "ok",
            effectiveVariant: "adjusted",
            trainedAt: null,
            range: {
                minDate: isoDay(-30),
                maxDate: isoDay(pillDays - 1),
                canGoPrevious: true,
                canGoNext: date < isoDay(pillDays - 1),
                isToday: date === isoDay(0),
                isFuture: date > isoDay(0),
            },
            // The same forecast before and after every correction.
            series: {
                raw: solarDay, profiled: solarDay, snowAware: solarDay, corrected: solarDay,
                actual: [],
                invalidated: [],
                factors: [],
                impact: [],
                houseForecast: [],
                houseActual: [],
                houseActualBreakdown: [],
                batterySocForecast: [],
                batterySocActual: [],
                gridImportForecast: [],
                gridExportForecast: [],
                gridImportActual: [],
                gridExportActual: [],
                batteryChargeForecast: [],
                batteryDischargeForecast: [],
                batteryChargeActual: [],
                batteryDischargeActual: [],
            },
            totals: {
                rawWh: 4000,
                profiledWh: 4000,
                snowAwareWh: 4000,
                finalWh: 4000,
                correctedWh: 4000,
                actualWh,
                houseForecastWh: null,
                houseActualWh: null,
                gridImportForecastWh: null,
                gridExportForecastWh: null,
                gridImportActualWh: null,
                gridExportActualWh: null,
                batteryChargeForecastWh: null,
                batteryDischargeForecastWh: null,
                batteryChargeActualWh: null,
                batteryDischargeActualWh: null,
            },
            availability: {
                hasProfile: true,
            },
            batterySocBounds: [],
        });
        const inspectorPayload = (date: string) => {
            const base = served(date);
            return window.__inspectorDay({
                ...base,
                ...day,
                range: { ...base.range, ...day.range },
                series: { ...base.series, ...day.series },
                totals: { ...base.totals, ...day.totals },
                availability: { ...base.availability, ...day.availability },
            });
        };

        // Measured days for every past day in reach of the ribbon and the
        // calendar. `houseForecastWh` only where the read asked for it, as the
        // backend does.
        const dayAggregates = (start: string, end: string, houseForecast: boolean) => ({
            days: Array.from({ length: 31 }, (_, index) => isoDay(index - 30))
                .filter((date) => date >= start && date <= end && date < isoDay(0))
                .map((date) => ({
                    date,
                    solarWh: 5200,
                    gridImportKwh: 4,
                    gridExportKwh: 2,
                    batteryMinSocPct: 20,
                    batteryMaxSocPct: 90,
                    houseWh: 7680,
                    houseSourceMix: {
                        solar: 5000,
                        battery: 1000,
                        grid: 1680,
                        unattributed: 0,
                    },
                    ...(houseForecast ? { houseForecastWh: 7200 } : {}),
                })),
        });

        window.__requestedDates = [];
        window.__aggregateRequests = [];
        window.__forecastCalls = 0;
        const pending: Array<() => void> = [];
        window.__pendingInspector = () => pending.length;
        window.__releaseInspector = () => {
            pending.shift()?.();
        };

        window.__fakeHass = {
            language: "en",
            locale: { language: "en" },
            config: { time_zone: "UTC" },
            states: {},
            ...window.__mockHass({
                "helman/get_forecast": () => {
                    window.__forecastCalls += 1;
                    return forecast;
                },
                "helman/get_schedule": schedule,
                "helman/solar_bias/day_aggregates": (msg: MockRequest) => {
                    const start = msg.start_date ?? "";
                    const end = msg.end_date ?? "";
                    window.__aggregateRequests.push({ start: String(start), end: String(end), bucket: typeof msg.bucket === "string" ? msg.bucket : null });
                    return {
                        ...dayAggregates(String(start), String(end), msg.house_forecast === true),
                        bucket: msg.bucket ?? "day",
                        priceUnit: "CZK/kWh",
                        // The span views navigate off the payload's own bounds,
                        // so a card taken to D or M without a day load first
                        // still knows how far back it may go.
                        range: { minDate: isoDay(-30), maxDate: isoDay(pillDays - 1) },
                    };
                },
                "helman/solar_bias/inspector": (msg: MockRequest) => {
                    const date = String(msg.date ?? "");
                    window.__requestedDates.push(date);
                    return new Promise((resolvePayload) => {
                        pending.push(() => resolvePayload(inspectorPayload(date)));
                    });
                },
            }),
        };
    }, { pillDays: options.pillDays, schedule, forecast, day: options.day ?? {} });
}
