import type { HomeAssistant } from "../../../types/ha";
import { LitElement, css, html, nothing, type PropertyValues, type TemplateResult } from "lit";
import { property, state } from "lit/decorators.js";
import { live } from "lit/directives/live.js";

import {
    appendListItem,
    asJsonArray,
    asJsonObject,
    canonicalJson,
    cloneJson,
    createEcoGearEntry,
    createGearKey,
    createModeKey,
    createUseModeEntry,
    createVehicleDraft,
    getValueAtPath,
    moveListItem,
    objectEntries,
    removeListItem,
    renameObjectKey,
    setValueAtPath,
    stringItems,
    unsetValueAtPath,
} from "../config/config-document";
import {
    assignGroup,
    assignOffInMode,
    assignPhase,
    canHaveChildren,
    DEVICE_PHASES,
    isDevicePhase,
    deviceChildren,
    deviceKind,
    findDeviceByKey,
    hasSwitch,
    isModeSwitchable,
    isSchedulable,
    iterDevices,
    meterlessChildren,
    ownGroup,
    ownMeter,
    ownOffInModes,
    ownPhase,
    phaseAssignableDevices,
    SWITCH_CONTROL_DOMAINS,
    validationPath,
} from "../config/devices";
import {
    assignDistributionBox,
    draftDistributionBoxes,
    isBreaker,
    ownRoomCircuit,
    ROOM_CIRCUITS,
} from "../config/distribution-boxes";
import {
    entityGroupKey,
    renderEntityGroup,
    type EntityGroupOptions,
    type EntityInspectionResult,
} from "../config/entity-group";
import {
    CHEVRON_PATH,
    renameObjectKeyError,
    renderChoiceField,
    renderHelpDialog,
    renderHelpIcon,
    renderLabelRow,
    renderMoreRow,
    renderMoreSettings,
    renderOptionalSelect,
    renderOptionalTextField,
    renderRequiredNumberField,
    renderRequiredTextField,
    renderSvgIcon,
    renderToggleRow,
    setOptionalString,
    setRequiredString,
    stringValue,
    type FormFieldHost,
    type HelpDialogState,
} from "../config/form-fields";
import { renderDragHandle, renderRemoveButton, renderSortableList } from "../config/sortable-list";
import type {
    JsonObject,
    JsonValue,
    PathSegment,
    ValidationIssue,
    ValidationReport,
    VendorsResponse,
} from "../config/types";
import { resolvedDraft } from "../config/resolved-draft";
import { defineOnce } from "../define-once";
import { draftHouseModes, expandOffModes, houseModeName } from "../house-modes";
import type { HaEntityPickerEntityFilterFunc } from "../../../types/ha";
import { areaIdsByName, areaName } from "../areas";
import { distributionBoxName, inChainOrder } from "../distribution-boxes";
import type { TreeItem } from "../data/tree-item";
import { deviceAnchors, haDeviceEntityFilter, sharedHaDevice } from "./device-scope";

import {
    deviceEnergyFigure,
    deviceEnergyLabel,
    formatDeviceEnergyWatts,
    renderDeviceEnergyValue,
    type DeviceEnergyInput,
    type SharedMember,
} from "./device-energy";
import {
    deviceProfile,
    renderHardwareProfileFields,
    renderProfileEntities,
    renderProvidedField,
    deviceProvision,
    type HardwareProfileHost,
} from "./hardware-profile";
import { renderHouseModeChip } from "./house-mode-chip";
import "../config/entity-group";

/** The kinds the device form edits; anything else is shown read-only. */
export const EDITABLE_DEVICE_KINDS = ["generic", "climate", "ev_charger"] as const;

/**
 * The projection a device gets when it becomes schedulable: the strategy the
 * editor displays by default, and the figure the backend requires with it.
 */
export const SEEDED_PROJECTION = { strategy: "fixed", hourly_energy_kwh: 1 } as const;

const GENERIC_PROJECTION_STRATEGIES = [
    { value: "fixed", labelKey: "editor.values.fixed" },
    { value: "history_average", labelKey: "editor.values.history_average" },
];

const USE_MODE_BEHAVIORS = [
    { value: "fixed_max_power", labelKey: "editor.values.fixed_max_power" },
    { value: "surplus_aware", labelKey: "editor.values.surplus_aware" },
];

const APPLIANCE_ICON_SELECTOR = {
    icon: {},
} as const;

/**
 * A device's folded "More settings" rows, in the order they are listed. The
 * fields every device is set up with are open above them.
 */
type RowKey = "profile" | "parent" | "house_modes" | "groups" | "areas" | "breaker" | "ha_device" | "share" | "use_modes" | "eco_gears";

/**
 * What the editor emits when the reader changes something: the value now at
 * `path`, or `undefined` for a path the edit removed.
 *
 * Mirrors `OptimizerConfigChangedDetail`, narrowed to a path: most edits are
 * one field, and a host applying one field to its *own* latest draft cannot
 * lose an edit that landed after this element last rendered. An edit that
 * reaches past the device -- a new parent, a meterless sibling set's
 * Schedulable -- names the list it rewrote.
 */
export interface DeviceConfigChangedDetail {
    path: PathSegment[];
    value: JsonValue | undefined;
}

/** A number as a depth-table cell, or a dash while it is unknown. */
export function trainingDepthCell(value: unknown): string {
    return typeof value === "number" && Number.isFinite(value) ? String(value) : "—";
}

/**
 * The validation issues that point at this device itself.
 *
 * The backend reports a device's issues under its document path --
 * `devices[1].children[2].controls` -- so a card owns every issue under its
 * own path except those under one of its children, which their own cards
 * show. `devices[1].children` itself (a rule about the children as a set) is
 * the parent's.
 */
export function deviceIssues(
    validation: ValidationReport | null,
    path: PathSegment[],
): ValidationIssue[] {
    if (!validation) return [];
    const own = validationPath(path);
    return [...validation.errors, ...validation.warnings].filter(
        (issue) =>
            (issue.path === own || issue.path.startsWith(`${own}.`)) &&
            !issue.path.startsWith(`${own}.children[`),
    );
}

/**
 * The folded row of a device's card that holds the field an issue points at,
 * or `null` for a field that is always open -- and for an issue under one of
 * its children, which their own cards on the tree show.
 */
function rowOfIssue(devicePath: readonly PathSegment[], issuePath: string): RowKey | null {
    const rest = issuePath.slice(validationPath(devicePath).length).replace(/^\./, "");
    const under = (prefix: string) =>
        rest === prefix || rest.startsWith(`${prefix}.`) || rest.startsWith(`${prefix}[`);
    if (under("profile")) return "profile";
    if (under("parent")) return "parent";
    if (under("off_in_modes")) return "house_modes";
    if (under("groups") || under("phase")) return "groups";
    if (under("extra_areas") || under("rest_area")) return "areas";
    if (under("distribution_box") || under("breaker") || under("room_circuit")) return "breaker";
    if (under("consumption.all_devices_known")) return "share";
    if (under("controls.use_mode.values")) return "use_modes";
    if (under("controls.eco_gear.values")) return "eco_gears";
    return null;
}

/**
 * The issues a report raises on a device, keyed `path code`, and the sections
 * holding the ones `seen` does not: a section that gains an issue opens, and
 * one whose issues are all old stays as the reader left it. `sectionOf`
 * answers `null` for an issue no section holds.
 */
export function newIssueSections<K extends string>(
    validation: ValidationReport | null,
    path: readonly PathSegment[],
    seen: ReadonlySet<string>,
    sectionOf: (issuePath: string) => K | null,
): { flagged: Set<string>; fresh: K[] } {
    const own = validationPath(path);
    const issues = [...(validation?.errors ?? []), ...(validation?.warnings ?? [])].filter(
        (issue) => issue.path === own || issue.path.startsWith(`${own}.`),
    );
    const keyOf = (issue: ValidationIssue) => `${issue.path} ${issue.code}`;
    return {
        flagged: new Set(issues.map(keyOf)),
        fresh: issues
            .filter((issue) => !seen.has(keyOf(issue)))
            .map((issue) => sectionOf(issue.path))
            .filter((section): section is K => section !== null),
    };
}

/** The derived badges a device's overview row shows, by `editor.device_badges.*` key. */
function deviceBadgeKeys(device: JsonObject): string[] {
    const consumption = asJsonObject(device.consumption) ?? {};
    const badges: [boolean, string][] = [
        [!!ownMeter(device), "energy"],
        [stringValue(consumption.power_entity_id) !== "", "power"],
        [hasSwitch(device), "switch"],
        [isSchedulable(device), "schedulable"],
    ];
    return badges.filter(([shown]) => shown).map(([, key]) => key);
}

export function renderDeviceIssues(
    validation: ValidationReport | null,
    issues: ValidationIssue[],
): TemplateResult | typeof nothing {
    if (issues.length === 0) return nothing;
    const errors = validation?.errors ?? [];
    return html`
        <ul class="device-issues">
            ${issues.map(
                (issue) => html`
                    <li class="message ${errors.includes(issue) ? "error" : "info"}">
                        <div class="issue-path">${issue.path}</div>
                        <div>${issue.message}</div>
                    </li>
                `,
            )}
        </ul>
    `;
}

export function renderIssueCountBadge(
    host: FormFieldHost,
    validation: ValidationReport | null,
    issues: ValidationIssue[],
): TemplateResult | typeof nothing {
    if (issues.length === 0) return nothing;
    const hasError = issues.some((issue) => validation?.errors.includes(issue));
    return html`
        <span class="device-badge ${hasError ? "error" : "warning"}" data-badge="issues">
            ${host.t("editor.device_badges.issues", { count: issues.length })}
        </span>
    `;
}

/**
 * What the device's `name` or `icon` resolves to when left unset.
 *
 * Answered by the backend through the entity inspection poll -- the host asks
 * about every device's name and icon path -- so the cleaner regex and the
 * fallback order live in one place, `resolve_device_name`. Empty until the
 * first answer.
 */
