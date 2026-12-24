import { html, nothing, type TemplateResult } from "lit";
import { ref } from "lit/directives/ref.js";

import { asJsonArray, asJsonObject } from "../config/config-document";
import {
    countSummary,
    preventSummaryToggle,
    renderAddLeaf,
    renderDayClassificationField,
    renderHelpIcon,
    renderLabelRow,
    renderMoreRow,
    renderMoreSettings,
    renderOptionalNumberField,
    renderOptionalSelectField,
    renderSvgIcon,
} from "../config/form-fields";
import {
    renderDragHandle,
    renderRemoveButton,
    renderSortableList,
} from "../config/sortable-list";
import type { PathSegment } from "../config/types";
import {
    renderRequiredNumber,
    renderSchemaFields,
    renderSwitchField,
} from "./optimizer-field-renderer";
import {
    customConditionsSummary,
    fieldPlacement,
    fieldUnit,
    groupSummary,
    optimizerValues,
    selectFields,
    type FieldSource,
    type FoldedRow,
} from "./optimizer-layout";
import {
    fieldChoiceLabel,
    fieldHelpKey,
    fieldLabelKey,
    type OptimizerConfigBucket,
    type OptimizerEditorHost,
    type OptimizerSchema,
    type SchemaConditionType,
    type SchemaField,
} from "./optimizer-schema";

const PENCIL_ICON =
    "M20.71,7.04C21.1,6.65 21.1,6 20.71,5.63L18.37,3.29C18,2.9 17.35,2.9 16.96,3.29L15.12,5.12L18.87,8.87M3,17.25V21H6.75L17.81,9.93L14.06,6.18L3,17.25Z";

/**
 * Everything an optimizer is set to below its targets: the params once, and
 * the conditions once per group of the ORed list.
 *
 * One group is not drawn as a group: its conditions sit under "Runs when",
 * and the rest is folded under one "More settings". Two or more are folded
 * rows, each saying what it requires, with the same split inside.
 *
 * Widgets are keyed by condition *type*, not by optimizer kind, so the
 * day-classification picker is one component wherever `run_when` appears and
 * the numeric thresholds share one widget. What is open and what is folded is
 * `optimizer-layout.ts`.
 *
 * Zero groups is an invalid automation, so the last group has no remove button
 * and new optimizers are seeded with one. The UI cannot reach the unsavable
 * state in the first place.
 */

export interface ConditionGroupsOptions {
    host: OptimizerEditorHost;
    schema: OptimizerSchema;
    /** Which bucket the optimizer lives in -- roots every path here. */
    bucket: OptimizerConfigBucket;
    /** Index of the optimizer inside that bucket. */
    optimizerIndex: number;
    addGroup(): void;
    removeGroup(groupIndex: number): void;
    moveGroup(groupIndex: number, targetIndex: number): void;
}

export function optimizerPathOf({ bucket, optimizerIndex }: ConditionGroupsOptions): PathSegment[] {
    return ["automation", bucket, optimizerIndex];
}

/** The card's body below the open params. */
export function renderConditionGroups(options: ConditionGroupsOptions): TemplateResult {
    const { host, schema } = options;
    const optimizerPath = optimizerPathOf(options);
    const groupsPath = [...optimizerPath, "conditions"];
    const groups = asJsonArray(host.getValue(groupsPath)) ?? [];
    const paramRows = renderPlacedRows(options, "params", 0);

    if (groups.length === 1) {
        const name = asJsonObject(groups[0])?.name;
        return html`
            ${schema.conditionTypes.length || name // Nothing to list under it otherwise.
                ? renderHeading(
                      host,
                      "editor.optimizer.runs_when",
                      "editor.helpers.condition_groups",
                      name ? renderGroupName(options, [...groupsPath, 0], 0) : nothing,
                  )
                : nothing}
            ${renderOpenConditions(options, 0)}
            ${renderMoreSettings(host, [
                ...renderPlacedRows(options, "conditions", 0),
                ...paramRows,
                ...renderGroupRows(options, 0, false),
            ])}
            ${renderAddLeaf(host.t("editor.actions.split_condition_groups"), options.addGroup, "add-condition-group")}
        `;
    }
    return html`
        ${renderMoreSettings(host, paramRows)}
        ${renderHeading(host, "editor.optimizer.runs_when_any", "editor.helpers.condition_groups")}
        ${renderSortableList({
            items: groups,
            containerClass: "condition-group-list",
            renderItem: (_group, groupIndex) => renderGroup(options, groupIndex),
            onMove: (oldIndex, newIndex) => options.moveGroup(oldIndex, newIndex),
        })}
        ${renderAddLeaf(host.t("editor.actions.add_condition_group"), options.addGroup, "add-condition-group")}
    `;
}

