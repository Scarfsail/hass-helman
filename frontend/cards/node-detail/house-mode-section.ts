import { LitElement, css, html, nothing, type TemplateResult } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { live } from "lit/directives/live.js";
import type { HomeAssistant } from "../../types/ha";
import type { HouseModePeriodDTO, HouseModesPayload } from "../helman-api";
import { helmanColorVars } from "../color-vars";
import { fillTemplate, type LocalizeFunction } from "../localize/localize";
import { callHelman } from "../shared/data/helman-commands";
import { fireEvent } from "../shared/fire-event";
import { NORMAL_HOUSE_MODE, houseModeColor, houseModeDateTime, houseModeName, houseModeTime } from "../shared/house-modes";
import { getScheduleLocalTimeParts } from "../shared/schedule/model/schedule-time";
import { SLOT_MS, pad2 } from "../shared/time/slot-time";
import { boldTemplate, type HelmanDetailSection } from "./detail-section";
import { dayKey, todayAndTomorrow } from "./node-detail-schedule";
import type { NodeDetailSectionRequest } from "./node-detail-types";
import { nodeDetailQuestionStyles, nodeDetailSharedStyles } from "./node-detail-shared-styles";
import { hassLocale, timeZone, type SectionState } from "./section-resource";

const DAY_MS = 86_400_000;
/** The past periods the list starts with; *Show all* adds the rest. */
const RECENT_PAST = 10;

/** The refusals the form explains; any other failure reads as a failed save. */
const KNOWN_ERRORS = ["unknown_mode", "unknown_period", "invalid_time", "skipped_time", "end_before_start"];

/** What the form holds: dates and times as their fields do, in HA's time zone. */
interface PeriodDraft {
    /** The period edited; none for a new one. */
    id?: string;
    mode: string;
    keepStart: boolean;
    /** The original end can be kept if the checkbox returns to its initial state. */
    keepEnd: "fixed" | "open" | false;
    startDate: string;
    startTime: string;
    endDate: string;
    endTime: string;
    /** The end is not known yet. */
    open: boolean;
}

/** A period with its times as instants; an open one ends at infinity. */
interface Period extends HouseModePeriodDTO {
    startMs: number;
    endMs: number;
}

/**
 * The House detail's House mode section: which mode the house is in or goes
 * into next, the periods newest first, and the form that adds, edits and
 * deletes one. It shows `state` and asks for a fresh one with
 * `house-modes-reload`; a form being filled in outlives every reload. Each
 * new `request` unfolds it; a click on its header fires `expanded-changed`.
 */
@customElement("helman-house-mode-section")
export class HelmanHouseModeSection extends LitElement {
    static styles = [helmanColorVars, nodeDetailSharedStyles, nodeDetailQuestionStyles, css`
        /* Only the host's position in the detail decides whether this section closes it. */
        :host(:not(:last-child)) helman-detail-section { border-bottom: 0; }
        .period { box-sizing: border-box; display: flex; align-items: center; gap: 12px; width: 100%; padding: 10px 14px;
            border: 0; border-radius: var(--ha-border-radius-lg, 12px); background: var(--secondary-background-color);
            color: var(--primary-text-color); font: inherit; font-size: 14px; text-align: start; cursor: pointer; }
        .period:focus-visible, .chip:focus-visible { outline: 2px solid var(--primary-color); outline-offset: 2px; }
        .bar { flex: none; align-self: stretch; width: 5px; border-radius: 3px; }
        .period-text { flex: 1; min-width: 0; }
        .when, .tag, .caption { color: var(--secondary-text-color); font-size: 13px; }
        .periods, .group { display: flex; flex-direction: column; gap: 8px; }
        .chips, .fields, .actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
        .chip { min-height: 36px; padding: 6px 14px; border: 1px solid var(--divider-color); border-radius: 18px;
            background: none; color: var(--primary-text-color); font: inherit; font-size: 14px; cursor: pointer; }
        .chip[aria-pressed="true"] { border-color: var(--mode-color); background: color-mix(in srgb, var(--mode-color) 20%, transparent); font-weight: 600; }
        .fields input { box-sizing: border-box; flex: 1 1 130px; min-width: 0; min-height: 44px; padding: 8px 12px;
            border: 1px solid var(--divider-color); border-radius: 8px; background: var(--secondary-background-color);
            color: var(--primary-text-color); font: inherit; font-size: 14px; }
        .check { display: flex; align-items: center; gap: 10px; min-height: 32px; font-size: 14px; cursor: pointer; }
        .check input { width: 18px; height: 18px; margin: 0; accent-color: var(--primary-color); }
        .outline-button.primary, .outline-button.primary:hover:not(:disabled) { border-color: var(--primary-color); background: var(--primary-color); color: var(--text-primary-color, #fff); }
        .delete { margin-inline-end: auto; color: var(--error-color); }
        .actions { justify-content: flex-end; }
    `];