export function devicePlaceholder(
    inspections: Readonly<Record<string, EntityInspectionResult>>,
    path: PathSegment[],
    field: "name" | "icon",
): string {
    return stringValue(inspections[entityGroupKey([...path, field])]?.draft?.placeholder);
}

/** The override when there is one, else the backend's resolved name, else the id. */
export function deviceName(
    host: Pick<FormFieldHost, "t">,
    inspections: Readonly<Record<string, EntityInspectionResult>>,
    device: JsonObject,
    path: PathSegment[],
): string {
    return (
        stringValue(device.name) ||
        devicePlaceholder(inspections, path, "name") ||
        stringValue(device.id) ||
        host.t("editor.values.missing_id")
    );
}

/** The inspection targets that resolve one device's name and icon. */
export function deviceIdentityTargets(
    path: PathSegment[],
): { key: string; path: PathSegment[]; always: boolean }[] {
    return (["name", "icon"] as const).map((field) => {
        const fieldPath = [...path, field];
        return { key: entityGroupKey(fieldPath), path: fieldPath, always: true };
    });
}

/** Persist the projection default shown for a newly schedulable device. */
export function seedDeviceProjection(draft: JsonObject, path: PathSegment[]): void {
    const device = asJsonObject(getValueAtPath(draft, path));
    if (!device || !isSchedulable(device) || deviceKind(device) === "ev_charger") return;
    const projectionPath = [...path, "consumption", "projection"];
    // Configured fields stay; only missing ones are seeded. The backend needs
    // `hourly_energy_kwh` for every strategy (a learner's fallback), so a
    // partial projection gains it too.
    for (const [key, value] of Object.entries(SEEDED_PROJECTION)) {
        if (getValueAtPath(draft, [...projectionPath, key]) === undefined) {
            setValueAtPath(draft, [...projectionPath, key], value);
        }
    }
}

/**
 * The device form's own rules. The element renders into its host's tree
 * rather than a shadow root of its own, so a host adopts these next to
 * `configFormStyles`.
 */
export const deviceEditorStyles = css`
    .device-icon {
        flex-shrink: 0;
        --mdc-icon-size: 20px;
        color: var(--secondary-text-color);
    }

    .device-badges {
        display: flex;
        flex-wrap: wrap;
        justify-content: flex-end;
        gap: 6px;
        margin-left: auto;
    }

    .device-badge[data-badge="schedulable"] {
        border-color: var(--primary-color);
        color: var(--primary-color);
    }

    .device-badge.error {
        border-color: var(--error-color);
        color: var(--error-color);
    }

    .device-badge.warning {
        border-color: var(--warning-color, #ef6c00);
        color: var(--warning-color, #ef6c00);
    }

    .mode-chips {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 6px;
    }

    .mode-chip,
    .area-chip {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        min-height: 34px;
        padding: 4px 13px;
        border: 1px solid var(--divider-color);
        border-radius: 999px;
        background: var(--secondary-background-color);
        color: var(--primary-text-color);
        font: inherit;
        font-size: 0.93rem;
        cursor: pointer;
    }

    .area-chip {
        max-width: 100%;
        cursor: default;
        overflow-wrap: anywhere;
    }

    /* Room for the remove button, which ends the chip. */
    .area-chip:has(.chip-remove) {
        padding-right: 6px;
    }

    .mode-chips select.add-area {
        /* As wide as its own label, not as the longest option. */
        field-sizing: content;
        width: auto;
        max-width: 100%;
        min-height: 34px;
        padding: 4px 13px;
        border-style: dashed;
        border-radius: 999px;
        background: transparent;
        font-size: 0.93rem;
        cursor: pointer;
    }

    .mode-chip ha-icon {
        --mdc-icon-size: 16px;
        display: inline-flex;
        color: var(--secondary-text-color);
    }

    .mode-chip[aria-pressed="true"] {
        border-color: var(--mode-color);
        background: color-mix(in srgb, var(--mode-color) 20%, transparent);
    }

    .mode-chip[aria-pressed="true"] ha-icon {
        color: var(--mode-color);
    }

    .mode-chip:disabled {
        color: var(--secondary-text-color);
        cursor: default;
    }

    .mode-chip:disabled:not(.through) {
        opacity: 0.6;
    }

    .mode-chip.through {
        border-color: var(--mode-color);
        border-style: dashed;
        background: none;
        color: var(--primary-text-color);
    }

    .mode-chip.through ha-icon {
        color: var(--mode-color);
    }

    .mode-chip-through,
    .area-chip-from {
        color: var(--secondary-text-color);
    }

    .mode-chip:focus-visible {
        outline: 2px solid var(--primary-color);
        outline-offset: 2px;
    }

    .device-issues {
        list-style: none;
        margin: 0;
        padding: 0;
        display: grid;
        gap: 8px;
    }

    .device-subtitle {
        display: inline-flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 6px;
    }

    /*
     * An open device: two columns that shrink with the card, one on a narrow
     * screen or dialog. A field that needs the whole row spans both.
     */
    .device-form {
        display: grid;
        gap: 16px;
        grid-template-columns: repeat(2, minmax(0, 1fr));
    }

    .device-form > * {
        min-width: 0;
    }

    .device-form > .span-2 {
        grid-column: 1 / -1;
    }

    .device-form > .row-start {
        grid-column-start: 1;
    }

    @media (max-width: 600px) {
        .device-form {
            grid-template-columns: minmax(0, 1fr);
        }
    }

    .device-form .inline-note {
        margin: 0;
    }

    .learned-power {
        display: grid;
        gap: 4px;
        padding: 12px 14px;
        border: 1px solid var(--divider-color);
        border-radius: 12px;
        background: var(--secondary-background-color);
        line-height: 1.4;
    }

    .learned-power-value {
        font-size: 1rem;
    }

    .learned-power-value .device-energy-value {
        font-weight: 600;
    }

    .device-subsection {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        gap: 12px;
    }

    .device-subheading {
        padding-top: 14px;
        border-top: 1px solid var(--divider-color);
        color: var(--secondary-text-color);
        font-size: 0.9rem;
    }

    .add-child .section-footer {
        margin-top: 0;
    }

    /*
     * Child devices hang off their parent on tree lines, below its card. Each
     * item draws the elbow into its own header, and every one but the last the
     * line down to the next.
     */
    .device-node {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        gap: 8px;
    }

    /* A hidden device keeps its place in the sortable list, so the list's
       indices stay the document's; display: grid would win over [hidden]. */
    .device-node[hidden] {
        display: none;
    }

    .device-children {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        gap: 8px;
        margin-left: 22px;
        padding-left: 24px;
    }

    .device-children[inert] {
        opacity: 0.6;
    }

    .device-children > ha-sortable > .list-stack {
        gap: 8px;
    }

    .device-children > ha-sortable > .list-stack > .device-node,
    .device-children > .add-child {
        position: relative;
    }

    .device-children > ha-sortable > .list-stack > .device-node::before,
    .device-children > .add-child::before {
        content: "";
        position: absolute;
        left: -24px;
        top: -8px;
        width: 18px;
        height: 41px;
        border-left: 1px solid var(--divider-color);
        border-bottom: 1px solid var(--divider-color);
        border-bottom-left-radius: 8px;
        pointer-events: none;
    }

    .device-children > ha-sortable > .list-stack > .device-node::after {
        content: "";
        position: absolute;
        left: -24px;
        top: 0;
        bottom: -8px;
        border-left: 1px solid var(--divider-color);
        pointer-events: none;
    }

    .device-children:not(:has(> .add-child)) > ha-sortable > .list-stack > .device-node:last-child::after {
        display: none;
    }
`;

/**
 * One device's card, as an element: the config panel's Devices tab is a tree
 * of these, and the device edit dialog mounts the opened device above its
 * children's.
 *
 * Open, it shows what every device is set up with -- name, icon, kind,
 * meters, Schedulable, the kind's controls and the consumption estimate -- in
 * two columns, and folds what is set once into "More settings" rows that say
 * what they are set to and open in place. Explanations sit behind the ?.
 *
 * The same move `helman-optimizer-editor` made for automations. The form used
 * to be private methods of the config panel, which the card bundle cannot
 * reach; as an element it is one implementation in both places rather than a
 * second, trimmed copy that would drift.
 *
 * ### Why it renders into its host's tree
 *
 * No shadow root: the card is part of the panel's document the way it always
 * was. The panel's entities-only view hides and shows fields with `:has()`
 * rules that have to see into the card, and the entity inspection collector
 * finds groups by walking its host's tree. A shadow root per card would cut both.
 *
 * ### What it leaves to the host
 *
 * Like the optimizer editor, it edits a clone and reports it, and it owns no
 * part of the document outside what it is editing. The summary's drag handle,
 * YAML toggle and remove (`listActions`), the add-child picker
 * (`renderAddChild`) and the YAML editor that replaces the form
 * (`renderYaml`) are the host's, and so are the device's children, which the
 * host draws below the card on tree lines. Both surfaces share their list
 * state; the dialog omits list actions and YAML on the opened device itself.
 */
export class HelmanDeviceEditor extends LitElement implements HardwareProfileHost {
    /** The whole config document. Not mutated -- edits are reported, not applied. */
    @property({ attribute: false }) config: JsonObject | null = null;

    /** The saved config document, whose meter of this device a hardware profile may change. */
    @property({ attribute: false }) savedConfig: JsonObject | null = null;

    /** This device as the backend resolved it from the saved config, if the tree lists it. */
    @property({ attribute: false }) savedNode?: TreeItem;

    /** Where this device sits in the document: `["devices", "consumers", 1, ...]`. */
    @property({ attribute: false }) path: PathSegment[] = [];

    /** The device this one is a child of, or `null` at the top level. */
    @property({ attribute: false }) parent: JsonObject | null = null;

    @property({ attribute: false }) hass?: HomeAssistant;

    @property({ type: Boolean }) narrow = false;

    /** Start with the card open. */
    @property({ type: Boolean }) expanded = false;

