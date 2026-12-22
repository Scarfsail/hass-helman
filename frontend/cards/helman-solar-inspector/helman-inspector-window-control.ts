import { LitElement, css, html, nothing } from "lit";
import { customElement, property, query } from "lit/decorators.js";
import { live } from "lit/directives/live.js";
import type { LocalizeFunction } from "../localize/localize";
import { formatClock, minutesToSlot, pad2 } from "../shared/time/slot-time";
import { MINUTES_PER_DAY, type DayWindow } from "./inspector-day-model";
import type { InspectorViewMode } from "./inspector-navigation";
import { MIN_WINDOW_MINUTES } from "./pan-window";

/** Slot widths the picker and the card config offer, in minutes. */
export const SLOT_SIZE_OPTIONS = [15, 30, 60] as const;

/** What the reader asked for in the control; the inspector decides what it does. */
export type InspectorWindowAction =
  /** One step of the − / + stepper. */
  | { type: "resize"; minutes: number }
  | { type: "half-day" }
  | { type: "whole-day" }
  | { type: "sun" }
  /** Start at this minute of the selected day. */
  | { type: "start"; minutes: number }
  | { type: "slot"; minutes: number }
  | { type: "follow"; on: boolean }
  | { type: "span"; mode: Exclude<InspectorViewMode, "day"> };

/** The start shortcuts, by the key of their full name. */
const START_SHORTCUTS = [
  { minutes: 0, name: "midnight" },
  { minutes: 360, name: "six" },
  { minutes: 720, name: "noon" },
] as const;

/** A minute of the window as the clock reads it, with the day it falls on when that is not the selected one. */
function formatWindowMinute(minutes: number): string {
  const day = Math.floor(minutes / MINUTES_PER_DAY);
  const clock = minutesToSlot(minutes - day * MINUTES_PER_DAY);
  return day === 0 ? clock : `${clock} (${day < 0 ? "−" : "+"}${Math.abs(day)}d)`;
}

/**
 * The inspector's one control for time on screen: a button that says how long
 * the window is and how fine its slots are, the picker it opens, and beside it
 * whether the view follows the clock. The card's own buttons go in the slot.
 *
 * It holds only whether the picker is open. Everything it shows is handed to
 * it, and every press goes out as one `inspector-window-action`.
 */
@customElement("helman-inspector-window-control")
export class HelmanInspectorWindowControl extends LitElement {
  @property({ attribute: false }) localize: LocalizeFunction = (key) => key;
  @property({ attribute: false }) mode: InspectorViewMode = "day";
  /** The window on screen, or null while the day it depends on is loading. */
  @property({ attribute: false }) window: DayWindow | null = null;
  /** Whether the window is the selected day's sun hours. */
  @property({ attribute: false }) sunFit = false;
  /** Whether the day view on screen follows the clock. */
  @property({ attribute: false }) following = false;
  @property({ attribute: false }) slotMinutes = 30;
  /** The finest slot width the selected day has data for. */
  @property({ attribute: false }) slotFloor = 15;
  /** Where the last reachable day ends, in the selected day's minutes. */
  @property({ attribute: false }) latestEnd = Number.POSITIVE_INFINITY;
  /** Whether there are sun hours to fit. */
  @property({ attribute: false }) sunAvailable = true;
  @property({ attribute: false }) hideAggregateViews = false;

  @property({ type: Boolean, reflect: true }) open = false;

  @query(".trigger") private _trigger?: HTMLButtonElement;
  @query(".picker") private _picker?: HTMLElement;