    @property({ attribute: false }) public hass!: HomeAssistant;
    @property({ attribute: false }) public localize!: LocalizeFunction;
    @property({ attribute: false }) public state: SectionState<HouseModesPayload> | null = null;
    @property({ type: Number }) public now = Date.now();
    @property({ type: Number }) public slotStart = 0;
    /** The request to open this section, one object per request; `null` without one. */
    @property({ attribute: false }) public request: NodeDetailSectionRequest | null = null;

    @state() private _open = false;
    @state() private _draft: PeriodDraft | null = null;
    @state() private _showAll = false;
    @state() private _busy = false;
    @state() private _error = "";

    /** Bring the header into view and focus it. */
    public reveal(): void {
        this.renderRoot.querySelector<HelmanDetailSection>("helman-detail-section")!.reveal();
    }

    willUpdate(changed: Map<string, unknown>): void {
        if (changed.has("request") && this.request) this._open = true;
    }

    render() {
        return html`
            <helman-detail-section data-house-mode .icon=${"mdi:home-clock-outline"} .title=${this._t("title")}
                .expanded=${this._open} @expanded-changed=${this._onExpanded}>
                <span slot="summary">${this._renderSummary()}</span>
                ${this._open ? html`<div class="content">${this._renderBody()}</div>` : nothing}
            </helman-detail-section>
        `;
    }

    /** The header's own event stays in this shadow root: the detail hears of the click from here. */
    private _onExpanded = (event: CustomEvent<boolean>): void => {
        this._open = event.detail;
        this.dispatchEvent(new CustomEvent("expanded-changed", { detail: event.detail }));
    };

    /** The mode running and until when, else the next period, else Normal. */
    private _renderSummary(): TemplateResult | string {
        if (this.state?.status === "error") return this.localize("node_detail.shared.history.failed_short");
        if (this.state?.status !== "ready") return "";
        const periods = this._periods;
        const now = periods.find((period) => this._running(period));
        if (now) {
            return boldTemplate(now.end === null ? this._t("running_open") : fillTemplate(this._t("running"), { time: this._when(now.endMs, true) }),
                { mode: this._modeName(now.mode) });
        }
        const next = this._next(periods);
        return next
            ? boldTemplate(fillTemplate(this._t("next"), { time: this._when(next.startMs, true) }), { mode: this._modeName(next.mode) })
            : this._modeName(NORMAL_HOUSE_MODE);
    }

    private _renderBody(): TemplateResult {
        if (this.state?.status === "error") {
            return html`
                <p class="note">${this.localize("node_detail.shared.history.failed")}</p>
                <button type="button" class="link-button" @click=${this._reload}>${this.localize("node_detail.shared.forecast.retry")}</button>
            `;
        }
        if (this.state?.status !== "ready") return html`<p class="note">${this.localize("node_detail.shared.history.loading")}</p>`;
        return this._draft ? this._renderForm(this._draft) : this._renderPeriods();
    }

    private _renderPeriods(): TemplateResult {
        const periods = this._periods;
        const next = this._next(periods);
        const past = periods.filter((period) => period.endMs <= this.now);
        const hidden = new Set(this._showAll ? [] : past.slice(RECENT_PAST));
        const tag = (period: Period) => this._t(this._running(period) ? "tag_now" : period === next ? "tag_next"
            : period.startMs > this.now ? "tag_planned" : "tag_past");
        return html`
            ${periods.length ? html`<div class="periods">${periods.filter((period) => !hidden.has(period)).map((period) => html`
                <button type="button" class="period" data-period=${period.id} @click=${() => this._edit(period)}>
                    <span class="bar" style="background: ${houseModeColor(this._modes, period.mode)}"></span>
                    <span class="period-text"><b>${this._modeName(period.mode)}</b><br><span class="when">${this._range(period)}</span></span>
                    <span class="tag">${tag(period)}</span>
                </button>`)}</div>` : html`<p class="note">${this._t("empty")}</p>`}
            ${hidden.size ? html`<button type="button" class="link-button" data-show-all
                @click=${() => { this._showAll = true; }}>${fillTemplate(this._t("show_all"), { count: String(periods.length) })}</button>` : nothing}
            ${this._choices.length
                ? html`<button type="button" class="outline-button primary" data-add-period @click=${this._add}>${this._t("add")}</button>`
                : html`<p class="note">${this._t("no_modes")}</p>`}
        `;
    }

