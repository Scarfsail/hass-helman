import { LitElement, css, html, nothing } from "lit";
import type { TemplateResult } from "lit";
import { property } from "lit/decorators.js";

import { fieldStyles } from "./form-styles";
import {
    renderHelpIcon,
    setOptionalString,
    setRequiredString,
    stringValue,
    type FormFieldHost,
} from "./form-fields";
import {
    getLocalizeFunction,
} from "../../localize/localize";
import type { PathSegment } from "./types";
import { SENSOR_KIND_FILTERS, type SensorKind } from "./sensor-kind";
import type { HaEntityPickerEntityFilterFunc } from "../../../types/ha";

/**
 * One entity, its settings, and what it currently reads -- as one control.
 *
 * ## The one rule this element exists to keep
 *
 * **It knows nothing about what an entity means.** It is handed a list of
 * facts, each naming a translation token, its placeholders and a severity, and
 * it localizes the token, picks a fact class from the severity, and renders
 * the list in the order it arrived. There is no branch here on a polarity, a
 * sign, a unit or an entity domain, and there must never be one: the moment a
 * reading is derived in TypeScript there are two implementations of it to keep
 * in step, which is exactly what `custom_components/helman/entity_inspection/`
 * exists to prevent. A new evaluation kind on the backend must cost this file
 * nothing but new strings in the translation files.
 *
 * A token with no string in any locale renders *nothing* rather than the raw
 * key. The backend and the editor bundle are versioned independently -- a
 * backend that learns to say something new must not spray key names across an
 * editor that has not caught up.
 *
 * ## What a revert restores
 *
 * Exactly the paths the backend says the reading depended on, which arrive as
 * `dependsOn` on the inspection itself. The call site decides what *renders*
 * inside a group, but it is in no position to say what the reading was made
 * of: the house forecast group holds a training window in its slot because it
 * is the same entity's setting, and nothing about the fact depends on it.
 * Reverting it along with the rest would be a silent edit -- a value that
 * could never have made the revert control appear, reset by pressing it.
 *
 * ## What it does not own
 *
 * It does not fetch. One collector in `helman-config-editor.ts` batches every
 * mounted group's path into a single `helman/inspect_entities` call, and
 * pushes the answer down through `inspection`; twenty groups fetching their
 * own status would be twenty round trips per tick. The group announces itself
 * on connect so that collector can poll it without waiting out a whole tick,
 * and asks for a revert by event rather than reaching into the document
 * itself -- the editor is what holds both the draft and the saved document.
 */

/** One localizable statement about a picked entity, as the backend sends it. */
export interface EntityFact {
    id: string;
    token: string;
    params?: Record<string, string | number>;
    severity?: string;
}

/** What one config path currently amounts to. */
export interface EntityInspection {
    entityId: string | null;
    status: string;
    facts: EntityFact[];
    /**
     * The config paths this reading was made of, as the backend read them.
     *
     * Not a list of everything in the group: a setting that rides in the slot
     * without shaping the reading is absent, and a revert therefore leaves it
     * alone. Only the evaluator knows the difference, which is why the list
     * comes from there rather than from the call site.
     */
    dependsOn?: PathSegment[][];
    /**
     * What an unset field resolves to, for a path that is a device's `name` or
     * `icon` rather than an entity: the editor shows it as the placeholder.
     */
    placeholder?: string;
}

/** One row of the `helman/inspect_entities` answer. */
export interface EntityInspectionResult {
    key: string;
    draft: EntityInspection | null;
    saved: EntityInspection | null;
}

/**
 * A mounted group announcing itself, so the collector can poll it promptly.
 *
 * There is deliberately **no matching disconnect event**. `disconnectedCallback`
 * runs after the browser has already detached the element (or the ancestor
 * subtree holding it), and an event dispatched on a detached node propagates
 * only within that detached subtree -- it would never reach the panel, and a
 * collector that trusted it would poll for groups that are gone forever. The
 * collector enumerates the groups actually in its own shadow root instead, so
 * "mounted" is read from the DOM rather than from a bookkeeping set that can
 * silently fall out of step.
 */