    @property({ attribute: false }) localize: (key: string, values?: Record<string, string | number>) => string = (key) => key;

    /**
     * The hardware profiles, and what each draft device's profile owns: the
     * host's `VendorsController` answer, or `null` for none.
     */
    @property({ attribute: false }) vendors: VendorsResponse | null = null;

    /** The last validation report; the card shows the issues under its own path. */
    @property({ attribute: false }) validation: ValidationReport | null = null;

    /** The host's entity readings, keyed by group -- see `EntityInspectionController`. */
    @property({ attribute: false })
    inspections: Readonly<Record<string, EntityInspectionResult>> = {};

    /**
     * What the appliance-energy job learned for this device, or nothing.
     *
     * Only the config panel polls training status, so only it can say; the
     * learned-value line is left out where nobody has asked.
     */
    @property({ attribute: false }) energyEstimate?: DeviceEnergyInput;

    /**
     * What the same job learned from the parent's meter about a child without
     * one of its own: `null` for nothing yet, `undefined` where nobody asked.
     */
    @property({ attribute: false }) sharedMember?: SharedMember | null;

    /** The summary row's list controls: drag, YAML toggle, remove. */
    @property({ attribute: false })
    listActions?: (path: PathSegment[]) => TemplateResult;

    /**
     * The host's "Add child device", at the bottom of the open card of a
     * device that can hold children and has none yet. One with children has
     * it as the last leaf of its tree instead.
     */
    @property({ attribute: false })
    renderAddChild?: (device: JsonObject, path: PathSegment[]) => TemplateResult;

    /** The YAML editor while the host has this device in YAML mode, else `null`. */
    @property({ attribute: false })
    renderYaml?: (path: PathSegment[]) => TemplateResult | null;

    @state() private _help: HelpDialogState | null = null;

    /** A use mode or eco gear rename the document refused. */
    @state() private _renameError = "";

    /**
     * The helman device whose pickers show entities from every HA device.
     *
     * Held as the device's id rather than a flag: the panel's device lists are
     * unkeyed, so after a remove or a reorder this element may be handed a
     * different device, which must not inherit the switch. UI only, never saved.
     */
    @state() private _showAllDevicesFor: string | null = null;

    /**
     * The "More settings" rows the reader has open. All start closed; a row
     * that gains a validation issue is opened, and only the reader closes one.
     */
    @state() private _openRows = new Set<RowKey>();

    /**
     * The issues the last validation report raised on this device, as
     * `path code`, so only a row that gains a new one opens.
     */
    private _flaggedIssues = new Set<string>();

    /**
     * The device the two sets above belong to. The panel's device lists
     * are unkeyed, so a remove or a reorder hands this element another device,
     * which starts with its rows closed like any freshly opened one.
     */
    private _rowsFor: string | null = null;

    protected createRenderRoot(): HTMLElement {
        return this;
    }

    protected willUpdate(changed: PropertyValues<this>): void {
        const id = stringValue(asJsonObject(this.getValue(this.path))?.id);
        if (id !== this._rowsFor) {
            this._rowsFor = id;
            this._openRows = new Set();
            this._flaggedIssues = new Set();
        }
        if (changed.has("validation") || changed.has("config")) {
            const { flagged, fresh } = newIssueSections(
                this.validation,
                this.path,
                this._flaggedIssues,
                (issuePath) => rowOfIssue(this.path, issuePath),
            );
            if (fresh.length) this._openRows = new Set([...this._openRows, ...fresh]);
            this._flaggedIssues = flagged;
        }
    }

    /** Open the card at one of its "More settings" rows, and bring that into view. */
    async openRow(key: RowKey): Promise<void> {
        this.querySelector<HTMLDetailsElement>("details.device-card")!.open = true;
        this._openRows = new Set([...this._openRows, key]);
        await this.updateComplete;
        this.querySelector(`details.more-row[data-row="${key}"]`)?.scrollIntoView({ block: "center" });
    }

    /**
     * One "More settings" row: its title, a line saying what it is set to,
     * and its fields, which open in place. Open while the reader keeps it open.
     */
    private _renderRow(key: RowKey, labelKey: string, summary: string, content: TemplateResult): TemplateResult {
        return renderMoreRow(
            this,
            {
                labelKey,
                summary,
                row: key,
                open: this._openRows.has(key),
                onToggle: (open) => {
                    const next = new Set(this._openRows);
                    if (open) next.add(key);
                    else next.delete(key);
                    this._openRows = next;
                },
            },
            content,
        );
    }

    render(): TemplateResult | typeof nothing {
        const device = asJsonObject(this.getValue(this.path));
        if (!device) return nothing;
        const path = this.path;
        // Structural reads see the meter and values a profile fills in; edits
        // stay on the stored draft.
        const resolved = this._resolvedDevice(path) ?? device;
        const parent = this.parent ? (this._resolvedDevice(path.slice(0, -2)) ?? this.parent) : null;
        const profile = deviceProfile(this.vendors, device, deviceKind(device));
        // Only a stored profile id locks the card; a malformed `profile` stays
        // repairable from the form.
        const profiled = stringValue(asJsonObject(device.profile)?.id) !== "";
        const kind = deviceKind(device);
        const id = stringValue(device.id);
        const schedulable = isSchedulable(device);
        const meterless = parent !== null && !ownMeter(resolved);
        const icon = stringValue(device.icon) || devicePlaceholder(this.inspections, path, "icon");
        const issues = deviceIssues(this.validation, path);
        const yaml = this.renderYaml?.(path) ?? null;
        // The HA device the device's own meters and controls sit under; unless
        // the reader lifted it, its anchor pickers are narrowed to it.
        const anchors = deviceAnchors(resolved);
        const haDevice = sharedHaDevice(this.hass, anchors);
        const showAll = this._showAllDevicesFor === id;
        const scope = haDevice && !showAll ? anchors : null;

        const subtitle = [
            id || this.t("editor.values.missing_id"),
            this.t(`editor.values.kind_${kind}`),
            ...(profile ? [profile.label] : []),
        ].join(" · ");
        const historyAverage = schedulable && kind !== "ev_charger" && this._projectionStrategy() === "history_average";

        return html`
            <details
                class="list-card device-card ${yaml ? "scope-yaml" : ""}"
                data-device-id=${id}
                ?open=${this.expanded}
            >
                <summary>
                    <div class="appliance-summary-row">
                        <div class="appliance-summary-left">
                            ${renderSvgIcon(CHEVRON_PATH, "appliance-chevron")}
                            ${icon ? html`<ha-icon class="device-icon" .icon=${icon}></ha-icon>` : nothing}
                            <div class="card-title">
                                <strong>${deviceName(this, this.inspections, device, path)}</strong>
                                <span class="card-subtitle device-subtitle">
                                    <span>${subtitle}</span>
                                    ${renderHelpIcon(this, "editor.fields.device_id", "editor.help.device_id")}
                                </span>
                            </div>
                        </div>
                        <div class="device-badges">
                            ${this._renderDeviceBadges(resolved)}${renderIssueCountBadge(this, this.validation, issues)}
                        </div>
                        ${this.listActions?.(path) ?? nothing}
                    </div>
                </summary>
                <div class="appliance-body">
                    ${renderDeviceIssues(this.validation, issues)}
                    ${yaml ?? html`
                        ${this._renameError
                            ? html`<div class="message error">${this._renameError}</div>`
                            : nothing}
                        <div class="device-form">
                            ${renderOptionalTextField(
                                this,
                                [...path, "name"],
                                "editor.fields.device_name",
                                undefined,
                                "editor.helpers.device_name",
                                devicePlaceholder(this.inspections, path, "name") || id,
                            )}
                            ${this._renderIconField(
                                [...path, "icon"],
                                "editor.fields.device_icon",
                                "editor.helpers.device_icon",
                                devicePlaceholder(this.inspections, path, "icon"),
                            )}
                            ${this._renderDeviceKindField(profile?.deviceKind ?? kind, profiled)}
                            ${this._renderEntityGroup(
                                [...path, "consumption", "energy_entity_id"],
                                "editor.fields.consumption_energy_entity",
                                {
                                    includeDomains: ["sensor"],
                                    sensorKind: "energy",
                                    entityFilter: this._scopeFilter(scope, [...path, "consumption", "energy_entity_id"]),
                                    helperKey: meterless
                                        ? "editor.helpers.consumption_energy_entity_child"
                                        : "editor.helpers.consumption_energy_entity",
                                    helpKey: "editor.help.consumption_energy_entity",
                                    // Only a child may draw from its parent's meter.
                                    required: parent === null,
                                },
                            )}
                            ${this._renderEntityGroup(
                                [...path, "consumption", "power_entity_id"],
                                "editor.fields.consumption_power_entity",
                                {
                                    includeDomains: ["sensor"],
                                    sensorKind: "power",
                                    entityFilter: this._scopeFilter(scope, [...path, "consumption", "power_entity_id"]),
                                    helperKey: "editor.helpers.consumption_power_entity",
                                },
                            )}
                            ${meterless
                                ? this._renderLearnedPower()
                                : this.energyEstimate && deviceEnergyFigure(this.energyEstimate.record, this.energyEstimate.schedulable) &&
                                    !historyAverage
                                  ? this._renderEnergyEstimateLine()
                                  : nothing}
                            ${this._renderSchedulableField(resolved)}
                            ${this._renderDeviceControls(kind, schedulable || meterless, scope)}
                            ${schedulable && kind !== "ev_charger" ? this._renderProjectionFields(kind) : nothing}
                        </div>
                        ${kind === "ev_charger" ? this._renderVehicles() : nothing}
                        ${renderMoreSettings(this, [
                            this._renderProfileRow(device, kind, id),
                            this._renderParentRow(),
                            this._renderHouseModesRow(resolved),
                            this._renderGroupsRow(device),
                            this._renderAreasRow(device),
                            this._renderBreakerRow(device),
                            haDevice || showAll ? this._renderHaDeviceRow(haDevice, id) : nothing,
                            this._renderShareRow(resolved),
                            kind === "ev_charger" ? this._renderEvChargerRows(resolved) : nothing,
                        ])}
                        ${this.renderAddChild && canHaveChildren(resolved) && deviceChildren(device).length === 0
                            ? html`<div class="add-child">${this.renderAddChild(device, path)}</div>`
                            : nothing}
                    `}
                </div>
            </details>
            ${renderHelpDialog(this, this._help, () => {
                this._help = null;
            })}
        `;
    }