    private _renderForm(draft: PeriodDraft): TemplateResult {
        const change = (changes: Partial<PeriodDraft>) => { this._draft = { ...draft, ...changes }; };
        const dateChanged = (key: "start" | "end", date: string) => {
            const time = draft[`${key}Time`];
            const keep = key === "start" ? "keepStart" : "keepEnd";
            if (!date) {
                // A blank date blocks Save but leaves the original time available for rounding.
                change({ [`${key}Date`]: date });
            } else if (time && draft[keep]) {
                // Round wall time on the chosen date, independent of the browser zone.
                const ms = Date.parse(`${date}T${time}Z`);
                const rounded = new Date(Math.round(ms / SLOT_MS) * SLOT_MS).toISOString();
                change({ [keep]: false, [`${key}Date`]: rounded.slice(0, 10), [`${key}Time`]: rounded.slice(11, 16) });
            } else change({ [keep]: false, [`${key}Date`]: date });
        };
        const moment = (key: "start" | "end", label: string) => html`
            <div class="group" role="group" aria-label=${label}>
                <span class="caption">${label}</span>
                <div class="fields">
                    <input type="date" data-field=${`${key}-date`} aria-label=${`${label}: ${this._t("date")}`} .value=${live(draft[`${key}Date`])}
                        @change=${(event: Event) => dateChanged(key, (event.target as HTMLInputElement).value)} />
                    <input type="time" step="900" data-field=${`${key}-time`} aria-label=${`${label}: ${this._t("time")}`} .value=${live(draft[`${key}Time`])}
                        @change=${(event: Event) => change({ [key === "start" ? "keepStart" : "keepEnd"]: false,
                            [`${key}Time`]: (event.target as HTMLInputElement).value.slice(0, 5) })} />
                </div>
            </div>`;
        return html`
            <div class="group" role="group" aria-label=${this._t("mode")}>
                <span class="caption">${this._t("mode")}</span>
                <div class="chips">${this._choices.map((mode) => html`
                    <button type="button" class="chip" style="--mode-color: ${houseModeColor(this._modes, mode.id)}"
                        aria-pressed=${mode.id === draft.mode ? "true" : "false"}
                        @click=${() => change({ mode: mode.id })}>${this._modeName(mode.id)}</button>`)}</div>
            </div>
            ${moment("start", this._t("from"))}
            ${draft.open ? nothing : moment("end", this._t("to"))}
            <label class="check"><input type="checkbox" data-field="open-end" .checked=${draft.open}
                @change=${(event: Event) => change({ open: (event.target as HTMLInputElement).checked })} />${this._t("end_unknown")}</label>
            ${this._error ? html`<p class="error" role="alert">${this._error}</p>` : nothing}
            <div class="actions">
                ${draft.id ? html`<button type="button" class="outline-button delete" ?disabled=${this._busy} @click=${() => this._delete(draft.id!)}>${this._t("delete")}</button>` : nothing}
                <button type="button" class="outline-button" ?disabled=${this._busy} @click=${this._close}>${this._t("cancel")}</button>
                <button type="button" class="outline-button primary" ?disabled=${this._busy || !draft.startDate || (!draft.open && !draft.endDate)}
                    @click=${this._save}>${this._t("save")}</button>
            </div>
        `;
    }

    // ── Editing ─────────────────────────────────────────────────────────────

    private _add = (): void => {
        const closed = this._periods.some((p) => p.endMs <= this.now && (p.endMs > this.slotStart
            || (p.endMs === this.slotStart && /\.\d*[1-9]/.test(p.end!))));
        this._openDraft({ mode: this._choices[0].id }, this.slotStart + (closed ? SLOT_MS : 0), null, false);
    };

    private _edit(period: Period): void {
        this._openDraft({ id: period.id, mode: period.mode }, Date.parse(period.start), period.end === null ? null : period.endMs, period.end === null);
    }

    /** Without an end its fields offer a day after the start, or now if that is later. */
    private _openDraft(draft: Pick<PeriodDraft, "id" | "mode">, startMs: number, endMs: number | null, open: boolean): void {
        const [startDate, startTime] = this._fields(startMs);
        const [endDate, endTime] = this._fields(endMs ?? Math.max(this.slotStart, Math.ceil(startMs / SLOT_MS) * SLOT_MS + DAY_MS));
        this._error = "";
        this._draft = { ...draft, keepStart: !!draft.id, keepEnd: draft.id ? (open ? "open" : "fixed") : false,
            startDate, startTime, endDate, endTime, open };
    }

