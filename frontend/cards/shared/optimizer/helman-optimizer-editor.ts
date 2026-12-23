import type { HomeAssistant } from "../../../types/ha";
import { LitElement, html, nothing, type PropertyValues, type TemplateResult } from "lit";
import { property, state } from "lit/decorators.js";
import { keyed } from "lit/directives/keyed.js";

import {
    asJsonArray,
    asJsonObject,
    appendListItem,
    cloneJson,
    getValueAtPath,
    moveListItem,
    removeListItem,
    setValueAtPath,
    unsetValueAtPath,
} from "../config/config-document";
import { defineOnce } from "../define-once";
import { configFormStyles } from "../config/form-styles";
import {
    booleanValue,
    countSummary,
    joinSummary,
    renderAddLeaf,
    renderHelpDialog,
    renderLabelRow,
    renderOptionalSelect,
    setRequiredString,
    stringValue,
    type FormFieldHost,
    type HelpDialogState,
} from "../config/form-fields";
import {
    parseItemYaml,
    renderItemModeToggle,
    renderItemYamlEditor,
    type YamlEditorValueChangedDetail,
} from "../config/item-yaml";
import { iterDevices } from "../config/devices";
import { loadHaYamlEditor } from "../load-ha-elements";
import {
    renderDragHandle,
    renderRemoveButton,
    renderSortableList,
} from "../config/sortable-list";
import type {
    JsonObject,
    JsonValue,
    PathSegment,
} from "../config/types";
import type { ApplianceMetadataResponse } from "../config/types";
import {
    buildControllableSelectionState,
    buildClimateModeFieldState,
    type ControllableSelectionState,
    type ControllableTargetOption,
    type SurplusClimateModeFieldState,
} from "./controllable-target-ui";
import { optimizerName } from "../../node-detail/node-detail-schedule";
import { optimizerCardChips, renderOptimizerBody, renderOptimizerSummary } from "./optimizer-card";
import type { ConditionGroupsOptions } from "./optimizer-condition-groups";
import { isSet } from "./optimizer-layout";
import { optimizerCardStyles } from "./optimizer-styles";
import type {
    ControllablePickerOptions,
    GroupNameEdit,
    OptimizerConfigBucket,
    OptimizerEditorHost,
    OptimizerSchema,
    OptimizerSchemaDocument,
} from "./optimizer-schema";

// DUMMY: reuse Home Assistant's visual condition builder.
const OPTIMIZER_CONDITION_SELECTOR = {
    condition: {},
} as const;

/**
 * Deep value equality, for "is this still the optimizer I am editing?".
 *
 * `JSON.stringify` would answer that by key order too, and a YAML edit is
 * free to reorder keys.
 */
function jsonEquals(a: unknown, b: unknown): boolean {
    if (a === b) {
        return true;
    }
    if (Array.isArray(a) || Array.isArray(b)) {
        return (
            Array.isArray(a) &&
            Array.isArray(b) &&
            a.length === b.length &&
            a.every((item, index) => jsonEquals(item, b[index]))
        );
    }
    if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
        return false;
    }
    const left = a as Record<string, unknown>;
    const right = b as Record<string, unknown>;
    const keys = Object.keys(left);
    return (
        keys.length === Object.keys(right).length &&
        keys.every((key) => key in right && jsonEquals(left[key], right[key]))
    );
}

/**
 * "Same optimizer, with its Enabled switch flipped."
 *
 * The one summary control that rewrites the optimizer while YAML mode is open,
 * so the one change that must not be mistaken for a different optimizer landing
 * at this index. Anything else -- a moved neighbour, a remove, a refreshed draft
 * -- is a replacement, and closes the editor.
 */
function differsOnlyByEnabled(current: unknown, snapshot: unknown): boolean {
    const left = asJsonObject(current);
    const right = asJsonObject(snapshot);
    if (!left || !right) {
        return false;
    }
    const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
    keys.delete("enabled");
    return [...keys].every((key) => jsonEquals(left[key], right[key]));
}

function targetsVehicle(schema: OptimizerSchema): boolean {
    return schema.target.some((field) => field.key === "vehicle_id");
}

/** The cars the draft gives an EV charger, as select options. */
function draftVehicles(config: JsonObject | null, chargerId: string): { value: string; label: string }[] {
    const charger = iterDevices(config).find(({ device }) => device.id === chargerId)?.device;
    return (asJsonArray(charger?.vehicles) ?? []).flatMap((entry) => {
        const vehicle = asJsonObject(entry);
        const id = stringValue(vehicle?.id);
        return id ? [{ value: id, label: stringValue(vehicle?.name) || id }] : [];
    });
}

/** What the editor emits when the reader changes something. */
export interface OptimizerConfigChangedDetail {
    /** The whole document, with this optimizer's subtree rewritten. */
    config: JsonObject;
}

