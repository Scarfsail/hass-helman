import { callHelman } from "../data/helman-commands";
import type { nothing, TemplateResult } from "lit";
import type { JsonObject, JsonValue, PathSegment } from "../config/types";
import { getLocalizeFunction } from "../../localize/localize";

/**
 * The optimizer config schema, served by the backend over
 * `helman/get_optimizer_schema`.
 *
 * Defined once, in Python, and read by both the config reader and this editor.
 * A hand-maintained parallel schema here would guarantee drift between what the
 * editor lets you build and what the reader accepts — which is how the editor
 * came to render a `hold_action` field no Python code has ever read.
 */

/**
 * The two config-path buckets an optimizer instance lives under:
 * `automation.appliance_optimizers` or `automation.system_optimizers`.
 *
 * Declared once here and imported everywhere a `_basePath` gets built, so a
 * third bucket (or a rename) is a one-line change instead of an independent
 * literal to find and update in every file that builds one of these paths.
 * Distinct from `OptimizerSchema.bucket` above, which is the schema's own
 * singular `"appliance" | "system"` kind, not the plural config array name.
 */
export type OptimizerConfigBucket = "appliance_optimizers" | "system_optimizers";

export interface SchemaField {
    key: string;
    type:
        | "number"
        | "integer"
        | "boolean"
        | "time"
        | "string"
        | "day_classifications"
        | "object"
        | "object_list";
    required?: boolean;
    default?: JsonValue;
    minimum?: number;
    minimumExclusive?: boolean;
    maximum?: number;
    choices?: string[];
    /** `object_list` only: the fewest elements the list may hold. */
    minItems?: number;
    fields?: SchemaField[];
    /**
     * `false` when a condition group may not override this param — the reader
     * rejects such an override, so the group's override form must not offer it.
     */
    overridable?: boolean;
}

export interface SchemaConditionType {
    key: string;
    scope: "slot" | "day" | "run";
    field: SchemaField;
}

/** A titled run of condition types the group form renders under one subheading. */
export interface SchemaConditionSection {
    key: string;
    conditionTypes: string[];
}

export interface OptimizerSchema {
    kind: string;
    target: SchemaField[];
    params: SchemaField[];
    conditionTypes: SchemaConditionType[];
    /**
     * Optional sections covering every condition type once, in order. Empty or
     * absent renders the conditions as one flat grid.
     */
    conditionSections?: SchemaConditionSection[];
    /**
     * Controllable kinds this optimizer kind may drive.
     *
     * Derived in Python from `CONTROLLABLE_SPECS`' `optimizer_kinds`, so the
     * picker offers exactly what config validation accepts. Optional because a
     * card must still render against a schema served by an older backend.
     */
    controllableKinds?: string[];
    /**
     * Which config bucket this kind belongs to: `"appliance"` or `"system"`.
     *
     * Derived in Python from `OptimizerSpec.bucket` -- never a kind list here,
     * which is exactly the drift that derivation exists to prevent. Optional
     * for the same reason `controllableKinds` is: a card must still render
     * against a schema served by an older backend, and an optimizer whose kind
     * cannot be placed falls back to the appliance section (see
     * `helman-config-editor.ts`'s `_bucketKindOf`).
     */
    bucket?: "appliance" | "system";
    /** What "Add <kind>" seeds, authored beside the schema in Python. */
    newDraft: JsonObject;
}

export interface OptimizerSchemaDocument {
    version: number;
    kinds: OptimizerSchema[];
    /** Which controllable kinds are appliances, from `CONTROLLABLE_SPECS`.
     * The `requires_appliance` picker filters by it, and the backend validates
     * against the same declaration — so the picker cannot offer an id
     * validation would reject. */
    applianceKinds?: string[];
}

interface HassLike {
    callWS<T>(request: { type: string }): Promise<T>;
}

/**
 * Fetch the schema once per editor session.
 *
 * The editor already awaits a config fetch on open, so this costs no extra
 * user-visible latency. A failure resolves to `null` rather than throwing: the
 * card falls back to a raw view of each optimizer instead of rendering nothing.
 */
export async function fetchOptimizerSchema(
    hass: HassLike | undefined,
): Promise<OptimizerSchemaDocument | null> {
    if (!hass) return null;
    try {
        return await callHelman(hass, "helman/get_optimizer_schema", {});
    } catch {
        return null;
    }
}

/**
 * The editor capabilities the schema-driven renderers need.
 *
 * An interface rather than a subclass so the renderers stay plain functions —
 * they are about turning schema nodes into the form primitives the editor
 * already has, not about owning editor state.
 */
