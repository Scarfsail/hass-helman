import { asJsonArray, asJsonObject } from "../config/config-document";
import { countSummary, DAY_CLASSIFICATIONS, joinSummary, stringValue } from "../config/form-fields";
import type { PathSegment } from "../config/types";
import { entityName } from "../../node-detail/node-detail-readings";
import {
    fieldChoiceLabel,
    fieldLabelKey,
    type OptimizerEditorHost,
    type OptimizerSchema,
    type SchemaField,
} from "./optimizer-schema";

/**
 * Which fields of an optimizer kind are open, which are folded into a row,
 * and what the rows, the group rows and the card's chips say.
 *
 * Presentation only: what fields exist comes from the served schema. A field
 * the schema has and this table does not lands in a folded "Other settings"
 * row, so a new one never disappears.
 */

/** Where a schema field lives: the optimizer's params, or each condition group. */
export type FieldSource = "params" | "conditions";

export interface FoldedRow {
    key: string;
    labelKey: string;
    helpKey?: string;
    /** Dotted paths inside the source, such as `battery_first.min_soc`. */
    fields: string[];
    summary(values: OptimizerValues): string;
}

interface Placement {
    open: string[];
    rows: FoldedRow[];
}

interface OptimizerLayout extends Record<FieldSource, Placement> {
    /** The card's chips from the params, in order; a blank one is left out. */
    paramChips(values: OptimizerValues): string[];
    /** The conditions that make a chip while there is one group. */
    conditionChips: string[];
}

/** An optimizer's effective values: what is stored, else the schema's default. */
export interface OptimizerValues {
    host: OptimizerEditorHost;
    param(path: string): unknown;
    condition(key: string): unknown;
    /** The group's own condition list, as stored. */
    custom: unknown[];
}

export function optimizerValues(
    host: OptimizerEditorHost,
    schema: OptimizerSchema,
    optimizerPath: PathSegment[],
    groupIndex = 0,
    /** Read the params as they apply while the group matches, its overrides included. */
    withOverrides = false,
): OptimizerValues {
    const groupPath = [...optimizerPath, "conditions", groupIndex];
    const conditionFields = schema.conditionTypes.map((condition) => condition.field);
    return {
        host,
        param: (path) =>
            (withOverrides ? host.getValue([...groupPath, "params", ...path.split(".")]) : undefined) ??
            effectiveValue(host, schema.params, [...optimizerPath, "params"], path),
        condition: (key) => effectiveValue(host, conditionFields, groupPath, key),
        custom: asJsonArray(host.getValue([...groupPath, "custom"])) ?? [],
    };
}

/** The stored value, else the field's default; nothing inside an optional object that is off. */
function effectiveValue(
    host: OptimizerEditorHost,
    fields: SchemaField[],
    basePath: PathSegment[],
    dottedPath: string,
): unknown {
    const path = [...basePath];
    let siblings = fields;
    let field: SchemaField | undefined;
    for (const key of dottedPath.split(".")) {
        if (field?.required === false && !isSet(host.getValue(path))) return undefined;
        field = siblings.find((candidate) => candidate.key === key);
        siblings = field?.fields ?? [];
        path.push(key);
    }
    return host.getValue(path) ?? field?.default;
}

export function isSet(value: unknown): boolean {
    return value !== undefined && value !== null && value !== "";
}

/** The summary `key` for a value, or nothing when it has none. Zero is a value. */
function say(values: OptimizerValues, key: string, value: unknown): string {
    return isSet(value) ? values.host.t(`editor.summaries.${key}`, { value: stringValue(value) }) : "";
}

/** The unit of the grid sell price, which every price limit is compared with; blank while unknown. */
function priceUnit(host: OptimizerEditorHost): string {
    const entityId = stringValue(host.getValue(["energy_nodes", "grid", "forecast", "sell_price_entity_id"]));
    return stringValue(host.hass?.states?.[entityId]?.attributes?.unit_of_measurement);
}

/** The unit of the import prices, which a price margin is added to. */
function importPriceUnit(host: OptimizerEditorHost): string {
    return stringValue(host.getValue(["energy_nodes", "grid", "forecast", "import_price_unit"]));
}

function runDays(values: OptimizerValues): string[] {
    const days = asJsonArray(values.condition("run_when")) ?? [];
    if (days.length === 0) return [values.host.t("editor.summaries.no_day")];
    if (DAY_CLASSIFICATIONS.every((day) => days.includes(day))) return [values.host.t("editor.summaries.any_day")];
    return days.map((day) => values.host.t(`editor.values.classification_${stringValue(day)}`));
}