    /** The derived badges of a device's overview row. */
    private _renderDeviceBadges(device: JsonObject): TemplateResult[] {
        return deviceBadgeKeys(device).map(
            (key) => html`
                <span class="device-badge" data-badge=${key}>${this.t(`editor.device_badges.${key}`)}</span>
            `,
        );
    }

    /**
     * The device at `path` in the resolved draft, where a profile's meter and
     * values are filled in -- see `resolvedDraft`.
     */
    private _resolvedDevice(path: PathSegment[]): JsonObject | null {
        const resolved = resolvedDraft(this.config, this.vendors);
        return (resolved && asJsonObject(getValueAtPath(resolved, path))) ?? null;
    }

    private _renderEntityGroup(
        path: PathSegment[],
        labelKey: string,
        options: EntityGroupOptions = {},
    ): TemplateResult {
        const device = asJsonObject(this.getValue(this.path)) ?? {};
        const provision = deviceProvision(this.vendors, device, this.path, path);
        if (provision) return renderProvidedField(this, path, labelKey, provision, nothing, provision.entityId, options.helpKey, options.helperKey);
        return renderEntityGroup(this, this.inspections, path, labelKey, options);
    }

    /**
     * The filter narrowing an anchor picker, or none while unscoped. The HA
     * device comes from the *other* anchors, so a picker's own value never
     * locks it to the device of the entity it is there to replace.
     */
    private _scopeFilter(
        scope: string[] | null,
        path: PathSegment[],
    ): HaEntityPickerEntityFilterFunc | undefined {
        if (!scope) return undefined;
        const own = stringValue(this.getValue(path)).trim();
        const haDevice = sharedHaDevice(this.hass, scope.filter((anchor) => anchor !== own));
        return haDevice ? haDeviceEntityFilter(this.hass, haDevice, own) : undefined;
    }

    /**
     * Which HA device the device's entities belong to, read-only, and the
     * switch that lifts the narrowing. Shown whenever one resolved, and while
     * the switch is on -- an entity picked from another device unresolves it,
     * and the switch must stay reachable to turn narrowing back on.
     */
    private _renderHaDeviceRow(haDevice: string | null, id: string): TemplateResult {
        const entry = haDevice ? this.hass?.devices?.[haDevice] : undefined;
        const name = entry?.name_by_user || entry?.name || haDevice || "";
        const showAll = this._showAllDevicesFor === id;
        const summary = [name, this.t(showAll ? "editor.more_settings.all_devices" : "editor.more_settings.only_its_entities")]
            .filter(Boolean)
            .join(" · ");
        return this._renderRow(
            "ha_device",
            "editor.fields.ha_device",
            summary,
            html`<div class="device-form">
                <div class="field ha-device-field span-2">
                    ${renderLabelRow(this, "editor.fields.ha_device", "editor.helpers.ha_device")}
                    <input class="ha-device-name" .value=${name} readonly />
                </div>
                <div class="field ha-device-show-all span-2">
                    ${renderToggleRow(this, "editor.fields.ha_device_show_all", {
                        checked: showAll,
                        onChange: (checked) => {
                            this._showAllDevicesFor = checked ? id : null;
                        },
                    })}
                </div>
            </div>`,
        );
    }

    private _renderIconField(
        path: PathSegment[],
        labelKey: string,
        helperKey?: string,
        placeholder?: string,
    ): TemplateResult {
        // The label row is Helman's, like its neighbours'. HA's picker still gets
        // `.label`: it is what names the picker's button (HA forwards no
        // aria-label to it), and .picker-box hides it from the eye.
        return html`
            <div class="field">
                ${renderLabelRow(this, labelKey, helperKey)}
                <ha-selector
                    class="picker-box"
                    .hass=${this.hass}
                    .narrow=${this.narrow}
                    .selector=${placeholder ? { icon: { placeholder } } : APPLIANCE_ICON_SELECTOR}
                    .label=${this.t(labelKey)}
                    .required=${false}
                    .value=${stringValue(this.getValue(path))}
                    @value-changed=${(event: Event) => {
                        const nextValue = (event as CustomEvent<{ value?: string }>).detail?.value ?? "";
                        setOptionalString(this, path, nextValue);
                    }}
                ></ha-selector>
            </div>
        `;
    }

    /**
     * The house modes the device is turned off in, a chip each; one it is off in
     * through another mode names that. Only where a mode can switch it, or
     * where a stored list needs clearing.
     */
    private _renderHouseModesRow(device: JsonObject): TemplateResult | typeof nothing {
        const path = this.path;
        const selected = ownOffInModes(device);
        if (path[1] !== "consumers" || (!isModeSwitchable(device) && selected.length === 0)) return nothing;
        const known = draftHouseModes(this.config, this.localize);
        const modes = [
            ...known,
            // A mode that is gone keeps its chip, so it can be taken off.
            ...selected.filter((id) => known.every((mode) => mode.id !== id))
                .map((id) => ({ id, name: id, color: "var(--error-color)" })),
        ];
        const offModes = expandOffModes(selected, known);
        const names = modes.filter((mode) => offModes.has(mode.id)).map((mode) => mode.name);
        return this._renderRow(
            "house_modes",
            "editor.house_modes.title",
            names.length
                ? this.t("editor.house_modes.off_in", { modes: names.join(", ") })
                : this.t("editor.house_modes.off_in_none"),
            html`
                <div class="field">
                    <label>${this.t("editor.house_modes.turn_off_in")}</label>
                    <div class="mode-chips" role="group" aria-label=${this.t("editor.house_modes.turn_off_in")}>
                        ${modes.map((mode) => {
                            const on = selected.includes(mode.id);
                            const through = offModes.get(mode.id);
                            return renderHouseModeChip(this.localize, mode, {
                                on,
                                through: through && houseModeName(known, through, this.localize),
                                onClick: () => this._mutate(path, (draft) => assignOffInMode(draft, path, mode.id, !on)),
                            });
                        })}
                    </div>
                    <div class="toggle-row-description">${this.t(modes.length ? "editor.house_modes.on_elsewhere" : "editor.house_modes.no_modes")}</div>
                </div>
            `,
        );
    }

    /**
     * The device's own house phase, and its own group in each grouping: a
     * badge per assigned value, a phase picker, and one picker per grouping to
     * add, change or remove the group. Only for consumers: a system device is
     * never grouped nor wired to a house phase.
     */
    private _renderGroupsRow(device: JsonObject): TemplateResult | typeof nothing {
        const path = this.path;
        if (path[1] !== "consumers") return nothing;
        const groupings = (asJsonArray(asJsonObject(this.config?.devices)?.groupings) ?? []).flatMap((value) => {
            const grouping = asJsonObject(value);
            return grouping ? [grouping] : [];
        });
        const rows = groupings.map((grouping) => {
            const groupingId = stringValue(grouping.id);
            const groups = (asJsonArray(grouping.groups) ?? []).flatMap((value) => {
                const group = asJsonObject(value);
                return group ? [group] : [];
            });
            const current = ownGroup(device, groupingId) ?? "";
            return { grouping, groupingId, groups, current, group: groups.find((group) => group.id === current) };
        });
        const assigned = rows.filter((row) => row.current);
        const assignable = phaseAssignableDevices(this.config);
        // A stale phase on a device that cannot carry one is not shown: save drops it.
        const phase = assignable.has(device) ? stringValue(device.phase) : "";
        const inherited = assignable.has(device) ? null : this._phaseSource(device, assignable);
        const shownPhase = inherited ? ownPhase(inherited.device) : phase;
        const summary = [
            shownPhase ? this._phaseLabel(shownPhase) : this.t("editor.device_phases.unassigned"),
            assigned.length
                ? assigned.map((row) => stringValue(row.group?.name) || row.current).join(", ")
                : this.t("editor.more_settings.no_groups"),
        ].join(" · ");
        return this._renderRow(
            "groups",
            "editor.sections.groups",
            summary,
            html`<div class="device-form">
                ${assignable.has(device) ? this._renderPhaseField(phase) : this._renderInheritedPhase(inherited)}
                ${rows.map(
                    ({ grouping, groupingId, groups, current, group }) => html`
                        <div class="field">
                            <label>${stringValue(grouping.name) || groupingId}</label>
                            <select
                                class="device-group"
                                data-grouping-id=${groupingId}
                                .value=${live(current)}
                                @change=${(event: Event) => {
                                    const value = (event.currentTarget as HTMLSelectElement).value;
                                    this._mutate(path, (draft) => assignGroup(draft, path, groupingId, value || null));
                                }}
                            >
                                <option value="" ?selected=${current === ""}>
                                    ${this.t("editor.device_groups.none")}
                                </option>
                                ${groups.map((option) => {
                                    const optionId = stringValue(option.id);
                                    return html`
                                        <option value=${optionId} ?selected=${optionId === current}>
                                            ${stringValue(option.name) || optionId}
                                        </option>
                                    `;
                                })}
                                ${current && !group
                                    ? html`<option value=${current} selected>${current}</option>`
                                    : nothing}
                            </select>
                        </div>
                    `,
                )}
            </div>`,
        );
    }