export interface OptimizerEditorHost {
    /** Translate a key. Falls back visibly, so a new field cannot ship unnamed. */
    t(key: string, values?: Record<string, string | number>): string;
    getValue(path: PathSegment[]): unknown;
    setValue(path: PathSegment[], value: JsonValue | undefined): void;

    renderRequiredTextField(
        path: PathSegment[],
        labelKey: string,
        explicitValue?: unknown,
        helpKey?: string,
    ): TemplateResult;
    renderRequiredNumberField(
        path: PathSegment[],
        labelKey: string,
        explicitValue?: unknown,
        step?: string,
        helpKey?: string,
    ): TemplateResult;
    renderOptionalNumberField(
        path: PathSegment[],
        labelKey: string,
        helperKey?: string,
        helpKey?: string,
        options?: { min?: number; max?: number; step?: string; suffix?: string },
    ): TemplateResult;
    /** A ``choices`` field. The blank option unsets it, which is what an
     * optional condition's "absent means unconstrained" needs. */
    renderOptionalSelectField(
        path: PathSegment[],
        labelKey: string,
        options: { value: string; label: string }[],
        helpKey?: string,
    ): TemplateResult;
    renderHelpIcon(labelKey: string, ...contentKeys: (string | undefined)[]): TemplateResult | typeof nothing;
    renderSvgIcon(path: string, className: string): TemplateResult;
    renderDayClassificationField(
        path: PathSegment[],
        labelKey: string,
        helpKey: string,
    ): TemplateResult;
    /** A picker of the other controllables in the draft, of `controllableKinds`
     * (the appliance kinds when omitted): the `requires_appliance` provider and
     * the `ev_chargers` rows. A host method for the same reason the target
     * picker is one — the options come from the draft document, which a static
     * schema cannot carry. */
    renderControllablePicker(
        path: PathSegment[],
        labelKey: string,
        helpKey: string,
        controllableKinds?: string[],
        excludeIds?: ReadonlySet<string>,
    ): TemplateResult;
    /** The target picker, which needs draft and live state the schema cannot carry. */
    renderControllableTargetFields(
        optimizerIndex: number,
        kind: string,
    ): TemplateResult | typeof import("lit").nothing;
    /** Home Assistant's own condition builder, for a group's `custom` list. */
    renderCustomConditions(path: PathSegment[]): TemplateResult;

    /**
     * The condition group whose name is being renamed inline, if any.
     *
     * Editor state rather than group-renderer state, because the renderers are
     * plain functions — and because only one name can be under edit at a time,
     * which a single slot expresses and a per-group flag does not.
     */
    editingGroupName: GroupNameEdit | null;
    setEditingGroupName(target: GroupNameEdit | null): void;
}

export interface GroupNameEdit {
    optimizerIndex: number;
    groupIndex: number;
}

/**
 * Translation key for a field's label, most specific first.
 *
 * `window.start` looks for `window_start` before `start`; `battery_first.margin_pct`
 * finds the shared `margin_pct`. So a field that means the same thing everywhere
 * needs one string, not five, while a field that needs disambiguating can have it.
 */
export function fieldLabelKey(
    host: OptimizerEditorHost,
    field: SchemaField,
    parents: string[] = [],
): string {
    return firstTranslated(host, "editor.fields", [
        [...parents, field.key].join("_"),
        field.key,
    ]);
}

/**
 * Translation key for a field's help text: per kind, then shared.
 *
 * The last candidate is returned even when it too is missing, so an
 * undocumented field renders the loud missing-translation marker rather than
 * silently looking finished.
 */
export function fieldHelpKey(
    host: OptimizerEditorHost,
    kind: string,
    field: SchemaField,
    parents: string[] = [],
): string {
    const qualified = [...parents, field.key].join("_");
    return firstTranslated(host, "editor.help", [
        `${kind}_${qualified}`,
        `${kind}_${field.key}`,
        qualified,
        field.key,
    ]);
}

/**
 * The visible label for one value of a ``choices`` field.
 *
 * Falls back to the raw value rather than to the missing-translation marker: a
 * choice is a word the backend accepts, so an untranslated one is still
 * *usable*, unlike an untranslated field name.
 */
export function fieldChoiceLabel(
    host: OptimizerEditorHost,
    field: SchemaField,
    choice: string,
): string {
    const key = `editor.choices.${field.key}_${choice}`;
    return isTranslated(host, key) ? host.t(key) : choice;
}

function firstTranslated(
    host: OptimizerEditorHost,
    prefix: string,
    names: string[],
): string {
    const keys = names.map((name) => `${prefix}.${name}`);
    return keys.find((key) => isTranslated(host, key)) ?? keys[keys.length - 1];
}

/** Whether a key resolves to real text rather than the visible missing-key marker. */
function isTranslated(host: OptimizerEditorHost, key: string): boolean {
    return getLocalizeFunction().has(key);
}