/** What each condition says on one line, in the order a group's summary lists them. */
const CONDITION_TERMS: Record<string, (values: OptimizerValues, value: unknown) => string> = {
    run_when: (values) => runDays(values).join(", ").toLowerCase(),
    when_price_below: (values, value) =>
        say(values, "below", [stringValue(value), priceUnit(values.host)].filter(Boolean).join(" ")),
    when_solar_below_w: (values, value) => say(values, "solar_below", value),
    reserve_floor_soc: (values, value) => say(values, "reserve_floor", value),
    max_run_price: (values, value) => say(values, "price_at_most", value),
    min_soc_pct: (values, value) => say(values, "battery_at_least", value),
    min_solar_coverage_pct: (values, value) => say(values, "solar_at_least", value),
    requires_appliance: (values, value) => say(values, "needs", values.host.controllableName(stringValue(value))),
};

function conditionTerm(values: OptimizerValues, key: string): string {
    const value = values.condition(key);
    return isSet(value) ? CONDITION_TERMS[key](values, value) : "";
}

/**
 * A condition with no wording of its own: its label, and its value with the
 * unit. A switch that is off and a value left at its default say nothing.
 */
function labelledTerm(values: OptimizerValues, field: SchemaField): string {
    const { host } = values;
    const value = values.condition(field.key);
    if (!isSet(value) || value === false || value === field.default) return "";
    const label = host.t(fieldLabelKey(host, field));
    const text = field.choices?.length ? fieldChoiceLabel(host, field, stringValue(value)) : stringValue(value);
    return [label.charAt(0).toLowerCase() + label.slice(1), text, text && fieldUnit(host, field.key)]
        .filter(Boolean)
        .join(" ");
}

const APPLIANCE_LIMITS = ["max_run_price", "min_soc_pct", "min_solar_coverage_pct", "requires_appliance"];

const LAYOUTS: Record<string, OptimizerLayout> = {
    battery_reserve: {
        params: {
            open: [],
            rows: [
                {
                    key: "charging",
                    labelKey: "editor.optimizer_rows.charging",
                    fields: ["charge_start_margin_slots", "max_grid_charge_soc"],
                    summary: (values) =>
                        joinSummary([
                            countSummary(
                                values.host,
                                "editor.summaries.start_early",
                                Number(values.param("charge_start_margin_slots")),
                            ),
                            say(values, "grid_charge_cap", values.param("max_grid_charge_soc")) ||
                                values.host.t("editor.summaries.no_grid_charge_cap"),
                        ]),
                },
            ],
        },
        conditions: {
            open: ["reserve_floor_soc", "expensive_window_buffer_pct", "hold_reserve_in_expensive_windows"],
            rows: [
                {
                    key: "solar_dip",
                    labelKey: "editor.sections.battery_reserve_solar_dip",
                    helpKey: "editor.helpers.battery_reserve_solar_dip",
                    fields: ["solar_dip_floor_soc", "solar_dip_buffer_pct"],
                    summary: (values) =>
                        joinSummary([
                            say(values, "dip_floor", values.condition("solar_dip_floor_soc")),
                            say(values, "dip_buffer", values.condition("solar_dip_buffer_pct")),
                        ]) || values.host.t("editor.summaries.not_set"),
                },
            ],
        },
        paramChips: () => [],
        conditionChips: ["reserve_floor_soc"],
    },
    charge_hold: {
        params: {
            open: ["window", "battery_first.target_soc"],
            rows: [
                {
                    key: "battery_first",
                    labelKey: "editor.optimizer_rows.battery_first",
                    fields: ["battery_first.min_soc", "battery_first.margin_pct"],
                    summary: (values) =>
                        joinSummary([
                            say(values, "min_soc", values.param("battery_first.min_soc")),
                            say(values, "charge_margin", values.param("battery_first.margin_pct")),
                        ]),
                },
            ],
        },
        conditions: { open: ["run_when"], rows: [] },
        paramChips: (values) => [windowText(values), say(values, "percent", values.param("battery_first.target_soc"))],
        conditionChips: [],
    },
    export_price: {
        params: { open: [], rows: [] },
        conditions: { open: ["when_price_below"], rows: [] },
        paramChips: () => [],
        conditionChips: ["when_price_below"],
    },
    battery_hold_while_ev_charging: {
        params: {
            open: ["ev_chargers"],
            rows: [
                {
                    key: "sensor_grace",
                    labelKey: "editor.fields.sensor_grace_seconds",
                    fields: ["sensor_grace_seconds"],
                    summary: (values) => say(values, "seconds", values.param("sensor_grace_seconds")),
                },
            ],
        },
        conditions: { open: ["when_solar_below_w"], rows: [] },
        paramChips: (values) => [
            countSummary(
                values.host,
                "editor.summaries.chargers",
                (asJsonArray(values.param("ev_chargers")) ?? []).length,
            ),
        ],
        conditionChips: ["when_solar_below_w"],
    },
    ev_solar_charging: {
        params: {
            open: ["cloud_tolerance_pct", "battery_target_soc"],
            rows: [
                {
                    key: "sun_and_price",
                    labelKey: "editor.optimizer_rows.sun_and_price",
                    fields: ["min_solar_w", "export_price_margin"],
                    summary: (values) =>
                        joinSummary([
                            say(values, "min_solar", values.param("min_solar_w")),
                            say(
                                values,
                                "price_margin",
                                [stringValue(values.param("export_price_margin")), importPriceUnit(values.host)]
                                    .filter(Boolean)
                                    .join(" "),
                            ),
                        ]),
                },
            ],
        },
        conditions: { open: [], rows: [] },
        paramChips: (values) => [
            say(values, "tolerance", values.param("cloud_tolerance_pct")),
            say(values, "battery_target", values.param("battery_target_soc")),
        ],
        conditionChips: [],
    },
    appliance_runtime: {
        params: { open: ["window", "daily_minimum"], rows: [] },
        conditions: {
            open: ["run_when"],
            rows: [
                {
                    key: "slot_limits",
                    labelKey: "editor.optimizer_rows.slot_limits",
                    fields: APPLIANCE_LIMITS,
                    summary: (values) =>
                        joinSummary(APPLIANCE_LIMITS.map((key) => conditionTerm(values, key))) ||
                        values.host.t("editor.summaries.none"),
                },
                {
                    key: "self_sustainability",
                    labelKey: "editor.optimizer_rows.self_sustainability",
                    fields: ["ensure_self_sustainability", "self_sustainability_margin_pct"],
                    summary: (values) =>
                        isSet(values.condition("ensure_self_sustainability"))
                            ? joinSummary([
                                  say(values, "tolerance", values.condition("ensure_self_sustainability")),
                                  say(values, "reserve_above", values.condition("self_sustainability_margin_pct")),
                              ])
                            : values.host.t("editor.summaries.off"),
                },
            ],
        },
        paramChips: (values) => [
            say(values, "hours_per_day", values.param("daily_minimum.min_hours_per_day")),
            windowText(values),
        ],
        conditionChips: ["max_run_price"],
    },
};