    /**
     * The areas the device serves: those read from Home Assistant, locked, each
     * with the devices under it that serve it, and those the user added. A
     * device others hang under also says where the rest of its reading counts.
     * What is read comes from the saved config, so a child of the draft adds its
     * area after a save. Only for consumers, like the groups.
     */
    private _renderAreasRow(device: JsonObject): TemplateResult | typeof nothing {
        const path = this.path;
        if (path[1] !== "consumers") return nothing;
        const nameOf = (areaId: string) => areaName(this.hass, areaId);
        const derived = this.savedNode?.derivedAreaIds ?? [];
        const extra = stringItems(device.extra_areas);
        const setExtra = (areaIds: string[]) => this.setValue([...path, "extra_areas"], areaIds.length ? areaIds : undefined);
        const listed = [...new Set([...derived, ...extra])];
        const known = areaIdsByName(this.hass);
        const addable = known.filter((areaId) => !extra.includes(areaId));
        /** The devices right under this one that serve the area. */
        const servedBy = (areaId: string) =>
            this.savedNode!.children.filter((child) => child.areaIds.includes(areaId)).map((child) => child.name).join(", ");
        /** What else gives the device an area the user adds: `already` before adding it, `also` after. */
        const besides = (areaId: string, when: "already" | "also") => {
            if (!derived.includes(areaId)) return "";
            const devices = servedBy(areaId);
            return `· ${devices ? this.t(`editor.areas.${when}_from`, { devices }) : this.t(`editor.areas.${when}_own`)}`;
        };
        const chipLabel = (areaId: string, from: string) => html`<span>${nameOf(areaId)}${from
            ? html` <span class="area-chip-from">${from}</span>`
            : nothing}</span>`;
        return this._renderRow(
            "areas",
            "editor.areas.title",
            listed.map(nameOf).join(", ") || this.t("editor.areas.none"),
            html`
                <div class="field">
                    <label>${this.t("editor.areas.derived")}</label>
                    ${derived.length
                        ? html`<div class="mode-chips">
                              ${derived.map((areaId) => {
                                  const devices = servedBy(areaId);
                                  return html`<span class="area-chip" data-area=${areaId}>${chipLabel(areaId, devices && `· ${devices}`)}</span>`;
                              })}
                          </div>`
                        : nothing}
                    <div class="toggle-row-description">${this.t("editor.areas.derived_note")}</div>
                </div>
                <div class="field">
                    <label>${this.t("editor.areas.added")}</label>
                    <div class="mode-chips">
                        ${extra.map((areaId) => html`
                            <span class="area-chip" data-area=${areaId}>
                                ${chipLabel(areaId, besides(areaId, "also"))}
                                <button
                                    type="button"
                                    class="chip-remove"
                                    aria-label=${this.t("editor.areas.remove", { area: nameOf(areaId) })}
                                    @click=${() => setExtra(extra.filter((id) => id !== areaId))}
                                ><ha-icon icon="mdi:close"></ha-icon></button>
                            </span>
                        `)}
                        <select
                            class="add-area"
                            aria-label=${this.t("editor.areas.add")}
                            .value=${live("")}
                            @change=${(event: Event) => setExtra([...extra, (event.currentTarget as HTMLSelectElement).value])}
                        >
                            <option value="">+ ${this.t("editor.areas.add")}</option>
                            ${addable.map((areaId) => html`<option value=${areaId}>${nameOf(areaId)} ${besides(areaId, "already")}</option>`)}
                        </select>
                    </div>
                    <div class="toggle-row-description">${this.t("editor.areas.added_note")}</div>
                </div>
                ${this._renderRestAreaField(device, listed.filter((areaId) => derived.includes(areaId) || known.includes(areaId)))}
            `,
        );
    }

    /**
     * The box the device's breaker sits in, whether its switch is that breaker,
     * and what it powers in its areas. A device under another one shares the
     * box of the top-level device it hangs under, and has none of these.
     */
    private _renderBreakerRow(device: JsonObject): TemplateResult | typeof nothing {
        const path = this.path;
        if (path[1] !== "consumers") return nothing;
        const boxes = draftDistributionBoxes(this.config);
        const topPath = path.slice(0, 3);
        const top = asJsonObject(this.getValue(topPath)) ?? {};
        // The stored id, so that one naming a box that is gone is shown and can be changed.
        const current = stringValue(top.distribution_box);
        const currentBox = boxes.find(({ id }) => id === current);
        const nameOf = (box: (typeof boxes)[number]) => distributionBoxName(box, this.hass, this.localize);
        const boxName = currentBox ? nameOf(currentBox) : current || this.t("editor.distribution_boxes.none");
        if (this.parent) {
            return this._renderRow("breaker", "editor.distribution_boxes.row", boxName, html`
                <div class="field">
                    ${renderLabelRow(this, "editor.distribution_boxes.box", "editor.distribution_boxes.inherited_help")}
                    <input
                        class="distribution-box-inherited"
                        .value=${this.t("editor.distribution_boxes.inherited", {
                            parent: deviceName(this, this.inspections, top, topPath),
                            box: boxName,
                        })}
                        readonly
                    />
                </div>
            `);
        }
        const breaker = isBreaker(device);
        const circuits = ownRoomCircuit(device);
        const summary = [
            boxName,
            ...(breaker ? [this.t("distribution_box.breaker")] : []),
            ...circuits.map((id) => this.t(`distribution_box.${id}`)),
        ].join(" · ");
        return this._renderRow("breaker", "editor.distribution_boxes.row", summary, html`
            <div class="field">
                ${renderLabelRow(this, "editor.distribution_boxes.box", "editor.distribution_boxes.box_help")}
                <select
                    class="device-distribution-box"
                    aria-label=${this.t("editor.distribution_boxes.box")}
                    .value=${live(current)}
                    @change=${(event: Event) => {
                        const value = (event.currentTarget as HTMLSelectElement).value;
                        this._mutate(path, (draft) => assignDistributionBox(draft, path, value || null));
                    }}
                >
                    <option value="" ?selected=${current === ""}>${this.t("editor.distribution_boxes.none")}</option>
                    ${inChainOrder(boxes).map(({ box }) => html`
                        <option value=${box.id} ?selected=${box.id === current}>${nameOf(box)}</option>
                    `)}
                    ${current && !currentBox ? html`<option value=${current} selected>${current}</option>` : nothing}
                </select>
            </div>
            ${renderToggleRow(this, "editor.distribution_boxes.is_breaker", {
                checked: breaker,
                description: this.t("editor.distribution_boxes.is_breaker_note"),
                // Off is stored too, so that it is not suggested again.
                onChange: (checked) => this.setValue([...path, "breaker"], checked),
            })}
            ${breaker
                ? html`
                    <div class="field">
                        <label>${this.t("editor.distribution_boxes.room_circuit")}</label>
                        <div class="toggle-row-description">${this.t("editor.distribution_boxes.room_circuit_note")}</div>
                        <div class="mode-chips" role="group" aria-label=${this.t("editor.distribution_boxes.room_circuit")}>
                            ${ROOM_CIRCUITS.map(({ id, icon }) => {
                                const on = circuits.includes(id);
                                return html`
                                    <button
                                        type="button"
                                        class="mode-chip"
                                        style="--mode-color: var(--primary-color)"
                                        aria-pressed=${on ? "true" : "false"}
                                        @click=${() => {
                                            const next = ROOM_CIRCUITS.map((circuit) => circuit.id)
                                                .filter((circuit) => (circuit === id ? !on : circuits.includes(circuit)));
                                            this.setValue([...path, "room_circuit"], next.length ? next : undefined);
                                        }}
                                    ><ha-icon .icon=${icon}></ha-icon><span>${this.t(`distribution_box.${id}`)}</span></button>
                                `;
                            })}
                        </div>
                    </div>
                `
                : nothing}
        `);
    }

    /**
     * Where what a parent's meter counts beyond its children counts: the rule,
     * or one of the areas it serves. A stored area it no longer serves is not
     * used, and stays picked, marked so, until the user changes it. Without a
     * saved node the derived areas are unknown, so only a deleted area is.
     */
    private _renderRestAreaField(device: JsonObject, served: string[]): TemplateResult | typeof nothing {
        const stored = stringValue(device.rest_area);
        if (!stored && deviceChildren(device).length === 0) return nothing;
        const options = served.map((areaId) => ({ value: areaId, label: areaName(this.hass, areaId) }));
        if (stored && !served.includes(stored)) {
            const name = areaName(this.hass, stored);
            const areas = this.hass?.areas;
            const unused = this.savedNode || (areas && !(stored in areas));
            options.push({ value: stored, label: unused ? this.t("editor.areas.not_used", { area: name }) : name });
        }
        return html`
            <div class="field rest-area">
                ${renderLabelRow(this, "editor.areas.rest", "editor.areas.rest_help")}
                <div class="toggle-row-description">${this.t("editor.areas.rest_note")}</div>
                ${renderOptionalSelect(this, [...this.path, "rest_area"], "editor.areas.rest", options, this.t("editor.areas.rest_automatic"))}
            </div>
        `;
    }

    /**
     * The house phase the device is wired to; empty is unassigned, which the
     * house detail shows as such rather than guessing. A stored value this
     * version does not know stays selected, so the picker never misstates it.
     */
    private _renderPhaseField(phase: string): TemplateResult {
        const path = this.path;
        return html`
            <div class="field">
                ${renderLabelRow(this, "editor.fields.device_phase", "editor.helpers.device_phase")}
                <select
                    class="device-phase"
                    .value=${live(phase)}
                    @change=${(event: Event) => {
                        const value = (event.currentTarget as HTMLSelectElement).value;
                        this._mutate(path, (draft) => assignPhase(draft, path, value || null));
                    }}
                >
                    <option value="" ?selected=${phase === ""}>${this.t("editor.device_phases.unassigned")}</option>
                    ${DEVICE_PHASES.map((option) => html`
                        <option value=${option} ?selected=${option === phase}>${this._phaseLabel(option)}</option>
                    `)}
                    ${phase && !isDevicePhase(phase)
                        ? html`<option value=${phase} selected>${phase}</option>`
                        : nothing}
                </select>
            </div>
        `;
    }

