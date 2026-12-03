import { LitElement, css, html, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { live } from "lit/directives/live.js";
import type { HomeAssistant } from "../../types/ha";
import type { ScheduleControllableActionDTO } from "../helman-api";
import { fillTemplate, getLocalizeFunction, type LocalizeFunction } from "../localize/localize";
import { DialogHistoryController } from "../shared/dialog-history-controller";
import { showToast } from "../shared/fire-event";
import { asJsonObject, getValueAtPath, setValueAtPath } from "../shared/config/config-document";
import { booleanValue, stringValue } from "../shared/config/form-fields";
import "../shared/mode-strip";
import { modeStripWindow, type ModeSegment } from "../shared/mode-strip";
import { getLaneAutomationCoverage } from "../shared/optimizer/automation-coverage";
import { findOptimizerLocations } from "../shared/optimizer/optimizer-locations";
import type { HelmanOptimizerEditDialog } from "../shared/optimizer/helman-optimizer-edit-dialog";
import { getScheduleActionTone, type ScheduleActionTone } from "../shared/schedule/action-tones";
import { getScheduleApplianceActionPresentation } from "../shared/schedule/model/schedule-appliance-action-presentation";
import {
    describeScheduleAppliance,
    asScheduleAppliance,
    type ScheduleControllable,
} from "../shared/schedule/model/schedule-appliance-metadata";
import { formatScheduleTime } from "../shared/schedule/model/schedule-time";
import { openScheduleEditorOnLane } from "../shared/schedule/dialogs/scheduling-day-editor-host";
import { buildEntityScheduleLanePatches } from "../shared/schedule/model/entity-day-schedule-model";
import { getSharedScheduleOwner } from "../shared/schedule/schedule-owner";
import { INVERTER_CONTROLLABLE_ID, isScheduleApplianceActionEnabled, isScheduleInverterAction } from "../shared/schedule/schedule-types";
import { schedulingSharedStyles } from "../shared/schedule/styles/scheduling-shared-styles";
import { AdminConfigController } from "./admin-config-controller";
import { currentManualRun, LaneOwnershipController } from "./lane-ownership";
import { effectiveLaneAction, inverterModeLabel, laneActionLabel, laneNowAndNext, laneRuns, optimizerName, scheduleReason, upcomingLaneChanges, type LaneChange } from "./node-detail-schedule";
import { NO_LANE_HISTORY, type LaneHistory } from "./node-detail-types";
import { nodeDetailQuestionStyles, nodeDetailSharedStyles } from "./node-detail-shared-styles";
import "../shared/optimizer/helman-optimizer-edit-dialog";
import "./help-tip";

/** One optimizer driving the lane, as its config reads. */
interface OptimizerRow {
    kind: string;
    enabled: boolean;
}

type NestedDialog = { kind: "optimizer"; optimizerId: string };

/**
 * The Schedule section of a lane: the plan from today to noon tomorrow as a
 * strip, the changes coming today and tomorrow and the automations that
 * drive it. Your runs are tagged: a future one can be removed, the one in
 * progress handed back to the plan with Return to plan, and "+ Schedule…"
 * opens the card's day editor on this lane alone to add one.
 *
 * The plan, the coverage and the roster are the shared ones, followed while
 * the section is in the page. What happened before now is the host's:
 * `history`, from the detail that reads it. With execution off it says the
 * plan makes no hardware change.
 *
 * The automation rows are an admin's: only then is the config read, and each
 * switch reads the current document again before it saves its one flag with
 * the revision it read.
 */
@customElement("helman-node-control")
export class HelmanNodeControl extends LitElement {
    static styles = [nodeDetailSharedStyles, nodeDetailQuestionStyles, schedulingSharedStyles, css`
        .changes .row {
            font-size: 14px;
        }
        .changes .when {
            font-weight: 600;
            font-variant-numeric: tabular-nums;
        }
        .changes .what {
            display: inline-block;
        }
        .changes .what::first-letter {
            text-transform: uppercase;
        }
        .changes .why {
            color: var(--secondary-text-color);
            text-align: end;
        }
        .changes .row {
            align-items: center;
            min-height: 32px;
        }
        .changes .authorship-badge {
            padding: 1px 6px;
            letter-spacing: normal;
            text-transform: none;
        }
        .changes .remove {
            flex: none;
            width: 36px;
            height: 36px;
            border: 0;
            border-radius: 50%;
            background: none;
            color: var(--secondary-text-color);
            font: inherit;
            font-size: 18px;
            cursor: pointer;
        }
        .changes .remove:hover:not(:disabled) {
            background: var(--secondary-background-color);
            color: var(--primary-text-color);
        }
        .changes .remove:disabled {
            cursor: default;
            opacity: 0.5;
        }
        .changes .outline-button {
            flex: none;
            align-self: center;
        }
        .add {
            border-color: transparent;
            background: var(--primary-color);
            color: var(--text-primary-color, #fff);
            font-weight: var(--ha-font-weight-medium, 500);
        }
        .add:hover:not(:disabled) {
            background: color-mix(in srgb, var(--primary-color) 85%, var(--primary-text-color));
        }
        .optimizer {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
        }
        .optimizer .link-button {
            min-width: 0;
            min-height: 36px;
            padding: 4px 0;
            border: none;
            background: none;
            font-size: 14px;
            text-align: left;
            overflow-wrap: anywhere;
        }
    `];

    @property({ attribute: false }) public hass!: HomeAssistant;
    @property({ attribute: false }) public localize!: LocalizeFunction;
    /** The lane controlled, by its controllable id. */
    @property({ attribute: false }) public controllableId!: string;
    /** The battery's section: the inverter's lane, titled and explained as such. */
    @property({ attribute: false }) public battery = false;
    /** Headed by the lane's name, for a node with several lanes. */
    @property({ attribute: false }) public titled = false;
    /** What the lane did today before now, from the detail that reads it. */
    @property({ attribute: false }) public history: LaneHistory = NO_LANE_HISTORY;

    @state() private _dialog: NestedDialog | null = null;
    /** Why removing a run or returning to the plan failed, until the next try. */
    @state() private _error: string | null = null;

    /** The plan, the coverage and the roster, followed while the section is in the page. */
    private readonly _lanes = new LaneOwnershipController(this, () => this.hass);
    private readonly _config = new AdminConfigController(this, () => this.hass);
    /** Back goes through the nested dialog's own close, so a draft or a write in flight keeps it open. */
    private readonly _history = new DialogHistoryController(this, "__helmanNodeControlDialogId", {
        onBack: () => {
            const dialog = this.renderRoot.querySelector<HelmanOptimizerEditDialog>("helman-optimizer-edit-dialog");
            if (dialog === null) return false;
            // Once the entry is back, so a close that goes ahead consumes it.
            queueMicrotask(() => dialog.requestClose());
            return true;
        },
        close: () => { this._dialog = null; },
    });

    /** The lane's roster entry, found once per render; `undefined` until read, `null` when the roster has none. */
    private _controllable: ScheduleControllable | null | undefined = undefined;

    willUpdate(changedProperties: Map<string, unknown>): void {
        super.willUpdate(changedProperties);
        const roster = this._lanes.roster;
        this._controllable = roster === null ? undefined : roster.find((entry) => entry.id === this.controllableId) ?? null;
    }

    /** One optimizer as the configuration read holds it; `undefined` until read or when it has none. */
    private _optimizerRow(optimizerId: string): OptimizerRow | undefined {
        const config = this._config.config;
        const location = config ? findOptimizerLocations(config, [optimizerId])[0] : undefined;
        const entry = location ? asJsonObject(getValueAtPath(config!, ["automation", location.bucket, location.index])) : undefined;
        return entry ? { kind: stringValue(entry.kind), enabled: booleanValue(entry.enabled, true) } : undefined;
    }

    private _optimizerIds(): readonly string[] {
        return getLaneAutomationCoverage(this._lanes.coverage, this.controllableId).optimizerIds;
    }

    // ── Rendering ───────────────────────────────────────────────────────────

    render() {
        const lanes = this._lanes;
        const schedule = lanes.snapshot.schedule;
        return html`
            <div class="content" data-control=${this.controllableId}>
                ${this.titled ? html`<div class="section-title" data-lane-name>${this._controllable?.name ?? this.controllableId}</div>` : nothing}
                ${schedule ? this._renderPlan() : nothing}
                ${this._controllable === null ? html`<p class="note" data-not-on-roster>${this._t("not_on_roster")}</p>` : nothing}
                ${lanes.rosterFailed ? html`<p class="note" data-roster-failed>${this._t("status.unavailable")}</p>` : nothing}
                ${this._controllable?.supportsAuthoring === false ? html`<p class="note" data-unsupported>${this._t("unsupported_authoring")}</p>` : nothing}
                ${schedule && !schedule.executionEnabled
                    ? html`<p class="note" data-execution-off>${this._t("execution_off_note")}</p>`
                    : nothing}
                ${this._error ? html`<p class="error" role="alert" data-error>${this._error}</p>` : nothing}
                ${schedule ? html`<button type="button" class="outline-button add" data-add
                    ?disabled=${!this._controllable?.supportsAuthoring || lanes.snapshot.writing}
                    @click=${() => openScheduleEditorOnLane(this, this.controllableId)}>${this._t("add")}</button>` : nothing}
                ${this._config.isAdmin ? this._renderAutomations() : nothing}
            </div>
            ${this._renderDialog()}
        `;
    }

    /**
     * The strip, today to noon tomorrow: what happened, then the plan from
     * now; and the changes coming today and tomorrow. On the inverter's own
     * detail the two are rows of their own.
     */
    private _renderPlan() {
        const schedule = this._lanes.snapshot.schedule!;
        const now = Date.now();
        const zone = this._lanes.timeZone;
        const locale = this._lanes.locale;
        const { start, end } = modeStripWindow(now, zone);
        const inverter = this.controllableId === INVERTER_CONTROLLABLE_ID;
        const title = inverter ? this._s(this.battery ? "strip_battery" : "strip_inverter") : this._s("strip");
        const changes = upcomingLaneChanges(laneRuns(schedule, this.controllableId, now, { byAuthor: true }), now, zone);
        const doing = laneNowAndNext(schedule, this.controllableId, now, zone).now;
        const manual = currentManualRun(this._lanes.normalized.slots, this.controllableId);
        const writing = this._lanes.snapshot.writing;
        const you = html`<span class="authorship-badge user" data-you>${this.localize("node_detail.shared.you")}</span>`;
        return html`
            <div class="section-title" data-strip-title>${title}${this.battery
                ? html`<helman-help-tip .explanation=${this._s("battery_help")}></helman-help-tip>` : nothing}</div>
            <helman-mode-strip
                .start=${start}
                .end=${end}
                .now=${now}
                .history=${this.history.segments}
                .segments=${this._planSegments(laneRuns(schedule, this.controllableId, now), inverter)}
                .rows=${inverter && !this.battery ? { happened: this._s("happened"), planned: this._s("planned") } : null}
                .nowLabel=${this.localize("node_detail.shared.now")}
                .timeZone=${zone}
                .locale=${locale}
            ></helman-mode-strip>
            ${this.history.note ? html`
                <p class="note" data-history-note>${this.history.note}${this.history.retry ? html`
                    <button type="button" class="link-button" data-history-retry @click=${this.history.retry.load}>${this.history.retry.label}</button>` : nothing}</p>
            ` : nothing}
            <div class="rows changes" data-changes>
                ${manual === null ? nothing : html`
                    <div class="row" data-manual-now>
                        <span><span class="when">${fillTemplate(this.localize("node_detail.shared.until"), { time: formatScheduleTime(manual.endMs, locale, zone) })}</span>
                            <span class="what">${laneActionLabel(doing?.action ?? { kind: "empty" }, this.localize, this._applianceKind())}</span> ${you}</span>
                        <button type="button" class="outline-button" data-return ?disabled=${writing} @click=${() => this._release(null)}>${this._t("return_to_plan")}</button>
                    </div>
                `}
                ${changes.length === 0 && manual === null ? html`<p class="note" data-no-changes>${this._s("no_changes")}</p>` : changes.map((change) => {
                    const yours = change.action.setBy === "user" && !change.candidate;
                    const when = formatScheduleTime(change.startMs, locale, zone);
                    const remove = fillTemplate(this._t("remove"), { time: when });
                    return html`
                        <div class="row" data-change-row data-candidate=${change.candidate ? "true" : "false"}>
                            <span><span class="when">${when}${change.candidate && change.endMs !== null
                                ? `–${formatScheduleTime(change.endMs, locale, zone)}` : ""}</span>
                                <span class="what">${laneActionLabel(change.action, this.localize, this._applianceKind())}</span> ${yours ? you : nothing}</span>
                            ${yours ? html`<button type="button" class="remove" data-remove ?disabled=${writing} aria-label=${remove} title=${remove}
                                @click=${() => this._release({ startMs: change.startMs, endMs: change.endMs ?? Infinity })}>×</button>`
                                : html`<span class="why">${this._why(change)}</span>`}
                        </div>
                    `;
                })}
            </div>
        `;
    }

    /** The lane's appliance kind; `null` for the inverter. */
    private _applianceKind(): string | null {
        return this.controllableId === INVERTER_CONTROLLABLE_ID ? null : this._controllable?.kind ?? null;
    }

    /**
     * Who set a change: you, the optimizer, or Helman's schedule; that it is a
     * candidate; or the default, for the lane at rest.
     */
    private _why(change: LaneChange): string {
        if (change.candidate) return this._s("candidate");
        if (change.action.setBy !== "user" && change.atRest) return this._s("default");
        return scheduleReason(change.action, this.localize);
    }

    /**
     * The plan's runs from now as the strip draws them: each effective action
     * in its tone, a candidate dashed with the action it would take. An
     * appliance at rest is a gap; the inverter at rest is its normal mode.
     */
    private _planSegments(runs: ReturnType<typeof laneRuns>, inverter: boolean): ModeSegment[] {
        const segments: ModeSegment[] = [];
        for (const run of runs) {
            const candidate = run.action.conditionMet === false;
            const action = candidate ? run.action : effectiveLaneAction(run.action, inverter);
            if (!inverter && (isScheduleInverterAction(action) || isScheduleApplianceActionEnabled(action) !== true)) continue;
            // The inverter's modes by their short names, as the observed modes are.
            const label = isScheduleInverterAction(action) ? inverterModeLabel(this.localize, action.kind) : laneActionLabel(action, this.localize);
            segments.push({
                start: run.startMs,
                end: run.endMs ?? Infinity,
                tone: candidate ? "neutral" : this._tone(action),
                label: candidate ? `${label} · ${this._s("candidate")}` : label,
                candidate,
            });
        }
        return segments;
    }

    /** The scheduler's tone for an action on this lane. */
    private _tone(action: ScheduleControllableActionDTO): ScheduleActionTone {
        if (isScheduleInverterAction(action)) return getScheduleActionTone(action.kind);
        const appliance = this._controllable ? asScheduleAppliance(this._controllable) : null;
        return appliance
            ? getScheduleApplianceActionPresentation({ appliance: describeScheduleAppliance(appliance), action, localize: this.localize }).tone
            : "neutral";
    }

    /** The lane's automations, each named by its kind, with its switch and its editor. */
    private _renderAutomations() {
        const coverage = this._lanes.coverage;
        const configError = this._config.error;
        if (coverage === null && configError === null) return nothing;
        const ids = this._optimizerIds();
        const editor = getLocalizeFunction(this.hass);
        return html`
            <div class="rows" data-automations>
                <div class="section-title">${this._t("automations")}</div>
                ${configError !== null
                    ? html`<p class="error" role="alert" data-config-error>${this._t("config_failed")} ${configError}</p>`
                    : nothing}
                ${coverage === null ? nothing : ids.length === 0 ? html`<p class="note">${this._t("no_automations")}</p>` : ids.map((id) => {
                    const row = this._optimizerRow(id);
                    const name = (row?.kind ? optimizerName(row.kind, editor) : null) ?? id;
                    return html`
                        <div class="optimizer" data-optimizer=${id}>
                            <button type="button" class="link-button" data-edit @click=${() => this._openDialog({ kind: "optimizer", optimizerId: id })}>
                                ${name}
                            </button>
                            <ha-switch
                                .checked=${live(row?.enabled ?? false)}
                                .disabled=${row === undefined || this._config.saving !== null}
                                aria-label=${fillTemplate(this._t("automation_toggle"), { name })}
                                @change=${(event: Event) => this._setOptimizerEnabled(id, (event.currentTarget as HTMLInputElement).checked)}
                            ></ha-switch>
                        </div>
                    `;
                })}
            </div>
        `;
    }

    private _renderDialog() {
        const dialog = this._dialog;
        if (dialog === null) return nothing;
        return html`
            <helman-optimizer-edit-dialog
                .hass=${this.hass}
                .localize=${this.localize}
                .open=${true}
                .optimizerIds=${[dialog.optimizerId]}
                @closed=${this._onDialogClosed}
            ></helman-optimizer-edit-dialog>
        `;
    }

    // ── Actions ─────────────────────────────────────────────────────────────

    /** A nested dialog owns one history entry, so Back closes only it. */
    private _openDialog(dialog: NestedDialog): void {
        this._dialog = dialog;
        this._history.push();
    }

    private _onDialogClosed = (): void => {
        this._history.closed();
        this._dialog = null;
    };

    /**
     * Hand your run back to the plan: the run in progress from the slot in
     * progress on (null), or a future one, the slots in the range this lane
     * has your action in. Those slots lose this lane's action and whatever the
     * automation decides fills them. The slots are read at the press, so a
     * slot that elapsed meanwhile is left alone.
     */
    private async _release(range: { startMs: number; endMs: number } | null): Promise<void> {
        const owner = getSharedScheduleOwner(this.hass);
        const nowMs = Date.now();
        const slots = owner.getNormalized(this._lanes.timeZone, this._lanes.locale).slots;
        const released = range === null ? currentManualRun(slots, this.controllableId)?.slots ?? []
            : slots.filter((slot) => slot.startMs >= range.startMs && slot.startMs < range.endMs && slot.assignments[this.controllableId]?.setBy === "user");
        if (released.length === 0) return;
        this._error = null;
        const patches = buildEntityScheduleLanePatches({
            slots,
            lanes: [{ target: this.controllableId, draft: Object.fromEntries(released.map((slot) => [slot.id, null])) }],
            nowMs,
        });
        const error = await owner.applySchedulePatches(patches);
        if (error) {
            this._error = `${this._t(range === null ? "return_failed" : "remove_failed")} ${error.message}`;
            return;
        }
        showToast(this, this._t(range === null ? "returned" : "removed"));
    }

    /** Switch one optimizer on or off: only its `enabled` changes, against the document read at the press. */
    private _setOptimizerEnabled(optimizerId: string, enabled: boolean): void {
        void this._config.save(optimizerId, (doc) => {
            const location = findOptimizerLocations(doc, [optimizerId])[0];
            if (!location) return false;
            setValueAtPath(doc, ["automation", location.bucket, location.index, "enabled"], enabled);
            return true;
        });
    }

    private _t(key: string): string {
        return this.localize(`node_detail.control.${key}`);
    }

    private _s(key: string): string {
        return this.localize(`node_detail.shared.schedule.${key}`);
    }
}

declare global {
    interface HTMLElementTagNameMap {
        "helman-node-control": HelmanNodeControl;
    }
}