  static styles = css`
    :host {
      display: block;
      position: relative;
      min-width: 0;
      color: var(--primary-text-color);
      font-size: 0.875rem;
      --control-surface: color-mix(in srgb, var(--primary-text-color) 5%, var(--card-background-color));
    }

    button,
    select {
      font: inherit;
      color: inherit;
      cursor: pointer;
    }

    button:focus-visible,
    select:focus-visible {
      outline: 2px solid var(--primary-color, #2563eb);
      outline-offset: 2px;
    }

    .bar {
      display: flex;
      align-items: center;
      gap: 18px;
    }

    .trigger {
      display: flex;
      align-items: center;
      justify-content: center;
      flex: 0 0 auto;
      height: 40px;
      padding: 0 12px 0 16px;
      border: 1px solid var(--divider-color);
      border-radius: 20px;
      background: var(--control-surface);
      white-space: nowrap;
    }

    .trigger .length {
      font-weight: 600;
    }

    .trigger .detail {
      margin-inline-start: 9px;
      padding-inline-start: 9px;
      border-inline-start: 1px solid var(--divider-color);
    }

    ha-icon {
      --mdc-icon-size: 18px;
      display: flex;
      align-items: center;
      justify-content: center;
      width: 18px;
      height: 18px;
    }

    .trigger ha-icon {
      margin-inline-start: 6px;
    }

    .status-row {
      display: flex;
      flex: 1 1 auto;
      align-items: center;
      min-width: 0;
    }

    .following,
    .back-to-now {
      margin-inline-end: auto;
      white-space: nowrap;
    }

    .following {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 6px 0;
      border: none;
      background: none;
      color: var(--secondary-text-color);
    }

    .following::before {
      content: "";
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--primary-color, #2563eb);
    }

    .back-to-now {
      padding: 6px 0;
      border: none;
      background: none;
      color: var(--primary-color, #2563eb);
    }

    .picker {
      position: absolute;
      top: calc(100% + 8px);
      inset-inline: 0;
      z-index: 1;
      box-sizing: border-box;
      padding: 4px 16px;
      border: 1px solid var(--divider-color);
      border-radius: 12px;
      background: var(--control-surface);
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
    }

    .row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: flex-end;
      gap: 12px;
      padding: 8px 0;
      min-height: 40px;
    }

    .row + .row {
      border-top: 1px solid var(--divider-color);
    }

    .row-label {
      margin-inline-end: auto;
    }

    /* On the line below the stepper, as one choice of its own. */
    .stepper + .lengths {
      flex-basis: 100%;
      display: flex;
      justify-content: flex-end;
    }

    .segments {
      display: inline-flex;
      height: 40px;
      box-sizing: border-box;
      border: 1px solid var(--divider-color);
      border-radius: 8px;
      background: var(--card-background-color);
      overflow: hidden;
    }

    .segments > * {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      min-width: 38px;
      padding: 0 12px;
      border: none;
      border-inline-start: 1px solid var(--divider-color);
      background: none;
      white-space: nowrap;
    }

    .segments > :first-child {
      border-inline-start: none;
    }

    /* Inside the frame, whose overflow would cut an outer ring off. */
    .segments > :focus-visible {
      outline-offset: -3px;
    }

    .segments > .active {
      background: color-mix(in srgb, var(--primary-color, #2563eb) 36%, var(--card-background-color));
      font-weight: 600;
    }

    .segments output {
      min-width: 36px;
      font-weight: 600;
    }

    button:disabled {
      cursor: not-allowed;
      opacity: 0.4;
    }

    select {
      height: 40px;
      box-sizing: border-box;
      padding: 0 8px;
      border: 1px solid var(--divider-color);
      border-radius: 8px;
      background: var(--card-background-color);
    }

    /* The options are drawn by the browser, which mixes no colours for them. */
    option {
      background: var(--card-background-color);
      color: var(--primary-text-color);
    }

    /* The settings page's box on a phone has no room for one row: what does
       not fit goes on a second line, whole. */
    @container (max-width: 300px) {
      .bar {
        flex-wrap: wrap;
        gap: 4px 18px;
      }
    }

    /* Beside the days rather than under them: two lines in a narrow column,
       and a picker wider than it, held to its right edge. */
    @container (min-width: 600px) {
      .bar {
        flex-direction: column;
        align-items: stretch;
        gap: 4px;
      }

      .trigger {
        align-self: flex-end;
      }

      .picker {
        top: 48px;
        inset-inline: auto 0;
        width: 330px;
      }
    }
  `;

  disconnectedCallback() {
    super.disconnectedCallback();
    this._close();
  }

  render() {
    const [length, detail] = this._summary();
    const summary = this.window === null || this.mode !== "day"
      ? `${length}, ${detail}`
      : `${formatWindowMinute(this.window.startMinutes)}–${this._formatEnd(this.window.endMinutes)}, ${length}, ${detail}`;
    return html`
      <div class="bar">
        <button
          class="trigger"
          type="button"
          title=${summary}
          aria-label=${`${this._t("time_on_screen")}: ${summary}`}
          aria-haspopup="dialog"
          aria-expanded=${this.open ? "true" : "false"}
          @click=${this._toggle}
        >
          <span class="length">${length}</span>
          <span class="detail">${detail}</span>
          <ha-icon icon="mdi:chevron-down"></ha-icon>
        </button>
        <!-- Right after its button, so the keyboard goes there next. -->
        ${this.open ? this._renderPicker() : nothing}
        <div class="status-row">
          <button
            class=${this.following ? "following" : "back-to-now"}
            type="button"
            title=${this.following ? this._t("following_title") : nothing}
            @click=${() => this._act({ type: "follow", on: true })}
          >${this._t(this.following ? "following" : "back_to_now")}</button>
          <slot></slot>
        </div>
      </div>
    `;
  }