export const ENTITY_GROUP_CONNECTED = "helman-entity-group-connected";
/** A group asking the editor to restore its owned paths from the saved doc. */
export const ENTITY_GROUP_REVERT = "helman-entity-group-revert";

export interface EntityGroupRegistrationDetail {
    key: string;
    path: PathSegment[];
}

export interface EntityGroupRevertDetail {
    paths: PathSegment[][];
}

/**
 * The id a group is known by in one poll, derived from its own path.
 *
 * A path is already unique within a document, so nothing has to be invented or
 * kept in a counter that a re-render would disturb.
 */
export function entityGroupKey(path: readonly PathSegment[]): string {
    return path.join(".");
}

/** Severity to fact class. The only mapping this element performs. */
const FACT_CLASSES: Record<string, string> = {
    neutral: "fact-neutral",
    info: "fact-info",
    ok: "fact-success",
    warn: "fact-warning",
};

/** Sensor-kind filters ANDed with a caller's filter, per caller filter then kind. */
const composedFilters = new WeakMap<
    HaEntityPickerEntityFilterFunc,
    Partial<Record<SensorKind, HaEntityPickerEntityFilterFunc>>
>();

/**
 * The picker's filter: the sensor kind's, the caller's, or both ANDed.
 *
 * Cached so a picker sees the same function while neither input changes --
 * it rebuilds its list whenever the identity does.
 */
function pickerFilter(
    kind: SensorKind | undefined,
    filter: HaEntityPickerEntityFilterFunc | undefined,
): HaEntityPickerEntityFilterFunc | undefined {
    if (!kind || !filter) return kind ? SENSOR_KIND_FILTERS[kind] : filter;
    let byKind = composedFilters.get(filter);
    if (!byKind) {
        byKind = {};
        composedFilters.set(filter, byKind);
    }
    const kindFilter = SENSOR_KIND_FILTERS[kind];
    return (byKind[kind] ??= (stateObj) => kindFilter(stateObj) && filter(stateObj));
}

export class HelmanEntityGroup extends LitElement {
    @property({ attribute: false }) hass: any;
    /** The editor, for translation, reads and writes. */
    @property({ attribute: false }) fieldHost?: FormFieldHost;
    /** Where the entity id lives in the config document. */
    @property({ attribute: false }) path: PathSegment[] = [];
    @property({ attribute: false }) labelKey = "";
    @property({ attribute: false }) helpKey?: string;
    @property({ attribute: false }) helperKey?: string;
    /** No label row: a list names its rows once, above them; the picker keeps the label as its aria-label. */
    @property({ type: Boolean }) hideLabel = false;
    @property({ attribute: false }) includeDomains?: string[];
    /** Narrows a sensor picker to the sensors its field means. */
    @property({ attribute: false }) sensorKind?: SensorKind;
    /** Narrows the picker further, ANDed with the sensor kind's filter. */
    @property({ attribute: false }) entityFilter?: HaEntityPickerEntityFilterFunc;
    /** A blank is written through rather than removing the key. */
    @property({ type: Boolean }) required = false;
    /** Pushed down by the editor's collector; null until the first poll lands. */
    @property({ attribute: false }) inspection: EntityInspectionResult | null = null;

