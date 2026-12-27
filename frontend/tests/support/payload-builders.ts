import type { ConfigDocument, ForecastPayload, HouseModePeriodDTO, HouseModesPayload, InspectorPayload, SchedulePayload, TreeItemDTO, TreePayload } from "../../cards/helman-api";
import type { ConfigSnapshot } from "../../cards/shared/config/types";
import type {
    ExplanationConditionColumnRow,
    ExplanationGateRow,
    ExplanationGroupRow,
    ExplanationOptimizerRows,
    ExplanationSlotRow,
    ScheduleExplanationPayload,
} from "../../cards/shared/data/helman-commands";

export type InspectorDayOverrides = Omit<Partial<InspectorPayload>, "range" | "series" | "totals" | "availability"> & {
    range?: Partial<InspectorPayload["range"]>;
    series?: Partial<InspectorPayload["series"]>;
    totals?: Partial<InspectorPayload["totals"]>;
    availability?: Partial<InspectorPayload["availability"]>;
};

export function inspectorDay(overrides: InspectorDayOverrides = {}): InspectorPayload {
    const { range, series, totals, availability, ...rest } = overrides;
    return {
        date: "2026-01-01", timezone: "UTC", status: "unavailable", effectiveVariant: null, trainedAt: null,
        range: { minDate: "", maxDate: "", canGoPrevious: false, canGoNext: false, isToday: false, isFuture: false, ...range },
        series: { raw: [], profiled: [], snowAware: [], corrected: [], actual: [], invalidated: [], factors: [], impact: [], houseForecast: [], houseActual: [], houseActualBreakdown: [], houseForecastBreakdown: [], batterySocForecast: [], batterySocActual: [], gridImportForecast: [], gridExportForecast: [], gridImportActual: [], gridExportActual: [], batteryChargeForecast: [], batteryDischargeForecast: [], batteryChargeActual: [], batteryDischargeActual: [], importPrice: [], exportPrice: [], moneyActual: [], moneyForecast: [], ...series },
        totals: { rawWh: null, profiledWh: null, snowAwareWh: null, finalWh: null, correctedWh: null, actualWh: null, houseForecastWh: null, houseActualWh: null, gridImportForecastWh: null, gridExportForecastWh: null, gridImportActualWh: null, gridExportActualWh: null, batteryChargeForecastWh: null, batteryDischargeForecastWh: null, batteryChargeActualWh: null, batteryDischargeActualWh: null, moneyActual: null, moneyForecast: null, ...totals },
        availability: { hasProfile: false, ...availability },
        batterySocBounds: [], priceUnit: null, layersStored: true, unrecordedLayerSlots: [],
        ...rest,
    };
}

/** What `helman/get_house_modes` answers: Normal, Vacation and Guests, which has no forecast of its own. */
export function houseModesPayload(forecastPeriods: HouseModePeriodDTO[], periods = forecastPeriods): HouseModesPayload {
    return {
        modes: [
            { id: "normal", option: "normal", name: null, icon: null, color: null, ownForecast: true, learnedHours: 1344, inUse: true },
            { id: "vacation", option: "vacation", name: null, icon: "mdi:beach", color: "#f97316", ownForecast: true, learnedHours: 237, inUse: true },
            { id: "guests", option: "guests", name: "Guests", icon: "mdi:account-group", color: "#14b8a6", ownForecast: false, learnedHours: 0, inUse: false },
        ],
        periods,
        forecastPeriods,
    };
}

type InspectorSeries = InspectorPayload["series"];