    /**
     * A device whose phase is not its own to choose, under a single-phase or
     * unassigned device: the phase of its nearest phase-assignable ancestor,
     * read-only, and which device that is.
     */
    private _renderInheritedPhase(entry: { device: JsonObject; path: PathSegment[] } | null): TemplateResult | typeof nothing {
        if (!entry) return nothing;
        const phase = ownPhase(entry.device);
        return html`
            <div class="field">
                ${renderLabelRow(this, "editor.fields.device_phase", "editor.helpers.device_phase_inherited")}
                <input
                    class="device-phase-inherited"
                    .value=${this.t("editor.values.device_phase_inherited", {
                        parent: deviceName(this, this.inspections, entry.device, entry.path),
                        phase: phase ? this._phaseLabel(phase) : this.t("editor.device_phases.unassigned"),
                    })}
                    readonly
                />
            </div>
        `;
    }

    /** The nearest phase-assignable ancestor of a device whose phase is not its own to choose. */
    private _phaseSource(
        device: JsonObject,
        assignable: Set<JsonObject>,
    ): { device: JsonObject; path: PathSegment[] } | null {
        const entries = new Map(iterDevices(this.config).map((entry) => [entry.device, entry]));
        let source = entries.get(device)?.parent;
        while (source && !assignable.has(source)) source = entries.get(source)?.parent;
        return (source && entries.get(source)) || null;
    }

    private _phaseLabel(phase: string): string {
        return isDevicePhase(phase) ? this.t(`editor.device_phases.${phase}`) : phase;
    }

    /**
     * The device's kind; a hardware profile fixes it, so under one it is
     * locked. Another kind has other controls, so a change drops them.
     */
    private _renderDeviceKindField(kind: string, locked: boolean): TemplateResult {
        const path = this.path;
        return renderChoiceField(
            this,
            "editor.fields.kind",
            EDITABLE_DEVICE_KINDS.map((option) => ({ value: option, label: this.t(`editor.values.kind_${option}`) })),
            kind,
            (nextKind) =>
                this._mutate(path, (draft) => {
                    unsetValueAtPath(draft, [...path, "controls"]);
                    setValueAtPath(draft, [...path, "kind"], nextKind);
                    seedDeviceProjection(draft, path);
                }),
            { disabled: locked, className: "device-kind span-2" },
        );
    }

    /**
     * Where the device sits: at the top level or under a device.
     *
     * Offers only consumers that can hold children (they own a meter and are not
     * schedulable), never the device itself or anything under it, plus the
     * current parent whatever it is, so the select never misstates it.
     */
    private _renderParentRow(): TemplateResult {
        const path = this.path;
        const key = entityGroupKey(path);
        const parentKey = this.parent ? entityGroupKey(path.slice(0, -2)) : "";
        const candidates = iterDevices(resolvedDraft(this.config, this.vendors)).filter((entry) => {
            // A system device never nests or holds children.
            if (entry.path[1] !== "consumers") return false;
            const candidateKey = entityGroupKey(entry.path);
            if (candidateKey === key || candidateKey.startsWith(`${key}.`)) return false;
            return candidateKey === parentKey || canHaveChildren(entry.device);
        });
        const summary = this.parent
            ? deviceName(this, this.inspections, this.parent, path.slice(0, -2))
            : this.t("editor.values.top_level");
        return this._renderRow("parent", "editor.more_settings.parent", summary, html`<div class="device-form">
            <div class="field span-2">
                ${renderLabelRow(this, "editor.fields.parent", "editor.helpers.parent")}
                <select
                    class="device-parent"
                    @change=${(event: Event) =>
                        this._moveDeviceUnder((event.currentTarget as HTMLSelectElement).value)}
                >
                    <option value="" ?selected=${parentKey === ""}>
                        ${this.t("editor.values.top_level")}
                    </option>
                    ${candidates.map((entry) => {
                        const candidateKey = entityGroupKey(entry.path);
                        return html`
                            <option value=${candidateKey} ?selected=${candidateKey === parentKey}>
                                ${deviceName(this, this.inspections, entry.device, entry.path)}
                            </option>
                        `;
                    })}
                </select>
            </div>
        </div>`);
    }

    /**
     * Move the device, with everything under it, to the end of another
     * parent's children.
     *
     * The one edit that rewrites the consumer tree rather than this device, so
     * it is reported as the whole `devices.consumers` list.
     */
    private _moveDeviceUnder(parentKey: string): void {
        const path = this.path;
        const currentParentKey = path.length > 3 ? entityGroupKey(path.slice(0, -2)) : "";
        if (parentKey === currentParentKey) return;
        const target = parentKey
            ? iterDevices(this.config).find((entry) => entityGroupKey(entry.path) === parentKey)
            : undefined;
        const device = this.getValue(path);
        if ((parentKey && !target) || device === undefined) return;
        this._mutate(["devices", "consumers"], (draft) => {
            // Appended first: appending never shifts an existing index, so `path`
            // still names the device when it is removed.
            appendListItem(
                draft,
                target ? [...target.path, "children"] : ["devices", "consumers"],
                cloneJson(device as JsonValue),
            );
            removeListItem(draft, path.slice(0, -1), path[path.length - 1] as number);
        });
    }

    /**
     * The one flag a device carries: may Helman plan and run it.
     *
     * A device with children cannot be
     * schedulable (a schedulable device is a leaf), so there it is disabled --
     * unless it is on, which only a hand edit can do, and then it may be turned off.
     */
    private _renderSchedulableField(device: JsonObject): TemplateResult {
        const checked = isSchedulable(device);
        const hasChildren = deviceChildren(device).length > 0;
        return html`
            <div class="field schedulable-field span-2">
                ${renderToggleRow(this, "editor.fields.schedulable", {
                    checked,
                    disabled: hasChildren && !checked,
                    description: this.t(
                        hasChildren ? "editor.helpers.schedulable_has_children" : "editor.helpers.schedulable",
                    ),
                    helpKey: "editor.help.schedulable",
                    onChange: (next) => this._setSchedulable(next),
                })}
            </div>
        `;
    }

    /**
     * Whether a parent's meterless children are all that draws from its meter,
     * and so get everything it reads.
     *
     * Only on a parent with meterless children and a power sensor: without the
     * sensor there is no power to share.
     */
    private _renderShareRow(device: JsonObject): TemplateResult | typeof nothing {
        const consumption = asJsonObject(device.consumption) ?? {};
        if (!meterlessChildren(device).length || !stringValue(consumption.power_entity_id).trim()) {
            return nothing;
        }
        const known = consumption.all_devices_known === true;
        return this._renderRow(
            "share",
            "editor.more_settings.share",
            this.t(known ? "editor.more_settings.share_all_known" : "editor.more_settings.share_others"),
            html`<div class="device-form">
                <div class="field all-devices-known-field span-2">
                    ${renderToggleRow(this, "editor.fields.all_devices_known", {
                        checked: known,
                        helpKey: "editor.help.all_devices_known",
                        description: this.t(known ? "editor.helpers.all_devices_known_on" : "editor.helpers.all_devices_known_off"),
                        onChange: (next) =>
                            this.setValue([...this.path, "consumption", "all_devices_known"], next || undefined),
                    })}
                </div>
            </div>`,
        );
    }

    private _setSchedulable(value: boolean): void {
        const path = this.path;
        this._mutate(path, (draft) => {
            if (value) {
                setValueAtPath(draft, [...path, "schedulable"], true);
                // Its schedule decides from now on.
                unsetValueAtPath(draft, [...path, "off_in_modes"]);
                seedDeviceProjection(draft, path);
            } else {
                unsetValueAtPath(draft, [...path, "schedulable"]);
            }
        });
    }

    /**
     * The kind's controls, always editable: a passive device may still have a
     * switch, and a meterless child needs its switch or climate entity as the
     * running signal its share of the parent's meter follows.
     */
    private _renderDeviceControls(kind: string, required: boolean, scope: string[] | null): TemplateResult {
        const path = this.path;
        const controlsPath: PathSegment[] = [...path, "controls"];
        // Only the control the device switches by is narrowed: a mode or gear
        // select may belong to another integration's device.
        const anchor = (key: string): PathSegment[] => [...controlsPath, key, "entity_id"];
        if (kind === "climate") {
            return this._renderEntityGroup(
                anchor("climate"),
                "editor.fields.climate_entity",
                { includeDomains: ["climate"], entityFilter: this._scopeFilter(scope, anchor("climate")), helpKey: "editor.help.appliance_climate_entity", required },
            );
        }
        if (kind === "ev_charger") {
            return html`
                ${this._renderEntityGroup(
                    anchor("charge"),
                    "editor.fields.charge_switch_entity",
                    { includeDomains: ["switch"], entityFilter: this._scopeFilter(scope, anchor("charge")), helpKey: "editor.help.ev_charge_switch_entity", required },
                )}
                ${renderRequiredNumberField(this, [...path, "limits", "max_charging_power_kw"], "editor.fields.max_charging_power_kw", undefined, "any", "editor.help.ev_max_charging_power_kw")}
                ${this._renderEntityGroup(
                    [...controlsPath, "use_mode", "entity_id"],
                    "editor.fields.use_mode_entity",
                    { includeDomains: ["input_select", "select"], helpKey: "editor.help.ev_use_mode_entity", required },
                )}
                ${this._renderEntityGroup(
                    [...controlsPath, "eco_gear", "entity_id"],
                    "editor.fields.eco_gear_entity",
                    { includeDomains: ["input_select", "select"], helpKey: "editor.help.ev_eco_gear_entity", required },
                )}
            `;
        }
        const isCover = !!this.getValue([...controlsPath, "cover"]);
        return html`
            ${renderChoiceField(
                this,
                "editor.fields.control_type",
                [
                    { value: "switch", label: this.t("editor.values.control_type_switch") },
                    { value: "cover", label: this.t("editor.values.control_type_cover") },
                ],
                isCover ? "cover" : "switch",
                (nextType) =>
                    this._mutate(path, (draft) => {
                        const other = nextType === "cover" ? "switch" : "cover";
                        unsetValueAtPath(draft, [...controlsPath, other]);
                        setValueAtPath(draft, [...controlsPath, nextType], {});
                    }),
                { className: "device-control-type" },
            )}
            ${isCover
                ? this._renderEntityGroup(
                    anchor("cover"),
                    "editor.fields.cover_entity",
                    { includeDomains: ["cover"], entityFilter: this._scopeFilter(scope, anchor("cover")), helpKey: "editor.help.appliance_cover_entity", required },
                )
                : this._renderEntityGroup(
                    anchor("switch"),
                    "editor.fields.switch_entity",
                    { includeDomains: [...SWITCH_CONTROL_DOMAINS], entityFilter: this._scopeFilter(scope, anchor("switch")), helpKey: "editor.help.appliance_switch_entity", required },
                )}
        `;
    }