/** A heading inside the body, with its ? and, for the lone group, its stored name. */
function renderHeading(
    host: OptimizerEditorHost,
    labelKey: string,
    helpKey: string,
    name: TemplateResult | typeof nothing = nothing,
): TemplateResult {
    return html`
        <div class="optimizer-heading">
            <strong>${host.t(labelKey)}</strong>
            ${renderHelpIcon(host, labelKey, helpKey)}
            ${name}
        </div>
    `;
}

/** One of several groups: a folded row that says what it requires. */
function renderGroup(options: ConditionGroupsOptions, groupIndex: number): TemplateResult {
    const { host, schema } = options;
    const optimizerPath = optimizerPathOf(options);
    return renderMoreRow(
        host,
        {
            labelKey: "editor.card.condition_group",
            lead: renderDragHandle(host),
            title: renderGroupName(options, [...optimizerPath, "conditions", groupIndex], groupIndex),
            summary: groupSummary(optimizerValues(host, schema, optimizerPath, groupIndex), schema),
            row: `group:${groupIndex}`,
            actions: renderRemoveButton(host, {
                className: "remove-condition-group",
                onRemove: () => options.removeGroup(groupIndex),
            }),
        },
        html`
            ${renderOpenConditions(options, groupIndex)}
            ${renderPlacedRows(options, "conditions", groupIndex)}
            ${renderGroupRows(options, groupIndex, true)}
        `,
    );
}

/**
 * The folded rows a group has whatever its kind: its param overrides and its
 * custom conditions.
 *
 * Overriding the params only says something among several groups, so a lone
 * one shows the row just while it still stores overrides, to clear them.
 */
function renderGroupRows(
    options: ConditionGroupsOptions,
    groupIndex: number,
    several: boolean,
): (TemplateResult | typeof nothing)[] {
    const { host, schema } = options;
    const optimizerPath = optimizerPathOf(options);
    const groupPath = [...optimizerPath, "conditions", groupIndex];
    const overrides = countLeaves(host.getValue([...groupPath, "params"]));
    // A param the reader refuses per group must not appear in the override form
    // — offering it would produce a config that cannot be saved. The schema is
    // the single source for that, so nothing here names a field.
    const overridableParams = overridableFields(schema.params);
    return [
        overridableParams.length && (several || overrides)
            ? renderMoreRow(
                  host,
                  {
                      labelKey: "editor.fields.group_params_override",
                      helpKey: "editor.helpers.group_params_override",
                      row: "overrides",
                      summary: overrides
                          ? countSummary(host, "editor.summaries.overridden", overrides)
                          : host.t("editor.summaries.none"),
                  },
                  html`
                      <div class="field-grid field-grid--two">
                          ${renderSchemaFields(host, overridableParams, {
                              basePath: [...groupPath, "params"],
                              kind: schema.kind,
                              inheritFrom: [...optimizerPath, "params"],
                          })}
                      </div>
                  `,
              )
            : nothing,
        renderMoreRow(
            host,
            {
                labelKey: "editor.fields.custom_conditions",
                helpKey: "editor.helpers.custom_conditions",
                row: "custom",
                summary: customConditionsSummary(optimizerValues(host, schema, optimizerPath, groupIndex)),
            },
            host.renderCustomConditions([...groupPath, "custom"]),
        ),
    ];
}

/** The fields a group may override, at any depth; an object left with none is gone too. */
function overridableFields(fields: SchemaField[]): SchemaField[] {
    return fields.flatMap((field) => {
        if (field.overridable === false) return [];
        if (!field.fields || field.type !== "object") return [field];
        const children = overridableFields(field.fields);
        return children.length ? [{ ...field, fields: children }] : [];
    });
}