/** A slot's label, `HH:MM`, from its minute of the day. */
export function slotLabel(minute: number): string {
    return `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
}

/** A clear day's solar per 15-minute slot: 400 Wh at noon, nothing before 04:00 or after 20:00. */
export function solarBell(minute: number): number {
    return Math.max(0, 400 - Math.abs(minute - 720) / 2);
}

/**
 * A whole day of slots for the inspector, 96 of 15 minutes unless
 * `slotMinutes` says otherwise, in only the series a test names: each gets
 * `fill(minute)` with its slot label, for every slot it does not answer
 * `null` for. The rest stay empty, as `inspectorDay` leaves them.
 */
export function daySeries(
    fill: { [K in keyof InspectorSeries]?: (minute: number) => Omit<InspectorSeries[K][number], "slot"> | null },
    slotMinutes = 15,
): Partial<InspectorSeries> {
    const minutes = Array.from({ length: 1440 / slotMinutes }, (_, index) => index * slotMinutes);
    return Object.fromEntries(Object.entries(fill).map(([key, point]) => [
        key,
        minutes.flatMap((minute) => {
            const value = (point as (minute: number) => object | null)(minute);
            return value === null ? [] : [{ slot: slotLabel(minute), ...value }];
        }),
    ]));
}

export function configDoc<T extends Partial<ConfigDocument>>(overrides: T): ConfigDocument & T;
export function configDoc(): ConfigDocument;
export function configDoc(overrides: Partial<ConfigDocument> = {}): ConfigDocument {
    return {
        // CONFIG_DOCUMENT_VERSION in custom_components/helman/const.py: the backend refuses anything older.
        config_version: 34,
        ...overrides,
    };
}

export function configSnapshot(config: ConfigDocument): ConfigSnapshot {
    const canonical = (value: unknown): unknown => Array.isArray(value)
        ? value.map(canonical)
        : value && typeof value === "object"
            ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => [key, canonical(child)]))
            : value;
    return { config, revision: JSON.stringify(canonical(config)) };
}

/** Backend-shaped payloads shared by the WebSocket mock and individual specs. */
export function treeNode(overrides: Partial<TreeItemDTO> = {}): TreeItemDTO {
    return {
        id: "sensor.test",
        displayName: "Test",
        powerSensorId: null,
        valueType: "default",
        sourceType: null,
        switchEntityId: null,
        isSource: false,
        isUnmeasured: false,
        groups: {},
        groupBadgeTexts: [],
        icon: null,
        compact: false,
        showAdditionalInfo: false,
        childrenFullWidth: false,
        hideChildren: false,
        hideChildrenIndicator: false,
        sortChildrenByPower: false,
        children: [],
        ratioSensorId: null,
        deferrable: false,
        controllableIds: [],
        climateEntityId: null,
        coverEntityId: null,
        energyEntityId: null,
        isEstimated: false,
        phase: null,
        distributionBoxId: null,
        isBreaker: false,
        roomCircuit: [],
        deviceId: null,
        offInModes: [],
        areaIds: [],
        derivedAreaIds: [],
        countedAreaId: null,
        power: null,
        maxPowerW: null,
        socEntityId: null,
        minSocEntityId: null,
        maxSocEntityId: null,
        remainingEnergyEntityId: null,
        todayEnergyEntityId: null,
        todayImportEntityId: null,
        todayExportEntityId: null,
        houseModeEntityId: null,
        houseModes: null,
        houseModeDevicesEntityId: null,
        snowCoverEntityId: null,
        ...overrides,
    };
}

/** The card's display options in a tree payload: no groupings, three 5-second history buckets. */
export function uiConfig(overrides: Partial<TreePayload["uiConfig"]> = {}): TreePayload["uiConfig"] {
    return { device_groupings: [], distribution_boxes: [], history_buckets: 3, history_bucket_duration: 5, ...overrides };
}

export function treePayload(overrides: Partial<TreePayload> = {}): TreePayload {
    return {
        sources: [],
        consumers: [],
        consumptionTotalSensorId: null,
        productionTotalSensorId: null,
        uiConfig: { device_groupings: [], distribution_boxes: [], history_buckets: 0, history_bucket_duration: 0 },
        ...overrides,
    };
}

/**
 * The typed fields the backend resolves for an energy node at its max-power
 * defaults, its power on `sensor.<device>`. The grid meter reads positive
 * importing (`sign: -1` in Helman's export-positive convention) unless
 * `gridSign` says otherwise.
 */
export function energyFields(device: string, gridSign: 1 | -1 = -1): Partial<TreeItemDTO> {
    switch (device) {
        case "solar": return { maxPowerW: 5000, snowCoverEntityId: "sensor.helman_solar_snow_cover" };
        case "grid": return { maxPowerW: 11500, power: { entityId: "sensor.grid", sign: gridSign } };
        case "battery": return { maxPowerW: 5000, power: { entityId: "sensor.battery", sign: 1 } };
        default: return {};
    }
}

/** The four power-card roots used by node-detail specs. */
export function cardTree(gridSign: 1 | -1 = -1): TreePayload {
    const node = (id: string, sensor: string, sourceType: string | null) => treeNode({
        id, displayName: id, powerSensorId: sensor, sourceType, isSource: sourceType !== null,
        ...energyFields(id, gridSign),
    });
    return treePayload({
        sources: [node("solar", "sensor.solar", "solar"), node("grid", "sensor.grid", "grid"), node("battery", "sensor.battery", "battery")],
        consumers: [node("house", "sensor.house", null)],
        uiConfig: { device_groupings: [], distribution_boxes: [], history_buckets: 3, history_bucket_duration: 60 },
    });
}

export function forecastPayload(overrides: Partial<ForecastPayload> = {}): ForecastPayload {
    return {
        solar: { status: "unavailable", unit: "Wh", actualHistory: [], points: [] },
        grid: { status: "unavailable", generatedAt: null, unit: "kWh", startedAt: null, partialReason: null, coverageUntil: null, currentImportPrice: null, importPriceUnit: null, importPricePoints: [], currentExportPrice: null, exportPriceUnit: null, exportPricePoints: [], series: [] },
        house_consumption: { status: "unavailable", generatedAt: null, unit: "Wh", trainingWindowDays: 0, historyDaysAvailable: 0, requiredHistoryDays: 0, model: null, actualHistory: [], forecastHistory: [], series: [] },
        battery_capacity: { status: "unavailable", generatedAt: null, startedAt: null, unit: "kWh", model: null, nominalCapacityKwh: null, currentRemainingEnergyKwh: null, currentSoc: null, minSoc: null, maxSoc: null, chargeEfficiency: null, dischargeEfficiency: null, maxChargePowerW: null, maxDischargePowerW: null, partialReason: null, coverageUntil: null, actualHistory: [], forecastHistory: [], series: [] },
        ...overrides,
    };
}

export interface ScheduleSlotsOptions {
    slotMinutes: number;
    start?: string;
    count?: number;
    overrides?: Partial<Omit<SchedulePayload, "slotMinutes">>;
}

export function scheduleSlots({ slotMinutes, start = "2026-01-01T00:00:00.000Z", count = 0, overrides = {} }: ScheduleSlotsOptions): SchedulePayload {
    if (!Number.isInteger(slotMinutes) || slotMinutes <= 0) throw new RangeError("slotMinutes must be a positive integer");
    return {
        executionEnabled: true,
        slotMinutes,
        slots: Array.from({ length: count }, (_, index) => ({
            id: new Date(Date.parse(start) + index * slotMinutes * 60_000).toISOString(),
            controllables: {},
        })),
        ...overrides,
    };
}

/** What each condition column is, as `conditions/types.py` registers it. */
const CONDITION_COLUMNS: Record<string, Omit<ExplanationConditionColumnRow, "key">> = {
    run_when: { operator: "∈" },
    when_price_below: { operator: "<" },
    max_run_price: { operator: "≤" },
    min_soc_pct: { operator: "≥" },
    min_solar_coverage_pct: { operator: "≥" },
    ensure_self_sustainability: { selfGating: true },
    reserve_floor_soc: { selfGating: true },
};

export type ExplanationGroupInput = Partial<ExplanationGroupRow>;
export type ExplanationGateInput = Omit<ExplanationGateRow, "params"> & Partial<Pick<ExplanationGateRow, "params">>;
export type ExplanationSlotInput = Partial<Omit<ExplanationSlotRow, "groups" | "gates">>
    & Pick<ExplanationSlotRow, "slotId"> & { groups?: ExplanationGroupInput[]; gates?: ExplanationGateInput[] };
export type ExplanationOptimizerInput = Partial<Omit<ExplanationOptimizerRows, "slots">>
    & Pick<ExplanationOptimizerRows, "optimizerId"> & { slots?: ExplanationSlotInput[] };
export type ExplanationRowsInput = Partial<Omit<ScheduleExplanationPayload, "optimizers">>
    & { optimizers?: ExplanationOptimizerInput[] };

/**
 * A `helman/get_schedule_explanation` payload: one plain row per explained slot.
 *
 * Fills in what a fixture does not care about: a group's index is its position,
 * an optimizer's kind is its id, a row's `runAt` is the payload's, and the
 * optimizer-level `conditions` list names every condition key its rows use, in
 * first-appearance order, with the backend's facts about it.
 */
export function explanationRows({ optimizers = [], ...overrides }: ExplanationRowsInput = {}): ScheduleExplanationPayload {
    const controllableId = overrides.controllableId ?? "inverter";
    const runAt = overrides.runAt ?? null;
    const built = optimizers.map(({ slots = [], ...optimizer }): ExplanationOptimizerRows => {
        const rows = slots.map(({ groups = [], gates = [], ...slot }): ExplanationSlotRow => ({
            runAt: runAt ?? "",
            verdict: "skip",
            ...slot,
            groups: groups.map((group, index) => ({
                index, label: "", paramsSource: "slot_matched", params: {}, customResults: [], conditions: [], ...group,
            })),
            gates: gates.map((gate) => ({ params: {}, ...gate })),
        }));
        const keys = [...new Set(rows.flatMap((row) => row.groups.flatMap((group) => group.conditions.map((node) => node.key))))];
        return {
            kind: optimizer.optimizerId,
            phase: 2,
            status: "ok",
            controllableId,
            conditions: keys.map((key) => ({ key, ...CONDITION_COLUMNS[key] })),
            ...optimizer,
            slots: rows,
        };
    });
    return {
        controllableId,
        date: "2026-07-31",
        slotIds: [...new Set(built.flatMap((optimizer) => optimizer.slots.map((row) => row.slotId)))],
        runAt,
        ...overrides,
        optimizers: built,
    };
}