  /** The two halves of the closed button: how long, and how fine. */
  private _summary(): [string, string] {
    if (this.mode === "month") return [this._t("month"), this._t("by_day")];
    if (this.mode === "year") return [this._t("year"), this._t("by_month")];
    return [this._lengthLabel(), this._t("minutes", { count: this.slotMinutes })];
  }

  /** The window's hours; the sun hours of a day still loading have only their name. */
  private _lengthLabel(): string {
    const width = this._width();
    return width === null ? this._t("sun") : this._t("hours", { count: width / 60 });
  }

  /** In whole minutes, without the float noise of a drag in progress. */
  private _width(): number | null {
    return this.window === null ? null : Math.round(this.window.endMinutes - this.window.startMinutes);
  }

  /** The end as a range writes it: a day's end is its own 24:00, not the next day's 00:00. */
  private _formatEnd(minutes: number): string {
    return minutes === MINUTES_PER_DAY ? formatClock(minutes) : formatWindowMinute(minutes);
  }

  private _renderPicker() {
    const day = this.mode === "day";
    return html`
      <div class="picker" role="dialog" aria-label=${this._t("time_on_screen")}>
        ${this._renderLength(day)}
        ${day ? this._renderStart() : nothing}
        ${day ? this._renderDetail() : nothing}
        <div class="row">
          <span class="row-label">${this._t("follow_now")}</span>
          <ha-switch
            aria-label=${this._t("follow_now")}
            .checked=${live(this.following)}
            @change=${(event: Event) => this._act({ type: "follow", on: (event.currentTarget as HTMLInputElement).checked })}
          ></ha-switch>
        </div>
        ${this.hideAggregateViews ? nothing : html`
          <div class="row">
            <span class="row-label">${this._t("show_a_whole")}</span>
            <div class="segments" role="group" aria-label=${this._t("show_a_whole")}>
              ${(["month", "year"] as const).map((mode) => this._renderSegment({
                id: mode,
                label: this._t(mode),
                active: this.mode === mode,
                press: () => {
                  this._close();
                  this._trigger?.focus();
                  this._act({ type: "span", mode });
                },
              }))}
            </div>
          </div>
        `}
      </div>
    `;
  }

  private _renderLength(day: boolean) {
    const width = this._width();
    // Lit only where pressing it would change nothing: sun hours that happen to
    // be 12 h long are still the sun's, and a whole day is 00:00-24:00.
    const numeric = day && !this.sunFit;
    const wholeDay = width === MINUTES_PER_DAY && (this.following || this.window?.startMinutes === 0);
    return html`
      <div class="row">
        <span class="row-label">${this._t("time_on_screen")}</span>
        ${day ? html`
          <div class="segments stepper" role="group" aria-label=${this._t("time_on_screen")}>
            <button
              type="button"
              data-action="shorter"
              aria-label=${this._t("shorter")}
              ?disabled=${width === null || width <= MIN_WINDOW_MINUTES}
              @click=${() => this._act({ type: "resize", minutes: -60 })}
            >−</button>
            <output>${this._lengthLabel()}</output>
            <button
              type="button"
              data-action="longer"
              aria-label=${this._t("longer")}
              ?disabled=${width === null || width >= MINUTES_PER_DAY}
              @click=${() => this._act({ type: "resize", minutes: 60 })}
            >+</button>
          </div>
        ` : nothing}
        <div class="lengths">
          <div class="segments" role="group" aria-label=${this._t("time_on_screen")}>
            ${this._renderSegment({
              id: "half-day",
              label: this._t("hours", { count: 12 }),
              active: numeric && width === MINUTES_PER_DAY / 2,
              press: () => this._act({ type: "half-day" }),
            })}
            ${this._renderSegment({
              id: "whole-day",
              label: this._t("hours", { count: 24 }),
              active: numeric && wholeDay,
              press: () => this._act({ type: "whole-day" }),
            })}
            ${this._renderSegment({
              id: "sun",
              icon: "mdi:weather-sunny",
              label: this._t("sun"),
              active: day && this.sunFit,
              disabled: !this.sunAvailable,
              title: this._t(this.sunAvailable ? "sun_title" : "sun_unavailable"),
              press: () => this._act({ type: "sun" }),
            })}
          </div>
        </div>
      </div>
    `;
  }