const EMPTY_LAYOUT: OptimizerLayout = {
    params: { open: [], rows: [] },
    conditions: { open: [], rows: [] },
    paramChips: () => [],
    conditionChips: [],
};

function windowText(values: OptimizerValues): string {
    const start = stringValue(values.param("window.start"));
    const end = stringValue(values.param("window.end"));
    return start || end ? `${start}–${end}` : "";
}

function layoutOf(schema: OptimizerSchema): OptimizerLayout {
    return LAYOUTS[schema.kind] ?? EMPTY_LAYOUT;
}

/** Where the schema's fields of one source sit, the ones without a place in "Other settings". */
export function fieldPlacement(schema: OptimizerSchema, source: FieldSource): Placement {
    const { open, rows } = layoutOf(schema)[source];
    const placed = [...open, ...rows.flatMap((row) => row.fields)];
    const all =
        source === "params" ? leafPaths(schema.params) : schema.conditionTypes.map((condition) => condition.key);
    const unplaced = all.filter(
        (path) => !placed.some((place) => path === place || path.startsWith(`${place}.`)),
    );
    const served = rows.filter((row) =>
        row.fields.some((field) => all.some((path) => path === field || path.startsWith(`${field}.`))),
    );
    return {
        open,
        rows: unplaced.length
            ? [
                  ...served,
                  {
                      key: `other_${source}`,
                      labelKey: "editor.optimizer_rows.other",
                      fields: unplaced,
                      summary: () => "",
                  },
              ]
            : served,
    };
}

/** The paths of the fields; an optional object is one, since it is switched on and off as a whole. */
function leafPaths(fields: SchemaField[], parents: string[] = []): string[] {
    return fields.flatMap((field) => {
        const path = [...parents, field.key];
        return field.type === "object" && field.required !== false ? leafPaths(field.fields ?? [], path) : [path.join(".")];
    });
}

/**
 * The parts of a field tree at `paths`, in their order: a whole field, or an
 * object holding only the child named.
 */
export function selectFields(fields: SchemaField[], paths: string[]): SchemaField[] {
    return paths.flatMap((path) => selectField(fields, path.split(".")));
}

function selectField(fields: SchemaField[], [key, ...rest]: string[]): SchemaField[] {
    const field = fields.find((candidate) => candidate.key === key);
    if (!field || rest.length === 0) return field ? [field] : [];
    const children = selectField(field.fields ?? [], rest);
    return children.length ? [{ ...field, fields: children }] : [];
}