/**
 * One optimizer's editing surface, as an element.
 *
 * The schema-driven renderers next door have always been plain functions over
 * an `OptimizerEditorHost`; what was missing was an implementation of that host
 * outside the 5000-line config panel. This is it, and it is what makes editing
 * an optimizer from the solar inspector the *same* code as editing it from the
 * config editor rather than a second one that looks similar for a while.
 *
 * ### Why it takes the whole document
 *
 * Every path the renderers build is absolute -- `optimizer-card.ts` roots its
 * card at `automation.<bucket>[index]`, `optimizer-condition-groups.ts` roots
 * the group list at the same place. More than tidiness keeps it that way: the
 * target picker reads the document's `devices` tree to name its options,
 * and a group's param override renders the *master* params as its placeholders.
 * An element handed one optimizer in isolation would have to be handed those
 * too, under different names, and every path in the renderers would have to be
 * rewritten relative. So the element takes the document and an index, and the
 * renderers are untouched.
 *
 * ### Why it does not own the document
 *
 * It edits a clone and reports it. Whoever mounted it decides what that means:
 * the panel marks itself dirty and drops its validation report, the inspector's
 * dialog holds the draft until "Save and restart". Neither belongs here, and an
 * element that saved would be unusable in the other place.
 */
export class HelmanOptimizerEditor
    extends LitElement
    implements FormFieldHost, OptimizerEditorHost
{
    static styles = [configFormStyles, optimizerCardStyles];

    /** The whole config document. Not mutated -- edits are reported, not applied. */
    @property({ attribute: false }) config: JsonObject | null = null;

    /**
     * Which bucket this card's optimizer lives in -- `automation.appliance_optimizers`
     * or `automation.system_optimizers`. Rooting `_basePath`, so every path this
     * element and the renderers it drives build follows from it.
     */
    @property({ type: String }) bucket: OptimizerConfigBucket = "appliance_optimizers";

    /** Which entry of that bucket this card edits. */
    @property({ type: Number }) index = 0;

    @property({ attribute: false }) schema: OptimizerSchemaDocument | null = null;

    @property({ attribute: false })
    applianceMetadata: ApplianceMetadataResponse | null = null;

    @property({ attribute: false }) hass?: HomeAssistant;

    @property({ type: Boolean }) narrow = false;

    /**
     * Whether the card starts open.
     *
     * Collapsed in a list, where the summary line is how you find the one you
     * want. Open where the card *is* the screen -- the edit dialog opens on one
     * optimizer the reader has already chosen, and asking them to click it open
     * would be asking twice.
     */
    @property({ type: Boolean }) expanded = false;

    @property({ attribute: false }) localize: (key: string, values?: Record<string, string | number>) => string = (key) => key;

    /**
     * A validation warning against this optimizer, or none.
     *
     * Only `required_appliance_planned_later` reaches here today -- reordering
     * within the appliance section is the fix for it, so the card the warning
     * is *about* is where a reader can act on it, not only the validation panel.
     * A message rather than a code: the panel already has the backend's wording
     * and there is no second copy to keep in step with it here.
     */
    @property({ attribute: false }) warning: string | null = null;

    /**
     * The controls in the card's summary, around the Visual / YAML switch it is
     * handed. Without one the switch stands alone.
     *
     * Supplied by the mounter rather than rendered here, because reordering and
     * deleting are *pipeline* operations: they change which optimizers exist,
     * which is the document's business and not one card's. The inspector's
     * dialog passes only the Enabled switch and gets a card with no way to disturb
     * the list it came from.
     */
    @property({ attribute: false })
    listActions?: (basePath: PathSegment[], enabled: boolean, modeToggle: TemplateResult) => TemplateResult;

    @state() private _help: HelpDialogState | null = null;

    @state() private _editingGroupName: GroupNameEdit | null = null;

    /**
     * This card's YAML mode, or `null` for the visual form.
     *
     * The mode lives here rather than with whoever mounted the card, because
     * it edits this one optimizer and nothing else -- so the config panel and
     * the inspector's edit dialog both get the switch without plumbing.
     * `value` is what the editor was seeded with and what the last valid edit
     * produced; `error` is what the last invalid one said.
     */
    @state() private _yaml: { value: JsonValue; error: string | null } | null = null;

    /**
     * YAML mode follows the optimizer, not the position.
     *
     * Lit reuses an element by its position in the list, so after a drag or a
     * remove the element sitting at this index is handed a *different*
     * optimizer -- and an open YAML editor would go on editing the one that
     * moved away. One rule covers moves, removes and an auto-refresh swapping
     * the draft underneath: if what is at `_basePath` is no longer what this
     * editor is editing, drop back to visual.
     *
     * Only when the document itself changed. A valid edit sets `_yaml` and
     * reports the new document, and this element updates before its mounter
     * has handed the new one back -- checking then would read the pre-edit
     * value and close the editor on every keystroke.
     *
     * The Enabled switch is the exception, and it has to be. It lives in the
     * summary, so it stays live while the body is a YAML editor, and flipping it
     * rewrites `enabled` at this very path -- which looked exactly like a
     * different optimizer arriving. That closed YAML mode mid-edit and threw the
     * reader's text away, including the erroring text `_exitYamlMode` refuses to
     * let them abandon. A change that touches nothing but `enabled` is this same
     * optimizer being toggled, so the snapshot takes the new value and the editor
     * stays open. Only the snapshot moves: `ha-yaml-editor` seeds from
     * `defaultValue` in `firstUpdated` and we leave `autoUpdate` off, so nothing
     * reseeds the text under the cursor.
     */
    protected willUpdate(changed: PropertyValues): void {
        if (
            !this._yaml ||
            !(changed.has("config") || changed.has("bucket") || changed.has("index"))
        ) {
            return;
        }
        const current = this.getValue(this._basePath);
        if (jsonEquals(current, this._yaml.value)) {
            return;
        }
        if (differsOnlyByEnabled(current, this._yaml.value)) {
            this._yaml = { ...this._yaml, value: current as JsonValue };
            return;
        }
        this._yaml = null;
    }

    render(): TemplateResult | typeof nothing {
        const optimizer = asJsonObject(this.getValue(this._basePath));
        if (!optimizer) {
            return nothing;
        }
        const kind = stringValue(optimizer.kind);
        const schema = this.schema?.kinds.find((entry) => entry.kind === kind);
        return html`
            ${this._yaml
                ? this._renderYamlCard(schema)
                : schema
                  ? this._renderCard(schema)
                  : this._renderUnsupported(optimizer, kind)}
            ${renderHelpDialog(this, this._help, () => {
                this._help = null;
            })}
        `;
    }

    /**
     * The card while it is being edited as YAML, whatever its kind.
     *
     * One shell for both a known and an unknown kind, deliberately outside the
     * schema branch. Retyping `kind:` -- the very thing the unsupported card's
     * YAML exists for -- passes through an unknown kind on nearly every
     * keystroke (`charge_hol`), and the visual and unsupported cards are two
     * different Lit templates: crossing between them tore the `<details>` down
     * and rebuilt it, losing the open state along with the editor's focus,
     * cursor and formatting, then doing it again once the kind became valid.
     * Rendered from the same template throughout, the editor survives typing.
     *
     * Titled like the visual card while the kind is known, and "Optimizer N"
     * while it is not, so a half-typed kind only changes the text, never the
     * template. Always open, because YAML mode is entered deliberately and a
     * collapsed card would hide the editor it just opened.
     */
    private _renderYamlCard(schema: OptimizerSchema | undefined): TemplateResult {
        return html`
            <details class=${this._cardClass()} open>
                ${renderOptimizerSummary({
                    title: schema
                        ? this._cardHeading(schema).title
                        : this.t("editor.dynamic.optimizer", { index: this.index + 1 }),
                    subtitle: this.t("editor.mode.yaml"),
                    actions: this._renderSummaryActions(),
                })}
                <div class="appliance-body">${this._renderYamlEditor()}</div>
            </details>
        `;
    }

    private _renderCard(schema: OptimizerSchema): TemplateResult {
        const options: ConditionGroupsOptions = {
            host: this,
            schema,
            bucket: this.bucket,
            optimizerIndex: this.index,
            addGroup: () => this._addConditionGroup(schema),
            removeGroup: (groupIndex) =>
                this._mutate((draft) => {
                    removeListItem(draft, [...this._basePath, "conditions"], groupIndex);
                    this._keepRestricted(draft, 0, true);
                }),
            moveGroup: (groupIndex, targetIndex) =>
                this._mutate((draft) =>
                    moveListItem(
                        draft,
                        [...this._basePath, "conditions"],
                        groupIndex,
                        targetIndex,
                    ),
                ),
        };
        return html`
            <details class=${this._cardClass()} data-kind=${schema.kind} ?open=${this.expanded}>
                ${renderOptimizerSummary({
                    ...this._cardHeading(schema),
                    chips: optimizerCardChips(options),
                    warning: this.warning
                        ? { label: this.t("editor.badges.optimizer_warning"), message: this.warning }
                        : null,
                    actions: this._renderSummaryActions(),
                })}
                <div class="appliance-body">${renderOptimizerBody(options)}</div>
            </details>
        `;
    }

    private get _enabled(): boolean {
        return booleanValue(this.getValue([...this._basePath, "enabled"]), true);
    }

    private _cardClass(): string {
        return `list-card optimizer-card optimizer-card--${this._enabled ? "enabled" : "disabled"}`;
    }

    private _renderSummaryActions(): TemplateResult {
        const modeToggle = this._renderModeToggle();
        return this.listActions?.(this._basePath, this._enabled, modeToggle) ?? modeToggle;
    }

    /**
     * A kind the served schema does not describe.
     *
     * Shown raw rather than hidden: the optimizer is running, and a card that
     * silently omitted it would read as "this automation has fewer rules than
     * it has".
     */
    private _renderUnsupported(optimizer: JsonObject, kind: string): TemplateResult {
        return html`
            <details class=${this._cardClass()} ?open=${this.expanded}>
                ${renderOptimizerSummary({
                    title: this.t("editor.dynamic.optimizer", { index: this.index + 1 }),
                    subtitle: this.t("editor.dynamic.unsupported_optimizer_kind", {
                        kind: kind || this.t("editor.values.unknown"),
                    }),
                    actions: this._renderSummaryActions(),
                })}
                <div class="appliance-body">
                    <pre class="raw-preview">${JSON.stringify(optimizer, null, 2)}</pre>
                </div>
            </details>
        `;
    }

    /**
     * What tells the card from the others in its list.
     *
     * An inverter kind is titled by the kind, since they all act on the one
     * inverter; an appliance kind by the names of its targets, in priority
     * order, with the kind under them. With no target chosen yet the title
     * falls back to the kind. Two optimizers of the same kind and target share
     * a title; their place in the list tells them apart. The id is never shown.
     */
    private _cardHeading(schema: OptimizerSchema): { title: string; subtitle: string } {
        const kindTitle =
            optimizerName(schema.kind, this.localize) ??
            this.t("editor.dynamic.optimizer", { index: this.index + 1 });
        const states = this._targetsControllable(schema)
            ? this._targetPaths(schema).map((targetPath) => this._selectionState(schema, targetPath))
            : [];
        const selected = states.flatMap((state) =>
            state.selectedOption ? [this._controllableName(state.selectedOption)] : [],
        );
        const stale = states.find((state) => state.selectedMissingFromDraft);
        const targets =
            selected.join(", ") ||
            (stale ? this.t("editor.dynamic.stale_appliance", { id: stale.selectedId }) : "");
        if (!this._targetsControllableGroup(schema) && schema.bucket !== "appliance") {
            return { title: kindTitle, subtitle: joinSummary([targets, this.t("editor.summaries.system")]) };
        }
        const modes = new Set(
            this._targetPaths(schema).map((targetPath) =>
                stringValue(this.getValue([...targetPath, "climate_mode"])),
            ),
        );
        const [mode] = modes;
        return {
            title: targets || kindTitle,
            subtitle: joinSummary([
                kindTitle,
                states.length > 1 ? countSummary(this, modes.has("") ? "editor.summaries.appliances" : "editor.summaries.climates", states.length) : "",
                modes.size === 1 && mode ? this._climateModeLabel(mode, false).toLowerCase() : "",
            ]),
        };
    }

    /**
     * Whether the schema declares a target at all, in either of its two shapes:
     * a flat `controllable_id` (the inverter kinds, a solar charged car) or an ordered
     * `controllables` group (`appliance_runtime`).
     */
    private _targetsControllable(schema: OptimizerSchema): boolean {
        return (
            this._targetsControllableGroup(schema) ||
            schema.target.some((field) => field.key === "controllable_id")
        );
    }

    private _targetsControllableGroup(schema: OptimizerSchema): boolean {
        return schema.target.some(
            (field) => field.key === "controllables" && field.type === "object_list",
        );
    }

    private get _targetListPath(): PathSegment[] {
        return [...this._basePath, "target", "controllables"];
    }

    /**
     * Where each target lives: one path per group member, in priority order, or
     * the flat `target` itself. Every per-target helper takes one of these.
     */
    private _targetPaths(schema: OptimizerSchema): PathSegment[][] {
        if (!this._targetsControllableGroup(schema)) {
            return [[...this._basePath, "target"]];
        }
        const members = asJsonArray(this.getValue(this._targetListPath)) ?? [];
        return members.map((_member, memberIndex) => [...this._targetListPath, memberIndex]);
    }

    private get _basePath(): PathSegment[] {
        return ["automation", this.bucket, this.index];
    }

    // --- FormFieldHost / OptimizerEditorHost --------------------------------

    t(key: string, values?: Record<string, string | number>): string {
        return this.localize(key, values);
    }

    getValue(path: PathSegment[]): unknown {
        return this.config ? getValueAtPath(this.config, path) : undefined;
    }

    setValue(path: PathSegment[], value: JsonValue | undefined): void {
        this._mutate((draft) => {
            if (value === undefined) {
                this._unsetValue(draft, path);
            } else {
                setValueAtPath(draft, path, value);
            }
            const groupsPath = [...this._basePath, "conditions"];
            const groupIndex = path[groupsPath.length];
            if (typeof groupIndex === "number" && groupsPath.every((segment, index) => segment === path[index])) {
                const key = path[groupsPath.length + 1];
                this._keepRestricted(draft, groupIndex, value === undefined && key !== "name");
            }
        });
    }

    /**
     * A kind with no params is nothing but its conditions, so an edit that
     * leaves its lone group without any must not turn it into "always". The
     * condition is then stored blank, which the backend refuses, until a
     * condition is set again.
     */
    private _keepRestricted(draft: JsonObject, groupIndex: number, cleared: boolean): void {
        const kind = getValueAtPath(draft, [...this._basePath, "kind"]);
        const schema = this.schema?.kinds.find((entry) => entry.kind === kind);
        const groups = asJsonArray(getValueAtPath(draft, [...this._basePath, "conditions"])) ?? [];
        const group = asJsonObject(groups[groupIndex]);
        if (!schema || schema.params.length || !schema.conditionTypes.length || !group) return;
        const keys = schema.conditionTypes.map((condition) => condition.key);
        const restricted = keys.some((key) => isSet(group[key])) || !!asJsonArray(group.custom)?.length;
        if (restricted) {
            if (group[keys[0]] === "") delete group[keys[0]];
        } else if (cleared && groups.length === 1) {
            group[keys[0]] = "";
        }
    }

    /**
     * Unsetting drops the containers it empties, but a condition group stays:
     * an empty one means "always", and losing it would change when the
     * optimizer runs, or leave it with no group at all.
     */
    private _unsetValue(draft: JsonObject, path: PathSegment[]): void {
        const groupsPath = [...this._basePath, "conditions"];
        const groupCount = (asJsonArray(getValueAtPath(draft, groupsPath)) ?? []).length;
        unsetValueAtPath(draft, path);
        const left = asJsonArray(getValueAtPath(draft, groupsPath)) ?? [];
        const groupIndex = path[groupsPath.length];
        if (left.length < groupCount && typeof groupIndex === "number") {
            setValueAtPath(draft, groupsPath, [...left.slice(0, groupIndex), {}, ...left.slice(groupIndex)]);
        }
    }

    openHelp(labelKey: string, contentKeys: readonly string[]): void {
        this._help = { labelKey, contentKeys };
    }

    controllableName(id: string): string {
        const { selectedOption } = buildControllableSelectionState(
            this.config,
            this.applianceMetadata,
            id,
            this.schema?.applianceKinds ?? [],
        );
        return selectedOption ? this._controllableName(selectedOption) : id;
    }

    get editingGroupName(): GroupNameEdit | null {
        return this._editingGroupName;
    }

    setEditingGroupName(target: GroupNameEdit | null): void {
        this._editingGroupName = target;
    }

    /**
     * Home Assistant's own condition builder, backed by a group's `custom` list.
     *
     * The list is ANDed at execution time; groups are ORed around it.
     */
    renderCustomConditions(path: PathSegment[]): TemplateResult {
        const conditions = asJsonArray(this.getValue(path)) ?? [];
        return html`
            <ha-selector
                .hass=${this.hass}
                .narrow=${this.narrow}
                .selector=${OPTIMIZER_CONDITION_SELECTOR}
                .value=${conditions}
                @value-changed=${(event: Event) => {
                    const value = (event as CustomEvent<{ value?: unknown }>).detail?.value;
                    this.setValue(
                        path,
                        Array.isArray(value) && value.length ? (value as JsonValue) : undefined,
                    );
                }}
            ></ha-selector>
        `;
    }

    /**
     * The target picker and, for a climate target, its mode.
     *
     * Half schema-driven: which controllable *kinds* may be offered comes from
     * the schema, but which instances exist, and the authorable modes of the
     * selected one, come from the draft document and the live registry, neither
     * of which a static schema can carry.
     *
     * A group target renders one row per member. The list *is* the priority
     * order -- the first member takes the surplus first -- so the rows are
     * numbered and dragged into place, by the same shared list helper as every
     * other ordered list in the editor.
     */
    renderControllableTargetFields(
        _optimizerIndex: number,
        kind: string,
    ): TemplateResult | typeof nothing {
        const schema = this.schema?.kinds.find((entry) => entry.kind === kind);
        if (!schema || !this._targetsControllable(schema)) {
            return nothing;
        }
        if (!this._targetsControllableGroup(schema)) {
            const targetPath: PathSegment[] = [...this._basePath, "target"];
            const state = this._selectionState(schema, targetPath);
            return html`
                ${state.selectedOption && state.options.length === 1
                    ? nothing // The one there is, already chosen: nothing to pick.
                    : html`
                          <div class="field">
                              ${renderLabelRow(
                                  this,
                                  "editor.fields.optimizer_target",
                                  "editor.help.optimizer_target",
                                  "editor.helpers.optimizer_target",
                              )}
                              ${this._renderTargetPicker(schema, targetPath)}
                          </div>
                      `}
                ${targetsVehicle(schema) ? this._renderVehiclePicker(targetPath) : nothing}
            `;
        }
        const targetPaths = this._targetPaths(schema);
        const total = targetPaths.length;
        // True of the whole list, not of any one row, so it is said once here
        // rather than repeated under every member's picker.
        const pendingReload = this._selectionState(schema, targetPaths[0] ?? []).options.some(
            (option) => option.selectionDisabled,
        );
        return html`
            <div class="field controllable-targets">
                ${renderLabelRow(
                    this,
                    "editor.fields.optimizer_targets",
                    "editor.help.optimizer_targets",
                    "editor.helpers.optimizer_targets",
                    "editor.help.appliance_runtime_climate_mode",
                )}
                ${pendingReload
                    ? html`<div class="helper">
                          ${this.t("editor.helpers.optimizer_target_pending_reload")}
                      </div>`
                    : nothing}
                ${renderSortableList({
                    items: targetPaths,
                    containerClass: "slim-rows controllable-target-rows",
                    onMove: (oldIndex, newIndex) => this._moveTarget(oldIndex, newIndex),
                    renderItem: (targetPath, memberIndex) => html`
                        <div class="slim-row controllable-target-row">
                            ${renderDragHandle(this)}
                            <div class="controllable-target-fields">
                                <div class="field">${this._renderTargetPicker(schema, targetPath)}</div>
                                ${this._renderTargetClimateMode(schema, targetPath)}
                            </div>
                            <div class="list-actions">
                                ${renderRemoveButton(this, {
                                    className: "remove-controllable-target",
                                    onRemove: () => this._removeTarget(memberIndex),
                                    disabled: total <= 1,
                                })}
                            </div>
                        </div>
                    `,
                })}
                ${renderAddLeaf(
                    this.t("editor.actions.add_controllable_target"),
                    () => this._addTarget(),
                    "add-controllable-target",
                )}
            </div>
        `;
    }

    /** The picker alone, with a line under it only when the target itself has a problem. */
    private _renderTargetPicker(schema: OptimizerSchema, targetPath: PathSegment[]): TemplateResult {
        const selectionState = this._selectionState(schema, targetPath);
        const notice = this._staleTargetNotice(selectionState);
        return html`
            <select
                class="controllable-target-picker"
                title=${this.t("editor.fields.optimizer_target")}
                aria-label=${this.t("editor.fields.optimizer_target")}
                @change=${(event: Event) =>
                    this._applyControllableIdChange(
                        schema,
                        targetPath,
                        (event.currentTarget as HTMLSelectElement).value,
                    )}
            >
                <option value="" ?selected=${selectionState.selectedId.length === 0}>
                    ${this.t("editor.values.select_controllable")}
                </option>
                ${selectionState.selectedMissingFromDraft && selectionState.selectedId.length > 0
                    ? html`
                          <option value=${selectionState.selectedId} ?selected=${true}>
                              ${this.t("editor.dynamic.stale_appliance", {
                                  id: selectionState.selectedId,
                              })}
                          </option>
                      `
                    : nothing}
                ${selectionState.options.map(
                    (option) => html`
                        <option
                            value=${option.id}
                            ?disabled=${option.selectionDisabled}
                            ?selected=${option.id === selectionState.selectedId}
                        >
                            ${this._targetOptionLabel(option)}
                        </option>
                    `,
                )}
            </select>
            ${notice ? html`<div class="helper">${notice}</div>` : nothing}
        `;
    }

    /** The chosen charger's cars, from the draft. */
    private _renderVehiclePicker(targetPath: PathSegment[]): TemplateResult {
        const path = [...targetPath, "vehicle_id"];
        const stored = stringValue(this.getValue(path));
        const chargerId = stringValue(this.getValue([...targetPath, "controllable_id"]));
        const options = draftVehicles(this.config, chargerId);
        if (stored && !options.some((option) => option.value === stored)) {
            options.unshift({ value: stored, label: this.t("editor.dynamic.stale_appliance", { id: stored }) });
        }
        return html`
            <div class="field vehicle-target">
                ${renderLabelRow(this, "editor.fields.optimizer_vehicle", "editor.help.optimizer_vehicle")}
                ${keyed(
                    // A new charger brings other options: a reused select would lose its choice.
                    chargerId,
                    renderOptionalSelect(
                        this,
                        path,
                        "editor.fields.optimizer_vehicle",
                        options,
                        this.t("editor.values.select_vehicle"),
                    ),
                )}
            </div>
        `;
    }

    private _renderTargetClimateMode(
        schema: OptimizerSchema,
        targetPath: PathSegment[],
    ): TemplateResult | typeof nothing {
        const climateModeFieldState = buildClimateModeFieldState(
            this._selectionState(schema, targetPath),
            stringValue(this.getValue([...targetPath, "climate_mode"])),
        );
        return climateModeFieldState.visible
            ? this._renderClimateModeField(targetPath, climateModeFieldState)
            : nothing;
    }

    /**
     * A picker of the draft's *other* controllables of the given kinds: the
     * `requires_appliance` provider, and each `ev_chargers` row.
     *
     * Built from ``buildControllableSelectionState`` — the target picker's own
     * helper — so the two read one list and cannot disagree about what exists.
     * Three differences from the target picker, all deliberate:
     *
     * Filtered by ``controllableKinds``, ``applianceKinds`` from the schema
     * document unless the caller narrows it, rather than by this optimizer
     * kind's own ``controllableKinds``. A provider is anything with a schedule
     * action that can read as "running", which is every appliance kind; the
     * kind's ``controllableKinds`` answers a narrower question — what this
     * optimizer may *drive* — and would hide a charger the backend accepts.
     *
     * The optimizer's own targets -- every member of a group, not just the
     * first -- are removed, and a stored value equal to one is surfaced as an
     * explicit entry rather than dropped. An appliance depending on itself
     * plans against a lane that is stripped every run, so validation rejects
     * it — and a picker that rendered blank would show no value to clear while
     * the draft still carried one.
     *
     * ``selectionDisabled`` is not honoured. It means "cannot be a *target*
     * until the live climate modes load", which has no bearing on being a
     * provider, so these options carry the plain label and stay selectable.
     *
     * ``excludeIds`` drops ids taken elsewhere -- another ``ev_chargers`` row --
     * except the picker's own stored value.
     */
    renderControllablePicker(
        path: PathSegment[],
        labelKey: string,
        {
            blankKey,
            controllableKinds = this.schema?.applianceKinds ?? [],
            excludeIds = new Set(),
        }: ControllablePickerOptions,
    ): TemplateResult {
        const stored = stringValue(this.getValue(path));
        const kind = stringValue(this.getValue([...this._basePath, "kind"]));
        const schema = this.schema?.kinds.find((entry) => entry.kind === kind);
        const ownTargetIds = new Set(
            schema
                ? this._targetPaths(schema).map((targetPath) =>
                      stringValue(this.getValue([...targetPath, "controllable_id"])),
                  )
                : [],
        );
        const selectionState = buildControllableSelectionState(
            this.config,
            this.applianceMetadata,
            stored,
            controllableKinds,
        );
        const options = selectionState.options
            .filter(
                (option) =>
                    !ownTargetIds.has(option.id) &&
                    (option.id === stored || !excludeIds.has(option.id)),
            )
            .map((option) => ({
                value: option.id,
                label: this._controllableOptionLabel(option),
            }));
        // Whether the stored id survived the *filtered* list, not the raw one:
        // an id the draft no longer has and an id that is this optimizer's own
        // target are both values the select could otherwise not render, and
        // silently blanking either hides a dependency the config still carries.
        if (stored.length > 0 && !options.some((option) => option.value === stored)) {
            options.unshift({
                value: stored,
                label: this.t(
                    ownTargetIds.has(stored)
                        ? "editor.dynamic.self_dependency"
                        : "editor.dynamic.stale_appliance",
                    { id: stored },
                ),
            });
        }
        return renderOptionalSelect(this, path, labelKey, options, this.t(blankKey));
    }

    // --- YAML mode -----------------------------------------------------------

    private _renderModeToggle(): TemplateResult {
        return renderItemModeToggle(this, this._yaml ? "yaml" : "visual", (mode) => {
            if (mode === "yaml") {
                void this._enterYamlMode();
            } else {
                this._exitYamlMode();
            }
        });
    }

    private _renderYamlEditor(): TemplateResult | null {
        if (!this._yaml) {
            return null;
        }
        return renderItemYamlEditor(this, {
            id: `optimizer-${this.bucket}-${this.index}`,
            value: this._yaml.value,
            error: this._yaml.error,
            onChange: (detail) => this._handleYamlChanged(detail),
        });
    }

    /**
     * `ha-yaml-editor` lives in a chunk a dashboard has not loaded, so the
     * switch waits for it. A failed load leaves the card visual: there is no
     * message surface on a card, and showing an empty YAML pane the reader
     * could not type into would be worse than the button doing nothing.
     */
    private async _enterYamlMode(): Promise<void> {
        if (this._yaml) {
            return;
        }
        try {
            await loadHaYamlEditor();
        } catch {
            return;
        }
        const value = this.getValue(this._basePath);
        if (value === undefined) {
            return;
        }
        this._yaml = { value: value as JsonValue, error: null };
    }

    /** Blocked while the YAML is broken -- leaving would throw the edit away. */
    private _exitYamlMode(): void {
        if (this._yaml?.error) {
            return;
        }
        this._yaml = null;
    }

    private _handleYamlChanged(detail: YamlEditorValueChangedDetail): void {
        const parsed = parseItemYaml(detail);
        if (!parsed.ok) {
            this._yaml = {
                value: this._yaml?.value ?? null,
                error: detail.errorMsg ?? this.t(parsed.errorKey),
            };
            return;
        }
        this._yaml = { value: parsed.value, error: null };
        this._mutate((draft) => setValueAtPath(draft, this._basePath, cloneJson(parsed.value)));
    }

    // --- Mutation ------------------------------------------------------------

    /**
     * Edit a clone and report it.
     *
     * `config` is left exactly as it was handed over, so a mounter that ignores
     * the event -- or rejects the edit -- is not silently already mutated.
     */
    private _mutate(mutator: (draft: JsonObject) => void): void {
        const draft = cloneJson(this.config ?? {});
        mutator(draft);
        this.dispatchEvent(
            new CustomEvent<OptimizerConfigChangedDetail>("optimizer-config-changed", {
                detail: { config: draft },
                bubbles: true,
                composed: true,
            }),
        );
    }

    /** A new group starts from the kind's seed, so it is valid the moment it appears. */
    private _addConditionGroup(schema: OptimizerSchema): void {
        const seed = asJsonArray(schema.newDraft.conditions)?.[0];
        this._mutate((draft) => {
            appendListItem(
                draft,
                [...this._basePath, "conditions"],
                (asJsonObject(seed) ?? {}) as JsonObject,
            );
        });
    }

    /** A new member joins at the bottom: lowest priority until moved. */
    private _addTarget(): void {
        this._mutate((draft) =>
            appendListItem(draft, this._targetListPath, { controllable_id: "" }),
        );
    }

    private _moveTarget(memberIndex: number, targetIndex: number): void {
        this._mutate((draft) =>
            moveListItem(draft, this._targetListPath, memberIndex, targetIndex),
        );
    }

    /** Never the last member: an empty group is unsavable. The button is disabled too. */
    private _removeTarget(memberIndex: number): void {
        if ((asJsonArray(this.getValue(this._targetListPath)) ?? []).length <= 1) {
            return;
        }
        this._mutate((draft) => removeListItem(draft, this._targetListPath, memberIndex));
    }

    private _applyControllableIdChange(
        schema: OptimizerSchema,
        targetPath: PathSegment[],
        rawValue: string,
    ): void {
        const controllableId = rawValue.trim();
        // The controllable and its climate mode are `target` — the optimizer's
        // identity — not params, so they are never overridable by a group.
        this._mutate((draft) => {
            setValueAtPath(draft, [...targetPath, "controllable_id"], controllableId);
            if (targetsVehicle(schema)) {
                // The old charger's car is not the new one's; its only car needs no picking.
                const vehicles = draftVehicles(draft, controllableId);
                setValueAtPath(
                    draft,
                    [...targetPath, "vehicle_id"],
                    vehicles.length === 1 ? vehicles[0].value : "",
                );
            }
            const selectionState = buildControllableSelectionState(
                draft,
                this.applianceMetadata,
                controllableId,
                schema.controllableKinds ?? [],
            );
            const climateModeFieldState = buildClimateModeFieldState(
                selectionState,
                stringValue(getValueAtPath(draft, [...targetPath, "climate_mode"])),
            );
            if (!climateModeFieldState.visible || climateModeFieldState.unavailable) {
                unsetValueAtPath(draft, [...targetPath, "climate_mode"]);
                return;
            }
            setValueAtPath(draft, [...targetPath, "climate_mode"], climateModeFieldState.value);
        });
    }

    // --- Controllable target helpers ----------------------------------------

    /**
     * Falls back to the schema field's default when the document is silent.
     *
     * The three inverter kinds default `controllable_id` to the reserved
     * `inverter` id, and a config written before the field existed simply omits
     * it — the reader fills it in, and the picker has to show the same answer
     * rather than an empty "select…".
     */
    private _selectionState(
        schema: OptimizerSchema,
        targetPath: PathSegment[],
    ): ControllableSelectionState {
        const field = schema.target.find((entry) => entry.key === "controllable_id");
        const stored = stringValue(this.getValue([...targetPath, "controllable_id"]));
        return buildControllableSelectionState(
            this.config,
            this.applianceMetadata,
            stored || stringValue(field?.default),
            schema.controllableKinds ?? [],
        );
    }

    private _renderClimateModeField(
        targetPath: PathSegment[],
        climateModeFieldState: SurplusClimateModeFieldState,
    ): TemplateResult {
        const selectedValue =
            climateModeFieldState.value.length > 0
                ? climateModeFieldState.value
                : "__live_modes_unavailable__";
        const notice = this._climateModeNotice(climateModeFieldState);
        return html`
            <div class="field climate-mode-field">
                <select
                    title=${this.t("editor.fields.climate_mode")}
                    aria-label=${this.t("editor.fields.climate_mode")}
                    ?disabled=${climateModeFieldState.disabled}
                    @change=${(event: Event) =>
                        setRequiredString(
                            this,
                            [...targetPath, "climate_mode"],
                            (event.currentTarget as HTMLSelectElement).value,
                        )}
                >
                    ${climateModeFieldState.options.length > 0
                        ? climateModeFieldState.options.map(
                              (option) => html`
                                  <option
                                      value=${option.value}
                                      ?selected=${option.value === selectedValue}
                                  >
                                      ${this._climateModeLabel(option.value, option.isUnknown)}
                                  </option>
                              `,
                          )
                        : html`
                              <option value="__live_modes_unavailable__" ?selected=${true}>
                                  ${this.t("editor.values.live_modes_unavailable")}
                              </option>
                          `}
                </select>
                ${notice ? html`<div class="helper">${notice}</div>` : nothing}
            </div>
        `;
    }

    /** The one thing only this row can say: it points at an id the draft lost. */
    private _staleTargetNotice(selectionState: ControllableSelectionState): string | null {
        return selectionState.selectedMissingFromDraft && selectionState.selectedId.length > 0
            ? this.t("editor.helpers.optimizer_target_missing_from_draft")
            : null;
    }

    private _climateModeNotice(state: SurplusClimateModeFieldState): string | null {
        if (state.unavailable) {
            return this.t("editor.helpers.appliance_runtime_climate_mode_unavailable");
        }
        if (state.options.some((option) => option.isUnknown)) {
            return this.t("editor.helpers.appliance_runtime_climate_mode_unknown");
        }
        if (state.disabled) {
            return this.t("editor.helpers.appliance_runtime_climate_mode_single");
        }
        return null;
    }

    private _controllableName(option: ControllableTargetOption): string {
        // The inverter has no name of its own; the editor names it.
        return option.kind === "inverter" ? this.t("editor.dynamic.inverter") : option.name;
    }

    /** "Name (id)", or the bare id when the two are the same. */
    private _controllableOptionLabel(option: ControllableTargetOption): string {
        const name = this._controllableName(option);
        return name === option.id
            ? option.id
            : this.t("editor.dynamic.appliance_option", {
                  name,
                  id: option.id,
              });
    }

    private _targetOptionLabel(option: ControllableTargetOption): string {
        const baseLabel = this._controllableOptionLabel(option);
        if (!option.selectionDisabled) {
            return baseLabel;
        }
        return this.t("editor.dynamic.appliance_option_pending_reload", {
            label: baseLabel,
        });
    }

    private _climateModeLabel(mode: string, isUnknown: boolean): string {
        if (isUnknown) {
            return this.t("editor.dynamic.stale_climate_mode", { mode });
        }
        return this.t(`editor.values.${mode}`);
    }
}

defineOnce("helman-optimizer-editor", HelmanOptimizerEditor);

declare global {
    interface HTMLElementTagNameMap {
        "helman-optimizer-editor": HelmanOptimizerEditor;
    }
}