/** How many values an override holds, however deep. */
function countLeaves(value: unknown): number {
    const object = asJsonObject(value);
    return object
        ? Object.values(object).reduce((count: number, child) => count + countLeaves(child), 0)
        : value === undefined ? 0 : 1;
}

/**
 * The group's name in its heading: a label with an edit affordance, or the
 * input once that is clicked.
 *
 * Renaming lives here rather than in a field in the body because the name *is*
 * the group's heading — editing it anywhere else means looking at one string
 * while typing another.
 */
function renderGroupName(
    options: ConditionGroupsOptions,
    groupPath: PathSegment[],
    groupIndex: number,
): TemplateResult {
    const { host, optimizerIndex } = options;
    const group = asJsonObject(host.getValue(groupPath)) ?? {};
    const name = typeof group.name === "string" ? group.name : "";
    // The position-based label a group falls back to. It is what the input is
    // seeded with, so renaming starts from what the user is looking at rather
    // than from an empty box.
    const displayed = name || defaultGroupName(host, groupIndex);
    const editing =
        host.editingGroupName?.optimizerIndex === optimizerIndex &&
        host.editingGroupName?.groupIndex === groupIndex;

    // Escape swaps the input back for the label, and removing a focused input
    // fires `blur` on the way out — which would commit the text the user just
    // abandoned. One flag per render, so it lives exactly as long as this input.
    let abandoned = false;

    const commit = (raw: string): void => {
        if (abandoned) return;
        const trimmed = raw.trim();
        // Committing the untouched fallback keeps the name implicit, so a group
        // that is still "Group 2" renumbers when it moves instead of freezing.
        const next =
            trimmed.length && trimmed !== defaultGroupName(host, groupIndex)
                ? trimmed
                : undefined;
        host.setValue([...groupPath, "name"], next);
        host.setEditingGroupName(null);
    };

    if (!editing) {
        return html`<span class="condition-group-title">
            <strong class="condition-group-name">${displayed}</strong>
            <button
                type="button"
                class="icon-button rename-condition-group"
                aria-label=${host.t("editor.actions.rename_condition_group")}
                title=${host.t("editor.actions.rename_condition_group")}
                @click=${(event: Event) => {
                    preventSummaryToggle(event);
                    host.setEditingGroupName({ optimizerIndex, groupIndex });
                }}
            >
                ${renderSvgIcon(PENCIL_ICON, "icon-button-glyph")}
            </button>
        </span>`;
    }

    return html`
        <input
            class="condition-group-name-input"
            .value=${displayed}
            ${ref((element) => {
                const input = element as HTMLInputElement | undefined;
                if (!input) return;
                // Next frame, not now: `ref` fires while the element is still
                // being committed, and focusing a not-yet-connected node is a
                // no-op. Re-checked inside because `ref` also runs on every
                // later render, and re-selecting mid-edit would fight the caret.
                requestAnimationFrame(() => {
                    if (input.isConnected && !input.matches(":focus")) input.select();
                });
            })}
            @click=${preventSummaryToggle}
            @blur=${(event: Event) =>
                commit((event.currentTarget as HTMLInputElement).value)}
            @keydown=${(event: KeyboardEvent) => {
                if (event.key === "Enter") {
                    event.preventDefault();
                    commit((event.currentTarget as HTMLInputElement).value);
                } else if (event.key === "Escape") {
                    event.preventDefault();
                    abandoned = true;
                    host.setEditingGroupName(null);
                }
            }}
            @keyup=${(event: KeyboardEvent) => {
                // The summary around the input folds on the keyup of Space; the
                // space itself is typed before it.
                if (event.key === " ") event.preventDefault();
            }}
        />
    `;
}

function defaultGroupName(host: OptimizerEditorHost, groupIndex: number): string {
    return host.t("editor.dynamic.condition_group", { index: groupIndex + 1 });
}