    static styles = [
        fieldStyles,
        css`
            :host {
                display: block;
                min-width: 0;
            }

            /* A group's own settings (a sign convention, a history window)
               are slotted fields of their own, below the status line. */
            ::slotted(*) {
                margin-top: 6px;
            }

            /*
             * One muted line of facts under the box, wrapping on a narrow
             * screen so the revert at its end stays reachable.
             */
            .status {
                display: flex;
                flex-wrap: wrap;
                align-items: center;
                gap: 2px 14px;
                color: var(--secondary-text-color);
                font-size: 0.82rem;
                line-height: 1.4;
            }

            .saved-reading {
                display: contents;
            }

            .fact {
                display: inline-flex;
                align-items: center;
                gap: 6px;
            }

            /*
             * Severity is a dot beside the fact, never the colour of its text.
             *
             * A severity hue as text colour is a mid-tone that measured 2.2:1
             * for a warning on a light theme and 2.8:1 for info on a dark one,
             * under the 4.5:1 text this size needs; no hue fixes both themes,
             * because their grounds move in opposite directions. The text stays
             * in the theme's own text colour and the hue goes into the dot. A
             * neutral fact has none. The hues are HA's state variables, with
             * HA's own defaults as fallbacks.
             */
            .fact::before {
                content: "";
                flex-shrink: 0;
                width: 7px;
                height: 7px;
                border-radius: 50%;
                background: var(--fact-dot-color);
            }

            .fact-neutral::before {
                display: none;
            }

            .fact-info {
                --fact-dot-color: var(--info-color, #039be5);
            }

            .fact-success {
                --fact-dot-color: var(--success-color, #43a047);
            }

            .fact-warning {
                --fact-dot-color: var(--warning-color, #ffa600);
            }

            /*
             * The facts that do something -- the value, which opens the
             * entity, and the revert -- are real buttons, drawn as the text
             * they sit among, underlined to say they can be pressed.
             */
            button.fact,
            .revert {
                padding: 0;
                border: none;
                background: none;
                color: inherit;
                font: inherit;
                text-align: inherit;
                cursor: pointer;
                text-decoration: underline dotted;
                text-underline-offset: 3px;
            }

            button.fact:hover,
            .revert:hover {
                color: var(--primary-text-color);
            }

            button.fact:focus-visible,
            .revert:focus-visible {
                outline: 2px solid var(--primary-color);
                outline-offset: 2px;
                border-radius: 2px;
            }

            .revert {
                text-decoration: underline;
            }
        `,
    ];

    connectedCallback(): void {
        super.connectedCallback();
        this._announce(ENTITY_GROUP_CONNECTED);
    }

    /** The key the editor's collector knows this group by. */
    get key(): string {
        return entityGroupKey(this.path);
    }

    render(): TemplateResult {
        const label = this._t(this.labelKey);
        // The help text first, then the short note that used to sit under the
        // picker: the ? holds both, so nothing explains itself under the box.
        return html`
            <div class="field">
                ${this.hideLabel
                    ? nothing
                    : html`<div class="field-label-row">
                          <label>${label}</label>
                          ${this.fieldHost
                              ? renderHelpIcon(this.fieldHost, this.labelKey, this.helpKey, this.helperKey)
                              : nothing}
                      </div>`}
                <ha-entity-picker
                    class="picker-box"
                    aria-label=${label}
                    .hass=${this.hass}
                    .value=${stringValue(this.fieldHost?.getValue(this.path))}
                    .includeDomains=${this.includeDomains}
                    .entityFilter=${pickerFilter(this.sensorKind, this.entityFilter)}
                    @value-changed=${this._handleEntityChanged}
                ></ha-entity-picker>
                ${this._renderStatus()}
                <slot></slot>
            </div>
        `;
    }

    private _handleEntityChanged = (event: Event): void => {
        const host = this.fieldHost;
        if (!host) return;
        const nextValue = (event as CustomEvent<{ value?: string }>).detail?.value ?? "";
        if (this.required) {
            setRequiredString(host, this.path, nextValue);
        } else {
            setOptionalString(host, this.path, nextValue);
        }
    };

    /**
     * The status line: the draft's facts, then -- when the backend judged that
     * the stored document reads differently -- the saved reading and a revert.
     *
     * `saved` is non-null only on the backend's say. The editor never compares
     * the two documents itself: only the evaluator knows which keys its answer
     * depends on.
     */
    private _renderStatus(): TemplateResult | typeof nothing {
        const draft = this._renderFacts(this.inspection?.draft ?? null);
        const saved = this.inspection?.saved ?? null;
        if (draft.length === 0 && !saved) {
            return nothing;
        }
        return html`
            <div class="status">
                ${draft}
                ${saved
                    ? html`<span class="saved-reading">
                          <span class="saved-label">${this._t("editor.entity_group.saved_reading")}</span>
                          ${this._renderFacts(saved)}
                          <button
                              type="button"
                              class="revert"
                              aria-label=${this._t("editor.entity_group.revert_aria")}
                              @click=${this._handleRevert}
                          >${this._t("editor.entity_group.revert")}</button>
                      </span>`
                    : nothing}
            </div>
        `;
    }