/** A condition group on one line: what it requires, then its custom conditions. */
export function groupSummary(values: OptimizerValues, schema: OptimizerSchema): string {
    const fields = schema.conditionTypes.map((condition) => condition.field);
    const served = new Set(fields.map((field) => field.key));
    const summary = joinSummary([
        ...Object.keys(CONDITION_TERMS)
            .filter((key) => served.has(key))
            .map((key) => conditionTerm(values, key)),
        ...fields.filter((field) => !(field.key in CONDITION_TERMS)).map((field) => labelledTerm(values, field)),
        values.custom.length ? customConditionsSummary(values) : "",
    ]);
    if (summary) return summary;
    // A blank or missing required condition is refused on save, so the group is not "always".
    const blank = fields.some((field) => {
        const value = values.condition(field.key);
        return value === "" || (!isSet(value) && field.required !== false);
    });
    return values.host.t(blank ? "editor.summaries.not_set" : "editor.summaries.always");
}

/** The card's chips: how many groups when there are several, else what the lone one is set to. */
export function optimizerChips(values: OptimizerValues, schema: OptimizerSchema, groupCount: number): string[] {
    const layout = layoutOf(schema);
    const params = layout.paramChips(values);
    if (groupCount > 1) {
        return [countSummary(values.host, "editor.summaries.groups", groupCount), ...params].filter(Boolean);
    }
    const chips = [...params, ...layout.conditionChips.map((key) => conditionTerm(values, key))].filter(Boolean);
    if (chips.length || !schema.conditionTypes.some((condition) => condition.key === "run_when")) return chips;
    return [runDays(values).join(", ")];
}

/** The custom conditions in words when each is a plain threshold or has an alias, else how many there are. */
export function customConditionsSummary(values: OptimizerValues): string {
    if (values.custom.length === 0) return values.host.t("editor.summaries.none");
    const described = values.custom.map((condition) => describeCondition(values.host, condition));
    return described.every(Boolean)
        ? described.join(", ")
        : countSummary(values.host, "editor.summaries.conditions", values.custom.length);
}

function describeCondition(host: OptimizerEditorHost, value: unknown): string {
    const condition = asJsonObject(value) ?? {};
    const alias = stringValue(condition.alias);
    if (alias) return alias;
    // Home Assistant has two spellings of a threshold: a numeric_state
    // condition, and the newer "<domain>.is_value" with a threshold option.
    const threshold = asJsonObject(asJsonObject(condition.options)?.threshold);
    const limit = asJsonObject(threshold?.value);
    const bound = threshold
        ? { type: stringValue(threshold.type), value: limit?.number, unit: stringValue(limit?.unit_of_measurement) }
        : condition.condition === "numeric_state" && isSet(condition.below) !== isSet(condition.above)
          ? isSet(condition.below)
              ? { type: "below", value: condition.below, unit: "" }
              : { type: "above", value: condition.above, unit: "" }
          : null;
    const entity = asJsonObject(condition.target)?.entity_id ?? condition.entity_id;
    const entityIds = Array.isArray(entity) ? entity : [entity];
    const entityId = stringValue(entityIds[0]);
    if (
        !bound || !["below", "above"].includes(bound.type) || !isSet(bound.value) ||
        entityIds.length !== 1 || !entityId || !host.hass
    ) {
        return "";
    }
    return host.t(`editor.summaries.entity_${bound.type}`, {
        name: entityName(host.hass, entityId),
        value: [stringValue(bound.value), bound.unit].filter(Boolean).join(" "),
    });
}

/** What a field's box is marked with after its number, or nothing. */
export function fieldUnit(host: OptimizerEditorHost, key: string): string | undefined {
    if (key === "max_run_price" || key === "when_price_below") return priceUnit(host) || undefined;
    if (key === "export_price_margin") return importPriceUnit(host) || undefined;
    const unitKey = FIELD_UNITS[key];
    return unitKey?.startsWith("editor.") ? host.t(unitKey) : unitKey;
}

const FIELD_UNITS: Record<string, string> = {
    reserve_floor_soc: "%",
    expensive_window_buffer_pct: "%",
    solar_dip_floor_soc: "%",
    solar_dip_buffer_pct: "%",
    max_grid_charge_soc: "%",
    target_soc: "%",
    min_soc: "%",
    margin_pct: "%",
    min_soc_pct: "%",
    min_solar_coverage_pct: "%",
    ensure_self_sustainability: "%",
    self_sustainability_margin_pct: "%",
    when_solar_below_w: "W",
    cloud_tolerance_pct: "%",
    battery_target_soc: "%",
    min_solar_w: "W",
    sensor_grace_seconds: "s",
    min_hours_per_day: "h",
    charge_start_margin_slots: "editor.units.slots",
    max_consecutive_skips: "editor.units.days",
};