/** The folded rows of one source's fields, each saying what it is set to. */
function renderPlacedRows(
    options: ConditionGroupsOptions,
    source: FieldSource,
    groupIndex: number,
): TemplateResult[] {
    const { host, schema } = options;
    const optimizerPath = optimizerPathOf(options);
    const values = optimizerValues(host, schema, optimizerPath, groupIndex);
    const content = (row: FoldedRow) =>
        source === "params"
            ? renderSchemaFields(host, selectFields(schema.params, row.fields), {
                  basePath: [...optimizerPath, "params"],
                  kind: schema.kind,
              })
            : renderConditions(options, row.fields, groupIndex);
    return fieldPlacement(schema, source).rows.map((row) =>
        renderMoreRow(
            host,
            { labelKey: row.labelKey, helpKey: row.helpKey, row: row.key, summary: row.summary(values) },
            html`<div class="field-grid field-grid--two">${content(row)}</div>`,
        ),
    );
}

/**
 * The group's open conditions: one grid, or — when the schema groups them —
 * a subheading and a grid per section.
 */
function renderOpenConditions(
    options: ConditionGroupsOptions,
    groupIndex: number,
): TemplateResult | typeof nothing | (TemplateResult | typeof nothing)[] {
    const { host, schema } = options;
    const { open } = fieldPlacement(schema, "conditions");
    const renderGrid = (keys: string[]) => {
        const conditions = renderConditions(options, keys, groupIndex);
        return conditions.length
            ? html`<div class="field-grid field-grid--two">${conditions}</div>`
            : nothing;
    };
    const sections = schema.conditionSections ?? [];
    if (!sections.length) return renderGrid(open);
    return sections.map((section) => {
        const keys = section.conditionTypes.filter((key) => open.includes(key));
        const textKey = `${schema.kind}_${section.key}`;
        return keys.length
            ? html`
                  ${renderHeading(host, `editor.sections.${textKey}`, `editor.helpers.${textKey}`)}
                  ${renderGrid(keys)}
              `
            : nothing;
    });
}

function renderConditions(
    options: ConditionGroupsOptions,
    keys: string[],
    groupIndex: number,
): TemplateResult[] {
    const { host, schema } = options;
    const groupPath = [...optimizerPathOf(options), "conditions", groupIndex];
    return keys.flatMap((key) => {
        const condition = schema.conditionTypes.find((candidate) => candidate.key === key);
        return condition ? [renderConditionWidget(host, schema, condition, groupPath)] : [];
    });
}

function renderConditionWidget(
    host: OptimizerEditorHost,
    schema: OptimizerSchema,
    condition: SchemaConditionType,
    groupPath: PathSegment[],
): TemplateResult {
    const { key, field } = condition;
    const path: PathSegment[] = [...groupPath, key];
    const labelKey = fieldLabelKey(host, field);
    const helpKey = fieldHelpKey(host, schema.kind, field);
    if (field.type === "day_classifications") {
        return renderDayClassificationField(host, path, labelKey, helpKey, field.default);
    }
    // Keyed by condition type, like the day-classification picker above: this
    // one's options are the *other appliances in the draft*, which no field
    // facet can express. Without it the string field would fall through to the
    // number input below and render as a box its value cannot be typed into.
    if (key === "requires_appliance") {
        return html`
            <div class="field">
                ${renderLabelRow(host, labelKey, helpKey)}
                ${host.renderControllablePicker(path, labelKey, { blankKey: "editor.more_settings.none" })}
            </div>
        `;
    }
    // Dispatch on `choices` before type, because a choices field is a picker
    // whatever it is made of — a string-valued condition would otherwise fall
    // through to the number input and render as a box its value cannot be typed
    // into. No condition uses it today (`ensure_self_sustainability` did, until
    // its two words became one number), but the ordering is the invariant, not
    // the caller.
    if (field.choices?.length) {
        return renderOptionalSelectField(
            host,
            path,
            labelKey,
            field.choices.map((choice) => ({
                value: choice,
                label: fieldChoiceLabel(host, field, choice),
            })),
            helpKey,
        );
    }
    if (field.type === "boolean") {
        return renderSwitchField(host, path, labelKey, helpKey, field);
    }
    if (field.required === false) {
        // Clearing an optional number deletes the key; `null` would read as misconfigured.
        return renderOptionalNumberField(host, path, labelKey, undefined, helpKey, {
            suffix: fieldUnit(host, key),
        });
    }
    return renderRequiredNumber(host, path, labelKey, helpKey, field);
}