    private _handleRevert = (): void => {
        this.dispatchEvent(
            new CustomEvent<EntityGroupRevertDetail>(ENTITY_GROUP_REVERT, {
                // The backend's own list of what it read. The fallback covers a
                // response that carries none -- an older backend, or a path
                // with no evaluator -- where the entity itself is all this
                // element can honestly claim to own.
                detail: { paths: this._revertPaths() },
                bubbles: true,
                composed: true,
            }),
        );
    };

    /** The paths a revert writes: what the reading was actually made of. */
    private _revertPaths(): PathSegment[][] {
        const reported =
            this.inspection?.draft?.dependsOn ?? this.inspection?.saved?.dependsOn;
        return reported?.length ? reported.map((path) => [...path]) : [this.path];
    }

    /**
     * The facts of one reading, all of them about the same entity.
     *
     * The entity id comes from the *inspection* rather than from a fact,
     * which is what lets a draft row and a saved row open different entities:
     * changing the picker is exactly the edit that makes the two differ, and
     * the saved row is then the only place the old entity is still named.
     */
    private _renderFacts(inspection: EntityInspection | null): TemplateResult[] {
        const entityId = stringValue(inspection?.entityId ?? "");
        return (inspection?.facts ?? [])
            .map((fact) => this._renderFact(fact, entityId))
            .filter((rendered): rendered is TemplateResult => rendered !== null);
    }

    /**
     * A fact, and -- when it is the entity's value -- a way into the entity.
     *
     * Only the value fact opens the dialog. The reading facts beside it
     * ("Charging", "206 d historie", the polarity note) are statements about
     * the entity, not the entity, and making them all controls put four tab
     * stops on one row that all did the same thing.
     *
     * Gating on the fact's `id` is not this element interpreting a fact: the
     * backend assigns that identity itself -- `value_fact()` and `text_fact()`
     * both emit `value`, readings are `reading`, history is `history` and
     * problems are `state` -- so this reads a label rather than inferring one.
     * Nothing here decides what a fact *means*; it only asks which one the
     * backend called the value.
     *
     * An inspection with no entity id -- an unset picker, a path no evaluator
     * claims -- renders a plain span even for its value. A dialog opened on
     * nothing is worse than no dialog, and a control that does nothing when
     * pressed is worse still.
     */
    private _renderFact(fact: EntityFact, entityId: string): TemplateResult | null {
        const text = this._factText(fact);
        if (text === null) {
            return null;
        }
        const factClass = FACT_CLASSES[fact.severity ?? "neutral"] ?? FACT_CLASSES.neutral;
        if (!entityId || fact.id !== "value") {
            // The history fact is the one other fact with something to add
            // beyond its own text: `available` (issue #186) is the deeper of
            // raw states and statistics, and a reader staring at an amber
            // fact deserves to see which table is the shallow one without
            // opening the training-depth table. Every other non-value fact
            // stays a plain, title-less span.
            const title = fact.id === "history" ? this._historyTitle(fact) : null;
            return title
                ? html`<span class="fact ${factClass}" title=${title}>${text}</span>`
                : html`<span class="fact ${factClass}">${text}</span>`;
        }
        return html`
            <button
                type="button"
                class="fact ${factClass}"
                aria-label=${this._moreInfoLabel(entityId)}
                title=${entityId}
                @click=${() => this._showMoreInfo(entityId)}
            >${text}</button>
        `;
    }

    /**
     * Ask Home Assistant for its more-info dialog.
     *
     * `hass-more-info` is HA's own protocol and its dialog manager listens for
     * it on the root `home-assistant` element, which is several shadow roots
     * above this one -- hence `composed`, without which the event stops at the
     * group's own boundary and nothing happens at all.
     */
    private _showMoreInfo(entityId: string): void {
        this.dispatchEvent(
            new CustomEvent("hass-more-info", {
                detail: { entityId },
                bubbles: true,
                composed: true,
            }),
        );
    }