    private _close = (): void => {
        this._draft = null;
        this._error = "";
    };

    private _save = (): void => {
        const draft = this._draft!;
        const keepEnd = draft.keepEnd === (draft.open ? "open" : "fixed");
        void this._submit(async () => {
            const reply = await callHelman(this.hass, "helman/save_house_mode_period", {
                ...(draft.id ? { period_id: draft.id } : {}),
                mode: draft.mode,
                start: draft.keepStart ? "keep" : `${draft.startDate}T${draft.startTime}`,
                ...(keepEnd ? { end: "keep" } : draft.open ? {} : { end: `${draft.endDate}T${draft.endTime}` }),
            });
            if (reply.success) return "";
            return fillTemplate(this._t("overlap"), { mode: this._modeName(reply.conflict.mode), range: this._range(this._asPeriod(reply.conflict)) });
        });
    };

    private _delete(id: string): void {
        void this._submit(async () => {
            await callHelman(this.hass, "helman/delete_house_mode_period", { period_id: id });
            return "";
        });
    }

    /** Send an edit that answers with why it was refused: the form closes on success and keeps what was typed otherwise. */
    private async _submit(send: () => Promise<string>): Promise<void> {
        this._busy = true;
        this._error = "";
        try {
            this._error = await send();
            if (!this._error) {
                this._close();
                this._reload();
            }
        } catch (error) {
            const code = (error as { code?: string } | null)?.code ?? "";
            this._error = this._t(`errors.${KNOWN_ERRORS.includes(code) ? code : "failed"}`);
        } finally {
            this._busy = false;
        }
    }

    private _reload = (): void => fireEvent(this, "house-modes-reload", undefined);

    // ── Periods and formatting ──────────────────────────────────────────────

    private get _payload(): HouseModesPayload | null {
        return this.state?.status === "ready" ? this.state.payload : null;
    }

    private get _modes() {
        return this._payload?.modes ?? [];
    }

    /** The modes a period can have: all but Normal. */
    private get _choices() {
        return this._modes.filter((mode) => mode.id !== NORMAL_HOUSE_MODE);
    }

    private _asPeriod(period: HouseModePeriodDTO): Period {
        return { ...period, startMs: Date.parse(period.start), endMs: period.end === null ? Infinity : Date.parse(period.end) };
    }

    /** Every period, newest first. */
    private get _periods(): Period[] {
        return (this._payload?.periods ?? []).map((period) => this._asPeriod(period)).sort((a, b) => b.startMs - a.startMs);
    }

    private _running(period: Period): boolean {
        return period.startMs <= this.now && period.endMs > this.now;
    }

    /** The first period still to come, of a list newest first. */
    private _next(periods: readonly Period[]): Period | undefined {
        return periods.filter((period) => period.startMs > this.now).pop();
    }

    private _modeName(id: string): string {
        return houseModeName(this._modes, id, this.localize);
    }

    private _range(period: Period): string {
        return `${this._when(period.startMs)} → ${period.end === null ? this._t("open") : this._when(period.endMs)}`;
    }

    /** "Sat 11 Jul 18:00", with the year when it is not this one; `relative` says today and tomorrow in words. */
    private _when(ms: number, relative = false): string {
        const zone = timeZone(this.hass);
        const locale = hassLocale(this.hass);
        const day = relative ? dayKey(ms, zone) : null;
        const [today, tomorrow] = todayAndTomorrow(this.now, zone);
        if (day !== null && (day === today || day === tomorrow)) {
            return fillTemplate(this._t(day === today ? "today" : "tomorrow"), { time: houseModeTime(ms, locale, zone) });
        }
        return houseModeDateTime(ms, this.now, locale, zone);
    }

    /** An instant as a date and a time field hold it, in HA's time zone. */
    private _fields(ms: number): [date: string, time: string] {
        const parts = getScheduleLocalTimeParts(ms, timeZone(this.hass))!;
        const seconds = ms % 60_000 ? `:${pad2(new Date(ms).getUTCSeconds())}` : "";
        return [parts.dayKey, `${pad2(parts.hour)}:${pad2(parts.minute)}${seconds}`];
    }

    private _t(key: string): string {
        return this.localize(`house_mode.${key}`);
    }
}

declare global {
    interface HTMLElementTagNameMap {
        "helman-house-mode-section": HelmanHouseModeSection;
    }
}