  private _renderStart() {
    const start = this.window?.startMinutes ?? null;
    // Sun hours can be shorter than a window the reader may set.
    const width = this._width() ?? 0;
    const length = Math.max(width, MIN_WINDOW_MINUTES);
    const reachable = (minutes: number) => minutes + length <= this.latestEnd;
    const hours = Array.from({ length: 24 }, (_, hour) => hour * 60);
    // The field always says where the window starts, also when that is no whole
    // hour of the selected day.
    const options = start === null || hours.includes(start) ? hours : [...hours, start].sort((a, b) => a - b);
    return html`
      <div class="row">
        <span class="row-label" id="starts-at">${this._t("starts_at")}</span>
        <select
          aria-labelledby="starts-at"
          ?disabled=${start === null}
          @change=${(event: Event) => this._act({ type: "start", minutes: Number((event.currentTarget as HTMLSelectElement).value) })}
        >
          ${options.map((minutes) => html`<option
            value=${minutes}
            ?disabled=${minutes !== start && !reachable(minutes)}
            .selected=${live(minutes === start)}
          >${formatWindowMinute(minutes)}</option>`)}
        </select>
        <div class="segments" role="group" aria-labelledby="starts-at">
          ${START_SHORTCUTS.map(({ minutes, name }) => this._renderSegment({
            id: name,
            label: pad2(minutes / 60),
            name: this._t(name),
            active: start === minutes && width === length && !this.following && !this.sunFit,
            disabled: start === null || !reachable(minutes),
            press: () => this._act({ type: "start", minutes }),
          }))}
        </div>
      </div>
    `;
  }

  private _renderDetail() {
    return html`
      <div class="row">
        <span class="row-label">${this._t("detail")}</span>
        <div class="segments" role="group" aria-label=${this._t("detail")}>
          ${SLOT_SIZE_OPTIONS.map((minutes) => {
            // A width the loaded day has no data for is offered disabled rather
            // than hidden, so the row keeps its shape between days.
            const tooFine = minutes < this.slotFloor;
            return this._renderSegment({
              id: String(minutes),
              label: String(minutes),
              active: this.slotMinutes === minutes,
              disabled: tooFine,
              title: tooFine ? this.localize("bias_correction.inspector.hourly_only_stop") : undefined,
              press: () => this._act({ type: "slot", minutes }),
            });
          })}
        </div>
      </div>
    `;
  }

  /** One choice of a row; `name` is its full accessible name when the label is an abbreviation. */
  private _renderSegment(segment: {
    id: string;
    label: string;
    name?: string;
    icon?: string;
    title?: string;
    active: boolean;
    disabled?: boolean;
    press: () => void;
  }) {
    return html`<button
      class=${segment.active ? "active" : ""}
      type="button"
      data-action=${segment.id}
      title=${segment.title ?? segment.name ?? nothing}
      aria-label=${segment.name ?? nothing}
      aria-pressed=${segment.active ? "true" : "false"}
      ?disabled=${segment.disabled ?? false}
      @click=${segment.press}
    >${segment.icon ? html`<ha-icon icon=${segment.icon}></ha-icon>` : nothing}${segment.label}</button>`;
  }

  private _act(detail: InspectorWindowAction) {
    this.dispatchEvent(new CustomEvent("inspector-window-action", { detail, bubbles: true, composed: true }));
  }

  private _toggle = (): void => {
    if (this.open) {
      this._close();
      return;
    }
    this.open = true;
    window.addEventListener("pointerdown", this._handleOutsidePress, true);
    window.addEventListener("keydown", this._handleKeydown, true);
  };

  private _close() {
    this.open = false;
    window.removeEventListener("pointerdown", this._handleOutsidePress, true);
    window.removeEventListener("keydown", this._handleKeydown, true);
  }

  /** A press on the button is left to its own click, which closes the picker too. */
  private _handleOutsidePress = (event: PointerEvent): void => {
    const path = event.composedPath();
    if ([this._picker, this._trigger].some((inside) => inside && path.includes(inside))) return;
    this._close();
  };

  private _handleKeydown = (event: KeyboardEvent): void => {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    this._close();
    this._trigger?.focus();
  };

  private _t(key: string, values?: Record<string, string | number>): string {
    return this.localize(`bias_correction.inspector.window.${key}`, values);
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "helman-inspector-window-control": HelmanInspectorWindowControl;
  }
}