    /**
     * The EV charger's use modes and eco gears, folded. `device` is the
     * resolved one, so a list a hardware profile fills is listed, read-only.
     */
    private _renderEvChargerRows(device: JsonObject): TemplateResult {
        const path = this.path;
        const controls = asJsonObject(device.controls) ?? {};
        const useModes = objectEntries(asJsonObject(controls.use_mode)?.values);
        const ecoGears = objectEntries(asJsonObject(controls.eco_gear)?.values);
        const useModesOwned = deviceProvision(this.vendors, device, path, [...path, "controls", "use_mode", "values"]) !== null;
        const ecoGearsOwned = deviceProvision(this.vendors, device, path, [...path, "controls", "eco_gear", "values"]) !== null;
        const ids = (entries: [string, unknown][]) =>
            entries.map(([key]) => key).join(", ") || this.t("editor.more_settings.none");
        return html`
            ${this._renderRow(
                "use_modes",
                "editor.sections.use_modes",
                ids(useModes),
                html`<div class="list-stack">
                    ${useModes.map(([modeKey, modeConfig]) => this._renderUseMode(modeKey, modeConfig, useModesOwned))}
                </div>
                ${useModesOwned
                    ? nothing
                    : html`<div class="section-footer">
                          <button type="button" class="add-button" @click=${() => this._addUseMode()}>${this.t("editor.actions.add_use_mode")}</button>
                      </div>`}`,
            )}
            ${this._renderRow(
                "eco_gears",
                "editor.sections.eco_gears",
                ids(ecoGears),
                html`<div class="list-stack">
                    ${ecoGears.map(([gearKey, gearConfig]) => this._renderEcoGear(gearKey, gearConfig, ecoGearsOwned))}
                </div>
                ${ecoGearsOwned
                    ? nothing
                    : html`<div class="section-footer">
                          <button type="button" class="add-button" @click=${() => this._addEcoGear()}>${this.t("editor.actions.add_eco_gear")}</button>
                      </div>`}`,
            )}
        `;
    }

    /** An EV charger's vehicles, open: each car is set up on its own. */
    private _renderVehicles(): TemplateResult {
        const path = this.path;
        const vehicles = asJsonArray(this.getValue([...path, "vehicles"])) ?? [];
        return html`
            <div class="device-subsection vehicles">
                <div class="device-subheading">${this.t("editor.sections.vehicles")}</div>
                ${renderSortableList({
                    items: vehicles,
                    containerClass: "list-stack",
                    renderItem: (vehicle, vehicleIndex) => this._renderVehicle(vehicle, vehicleIndex),
                    onMove: (oldIndex, newIndex) =>
                        this._mutate(path, (draft) =>
                            moveListItem(draft, [...path, "vehicles"], oldIndex, newIndex),
                        ),
                })}
                <div class="section-footer">
                    <button type="button" class="add-button" @click=${() => this._addVehicle()}>${this.t("editor.actions.add_vehicle")}</button>
                </div>
            </div>
        `;
    }

    /**
     * A device's hardware profile, folded: what it is and what it binds to,
     * or Custom. Shared with the inverter, which shows the same fields.
     */
    private _renderProfileRow(device: JsonObject, kind: string, id: string): TemplateResult {
        const path = this.path;
        const stored = asJsonObject(device.profile);
        const profile = deviceProfile(this.vendors, device, kind);
        const boundId = stringValue(stored?.device_id) || stringValue(stored?.entry_id);
        const bound =
            profile?.candidates?.find((candidate) => candidate.deviceId === boundId)?.name ??
            profile?.entries?.find((entry) => entry.entryId === boundId)?.title ??
            boundId;
        const summary = profile
            ? [profile.label, bound].filter(Boolean).join(" · ")
            : device.profile !== undefined
              ? stringValue(stored?.id) || canonicalJson(device.profile)
              : this.t("editor.values.profile_custom");
        return this._renderRow(
            "profile",
            "editor.fields.hardware_profile",
            summary,
            html`<div class="device-form">
                    ${renderHardwareProfileFields(
                        this,
                        this.vendors,
                        path,
                        kind,
                        ownMeter(findDeviceByKey(this.savedConfig, id, "id")?.device ?? {}),
                    )}
                </div>
                ${renderProfileEntities(this, this.vendors, path, kind)}`,
        );
    }

    /**
     * A schedulable device's consumption estimate. Its energy is carved from
     * the house baseline when `schedulable` is set.
     */
    private _renderProjectionFields(kind: string): TemplateResult {
        const projectionPath: PathSegment[] = [...this.path, "consumption", "projection"];
        const strategy = this._projectionStrategy();
        return html`
            ${renderChoiceField(
                this,
                "editor.fields.projection_strategy",
                GENERIC_PROJECTION_STRATEGIES.map((option) => ({ value: option.value, label: this.t(option.labelKey) })),
                strategy,
                (next) => this._setProjectionStrategy(next),
                {
                    helpKey: "editor.help.appliance_projection_strategy",
                    extraKey:
                        kind === "climate"
                            ? "editor.notes.climate_appliance_projection"
                            : "editor.notes.generic_appliance_projection",
                    className: "projection-strategy row-start",
                },
            )}
            ${renderRequiredNumberField(
                this,
                [...projectionPath, "hourly_energy_kwh"],
                strategy === "history_average"
                    ? "editor.fields.fallback_hourly_energy_kwh"
                    : "editor.fields.hourly_energy_kwh",
                undefined,
                "any",
                "editor.help.appliance_hourly_energy_kwh",
            )}
            ${strategy === "history_average"
                ? renderRequiredNumberField(
                      this,
                      [...projectionPath, "lookback_days"],
                      "editor.fields.history_lookback_days",
                      undefined,
                      "1",
                      "editor.help.appliance_history_lookback_days",
                  )
                : nothing}
            ${strategy === "history_average" ? this._renderEnergyEstimateLine() : nothing}
        `;
    }

    private _setProjectionStrategy(strategy: string): void {
        if (!["fixed", "history_average"].includes(strategy)) {
            return;
        }
        const path = this.path;
        this._mutate(path, (draft) => {
            const basePath: PathSegment[] = [...path, "consumption", "projection"];
            setValueAtPath(draft, [...basePath, "strategy"], strategy);
            if (strategy !== "history_average") {
                return;
            }

            // Only the window is seeded. The meter lives on the consumption block
            // now, where it may already have been picked for the baseline split
            // alone — writing it from here would either clobber that or invent an
            // empty one.
            const existingLookbackDays = getValueAtPath(draft, [...basePath, "lookback_days"]);
            if (typeof existingLookbackDays !== "number" || !Number.isFinite(existingLookbackDays)) {
                setValueAtPath(draft, [...basePath, "lookback_days"], 30);
            }
        });
    }

    /** The draft's projection strategy, `fixed` when it names none. */
    private _projectionStrategy(): string {
        return stringValue(this.getValue([...this.path, "consumption", "projection", "strategy"])) || "fixed";
    }

    /**
     * The learned figure, read-only: with the consumption estimate for a
     * `history_average` device, under the meters for any other device with
     * a record and a meter of its own.
     *
     * Rendered by the same helper, from the same resolver, as the Training
     * tab's appliance table, so the two agree.
     */
    private _renderEnergyEstimateLine(): TemplateResult | typeof nothing {
        const estimate = this.energyEstimate;
        if (!estimate) return nothing;
        const text = (key: string) => this.t(`device_energy.${key}`);
        return html`<p class="inline-note appliance-energy-estimate span-2">
            ${deviceEnergyLabel(text, estimate)}: ${renderDeviceEnergyValue(text, estimate)}
        </p>`;
    }

    /** What a child without a meter learned to draw, or that it is not known, and why. */
    private _renderLearnedPower(): TemplateResult | typeof nothing {
        const member = this.sharedMember;
        if (member === undefined) return nothing;
        const text = (key: string, values?: Record<string, string | number>) => this.t(`learned_power.${key}`, values);
        const watts = member?.kw != null ? member.kw * 1000 : null;
        const power = watts === null
            ? text("unknown")
            : member!.dimmable && member!.source === "steps"
              ? text("full_brightness", { power: formatDeviceEnergyWatts(watts) })
              : formatDeviceEnergyWatts(watts);
        return html`<div class="inline-note learned-power span-2">
            <div class="learned-power-value">
                ${text("label")}: <span class="device-energy-value ${watts === null ? "unknown" : "learned"}">${power}</span>
            </div>
            <div>${this._learnedPowerReason(member, watts, text)}</div>
        </div>`;
    }

    private _learnedPowerReason(
        member: SharedMember | null,
        watts: number | null,
        text: (key: string, values?: Record<string, string | number>) => string,
    ): string {
        if (!member || watts === null) {
            return member?.changes
                ? text(member.changes === 1 ? "unclear_one" : "unclear", { count: member.changes })
                : text("unseen");
        }
        if (member.source === "energy") return text("from_energy");
        const names = member.together_with.map((id) => {
            const other = findDeviceByKey(this.config, id, "id");
            return other ? deviceName(this, this.inspections, other.device, other.path) : id;
        });
        return [
            names.length
                ? text("together", {
                      devices: names.join(", "),
                      power: formatDeviceEnergyWatts(watts * (names.length + 1)),
                  })
                : text("from_changes", { count: member.changes }),
            ...(member.dimmable ? [text("follows_brightness")] : []),
        ].join(" ");
    }