    /** "Show details of sensor.x", with the id substituted if the string asks. */
    private _moreInfoLabel(entityId: string): string {
        const template = this._t("editor.entity_group.more_info_aria");
        return template.includes("{entity}")
            ? template.split("{entity}").join(entityId)
            : `${template} ${entityId}`;
    }

    /**
     * A fact as one localized string, or `null` when no locale knows the token.
     *
     * Rendering the raw key would leak backend vocabulary into the UI the first
     * time the two halves ship out of step, so an unknown token is simply not
     * drawn -- its siblings still are.
     */
    private _factText(fact: EntityFact): string | null {
        return this._localizeWithParams("editor.entity_status." + fact.token, fact.params ?? {});
    }

    /**
     * One localized string with `{name}` placeholders filled from `params`, or
     * `null` when no locale knows the key.
     *
     * Shared by the two callers that render backend-supplied params -- a
     * fact's own text and the history fact's title -- so the "unknown token
     * draws nothing" rule is stated once rather than drifting between them.
     */
    private _localizeWithParams(
        key: string,
        params: Record<string, unknown>,
    ): string | null {
        const localize = getLocalizeFunction(this.hass ?? undefined);
        if (!localize.has(key)) return null;
        const values = Object.fromEntries(Object.entries(params).map(([name, value]) => [name, String(value)]));
        return localize(key, values).trim() || null;
    }

    /**
     * "8 d raw states, 195 d statistics" -- the split behind the history
     * fact's effective-depth number, or `null` when the params it needs are
     * missing (an older backend, an unrelated fact this method was never
     * meant to be asked about).
     */
    private _historyTitle(fact: EntityFact): string | null {
        const params = fact.params ?? {};
        if (!("raw_states" in params) || !("statistics" in params)) {
            return null;
        }
        return this._localizeWithParams("editor.facts.history_depth_split", params);
    }

    private _t(key: string, values?: Record<string, string | number>): string {
        return this.fieldHost ? this.fieldHost.t(key) : getLocalizeFunction(this.hass ?? undefined)(key);
    }

    private _announce(type: string): void {
        this.dispatchEvent(
            new CustomEvent<EntityGroupRegistrationDetail>(type, {
                detail: { key: this.key, path: this.path },
                bubbles: true,
                composed: true,
            }),
        );
    }
}

declare global {
    interface HTMLElementTagNameMap {
        "helman-entity-group": HelmanEntityGroup;
    }
}

if (!customElements.get("helman-entity-group")) {
    customElements.define("helman-entity-group", HelmanEntityGroup);
}

/** What a call site says about one picker; everything else comes from the host. */
export interface EntityGroupOptions {
    includeDomains?: string[];
    sensorKind?: SensorKind;
    entityFilter?: HaEntityPickerEntityFilterFunc;
    helperKey?: string;
    helpKey?: string;
    hideLabel?: boolean;
    required?: boolean;
}

/**
 * One `helman-entity-group`, wired to the host that edits its path.
 *
 * The one way a config surface mounts a group, so the panel and the device
 * editor cannot drift in what they hand it. `inspections` is the host's
 * collector's last answer -- see `entity-inspection-controller.ts`.
 */
export function renderEntityGroup(
    host: FormFieldHost & { hass?: unknown },
    inspections: Readonly<Record<string, EntityInspectionResult>>,
    path: PathSegment[],
    labelKey: string,
    options: EntityGroupOptions = {},
    slotted: TemplateResult | typeof nothing = nothing,
): TemplateResult {
    return html`
        <helman-entity-group
            .hass=${host.hass}
            .fieldHost=${host}
            .path=${path}
            .labelKey=${labelKey}
            .helpKey=${options.helpKey}
            .helperKey=${options.helperKey}
            .includeDomains=${options.includeDomains}
            .sensorKind=${options.sensorKind}
            .entityFilter=${options.entityFilter}
            ?required=${options.required ?? false}
            ?hideLabel=${options.hideLabel ?? false}
            .inspection=${inspections[entityGroupKey(path)] ?? null}
        >${slotted}</helman-entity-group>
    `;
}