    /** One use mode; a profile's is shown read-only, without its remove. */
    private _renderUseMode(modeKey: string, modeConfig: unknown, owned: boolean): TemplateResult {
        const modeObject = asJsonObject(modeConfig) ?? {};
        const valuesPath: PathSegment[] = [...this.path, "controls", "use_mode", "values"];
        return html`
            <div class="nested-card">
                <div class="card-header">
                    <div class="card-title">
                        <strong>${modeKey}</strong>
                        <span class="card-subtitle">${this.t("editor.card.use_mode_mapping")}</span>
                    </div>
                    ${owned
                        ? nothing
                        : html`<div class="inline-actions">
                              <button
                                  type="button"
                                  class="danger"
                                  @click=${() => this.setValue([...valuesPath, modeKey], undefined)}
                              >
                                  ${this.t("editor.actions.remove")}
                              </button>
                          </div>`}
                </div>
                <div class="device-form">
                    <div class="field">
                        <label>${this.t("editor.fields.mode_id")}</label>
                        <input
                            .value=${modeKey}
                            ?readonly=${owned}
                            @change=${(event: Event) =>
                                this._renameKey(
                                    valuesPath,
                                    modeKey,
                                    (event.currentTarget as HTMLInputElement).value,
                                )}
                        />
                    </div>
                    <div class="field">
                        <label>${this.t("editor.fields.behavior")}</label>
                        <select
                            ?disabled=${owned}
                            @change=${(event: Event) =>
                                setRequiredString(
                                    this,
                                    [...valuesPath, modeKey, "behavior"],
                                    (event.currentTarget as HTMLSelectElement).value,
                                )}
                        >
                            ${USE_MODE_BEHAVIORS.map(
                                (option) => html`
                                    <option
                                        value=${option.value}
                                        ?selected=${option.value ===
                                        (stringValue(modeObject.behavior) || "fixed_max_power")}
                                    >${this.t(option.labelKey)}</option>
                                `,
                            )}
                        </select>
                    </div>
                </div>
            </div>
        `;
    }

    /** One eco gear; a profile's is shown read-only, without its remove. */
    private _renderEcoGear(gearKey: string, gearConfig: unknown, owned: boolean): TemplateResult {
        const gearObject = asJsonObject(gearConfig) ?? {};
        const valuesPath: PathSegment[] = [...this.path, "controls", "eco_gear", "values"];
        return html`
            <div class="nested-card">
                <div class="card-header">
                    <div class="card-title">
                        <strong>${gearKey}</strong>
                        <span class="card-subtitle">${this.t("editor.card.eco_gear_mapping")}</span>
                    </div>
                    ${owned
                        ? nothing
                        : html`<div class="inline-actions">
                              <button
                                  type="button"
                                  class="danger"
                                  @click=${() => this.setValue([...valuesPath, gearKey], undefined)}
                              >
                                  ${this.t("editor.actions.remove")}
                              </button>
                          </div>`}
                </div>
                <div class="device-form">
                    <div class="field">
                        <label>${this.t("editor.fields.gear_id")}</label>
                        <input
                            .value=${gearKey}
                            ?readonly=${owned}
                            @change=${(event: Event) =>
                                this._renameKey(
                                    valuesPath,
                                    gearKey,
                                    (event.currentTarget as HTMLInputElement).value,
                                )}
                        />
                    </div>
                    ${owned
                        ? html`<div class="field">
                              <label>${this.t("editor.fields.min_power_kw")}</label>
                              <input .value=${stringValue(gearObject.min_power_kw)} readonly />
                          </div>`
                        : renderRequiredNumberField(
                              this,
                              [...valuesPath, gearKey, "min_power_kw"],
                              "editor.fields.min_power_kw",
                              gearObject.min_power_kw,
                          )}
                </div>
            </div>
        `;
    }

    private _renderVehicle(vehicle: unknown, index: number): TemplateResult {
        const vehicleObject = asJsonObject(vehicle) ?? {};
        const listPath: PathSegment[] = [...this.path, "vehicles"];
        const basePath: PathSegment[] = [...listPath, index];
        return html`
            <div class="nested-card">
                <div class="card-header">
                    <div class="appliance-summary-left">
                        ${renderDragHandle(this)}
                        <div class="card-title">
                            <strong>${stringValue(vehicleObject.name) || this.t("editor.dynamic.vehicle", { index: index + 1 })}</strong>
                            <span class="card-subtitle">${stringValue(vehicleObject.id) || this.t("editor.values.missing_id")}</span>
                        </div>
                    </div>
                    <div class="list-actions">
                        ${renderRemoveButton(this, {
                            onRemove: () =>
                                this._mutate(this.path, (draft) => removeListItem(draft, listPath, index)),
                        })}
                    </div>
                </div>
                <div class="device-form">
                    ${renderRequiredTextField(this, [...basePath, "id"], "editor.fields.vehicle_id", undefined, "editor.help.vehicle_id")}
                    ${renderRequiredTextField(this, [...basePath, "name"], "editor.fields.vehicle_name")}
                    ${this._renderEntityGroup(
                        [...basePath, "telemetry", "soc_entity_id"],
                        "editor.fields.soc_entity",
                        {
                            includeDomains: ["sensor"],
                            sensorKind: "soc",
                            helpKey: "editor.help.vehicle_soc_entity",
                            required: true,
                        },
                    )}
                    ${this._renderEntityGroup(
                        [...basePath, "telemetry", "charge_limit_entity_id"],
                        "editor.fields.charge_limit_entity",
                        {
                            includeDomains: ["number"],
                            helpKey: "editor.help.vehicle_charge_limit_entity",
                        },
                    )}
                    ${renderRequiredNumberField(
                        this,
                        [...basePath, "limits", "battery_capacity_kwh"],
                        "editor.fields.battery_capacity_kwh",
                        undefined,
                        "any",
                        "editor.help.vehicle_battery_capacity_kwh",
                    )}
                    ${renderRequiredNumberField(
                        this,
                        [...basePath, "limits", "max_charging_power_kw"],
                        "editor.fields.max_charging_power_kw",
                        undefined,
                        "any",
                        "editor.help.vehicle_max_charging_power_kw",
                    )}
                </div>
            </div>
        `;
    }

    private _addVehicle(): void {
        const vehiclePath: PathSegment[] = [...this.path, "vehicles"];
        const existingIds = (asJsonArray(this.getValue(vehiclePath)) ?? [])
            .map((vehicle) => stringValue(asJsonObject(vehicle)?.id))
            .filter((value) => value.length > 0);
        this._mutate(this.path, (draft) => {
            appendListItem(
                draft,
                vehiclePath,
                createVehicleDraft(
                    existingIds,
                    this.t("editor.dynamic.vehicle", { index: existingIds.length + 1 }),
                ),
            );
        });
    }

    private _addUseMode(): void {
        const path: PathSegment[] = [...this.path, "controls", "use_mode", "values"];
        const modeKey = createModeKey(objectEntries(this.getValue(path)).map(([key]) => key));
        this.setValue([...path, modeKey], createUseModeEntry());
    }

    private _addEcoGear(): void {
        const path: PathSegment[] = [...this.path, "controls", "eco_gear", "values"];
        const gearKey = createGearKey(objectEntries(this.getValue(path)).map(([key]) => key));
        this.setValue([...path, gearKey], createEcoGearEntry());
    }

    /** Rename a use mode or eco gear, keeping its place; a refusal is shown on the card. */
    private _renameKey(path: PathSegment[], currentKey: string, nextKeyRaw: string): void {
        const nextKey = nextKeyRaw.trim();
        if (!nextKey || nextKey === currentKey || !this.config) {
            return;
        }
        const draft = cloneJson(this.config);
        const result = renameObjectKey(draft, path, currentKey, nextKey);
        if (!result.ok) {
            this._renameError = renameObjectKeyError(this, result);
            return;
        }
        this._emit(path, getValueAtPath(draft, path) as JsonValue | undefined);
    }

    /**
     * Apply `mutator` to a clone of the document and report what is now at
     * `scope` -- the device itself, or the list an edit reaching past it rewrote.
     */
    /** A mutator returning `false` changed nothing, so no edit is reported. */
    private _mutate(scope: PathSegment[], mutator: (draft: JsonObject) => void | boolean): void {
        const draft = cloneJson(this.config ?? {});
        if (mutator(draft) === false) return;
        this._emit(scope, getValueAtPath(draft, scope) as JsonValue | undefined);
    }

    /**
     * Report an edit to whoever mounted the card. Any edit clears a refused
     * rename's message, as the panel's shared message used to be cleared.
     *
     * Not bubbling: a child card sits inside its parent's, and the parent's
     * host listener must not hear the child's edit a second time.
     */
    private _emit(path: PathSegment[], value: JsonValue | undefined): void {
        this._renameError = "";
        this.dispatchEvent(
            new CustomEvent<DeviceConfigChangedDetail>("device-config-changed", {
                detail: { path, value: value === undefined ? undefined : cloneJson(value) },
            }),
        );
    }

    // --- HardwareProfileHost -------------------------------------------------

    t(key: string, values?: Record<string, string | number>): string {
        return this.localize(key, values);
    }

    /**
     * A hardware profile edit. A consumer's profile owns only paths on the
     * device itself, so the device is what is reported.
     */
    mutateDraft(mutator: (draft: JsonObject) => void): void {
        this._mutate(this.path, mutator);
    }

    getValue(path: PathSegment[]): unknown {
        return this.config ? getValueAtPath(this.config, path) : undefined;
    }

    setValue(path: PathSegment[], value: JsonValue | undefined): void {
        this._emit(path, value);
    }

    openHelp(labelKey: string, contentKeys: readonly string[]): void {
        this._help = { labelKey, contentKeys };
    }
}

defineOnce("helman-device-editor", HelmanDeviceEditor);

declare global {
    interface HTMLElementTagNameMap {
        "helman-device-editor": HelmanDeviceEditor;
    }
}
