import { css, html, nothing, type PropertyValues } from "lit";
import { customElement, property, query, state } from "lit/decorators.js";
import { memoOne } from "../shared/memo-one";
import {
  centreScroll,
  daysInView,
  daysToRender,
  keepScroll,
  revealScroll,
  ribbonGeometry,
  ribbonX,
  type DaySpan,
  type RibbonGeometry,
} from "./day-ribbon-geometry";
import { HEAD_PX, dayName, type HelmanSolarDayLine } from "./helman-solar-day-line";
import { MINUTES_PER_DAY } from "./inspector-day-model";
import { PAN_THRESHOLD_PX } from "./pan-window";
import { SolarDaysElement } from "./solar-days-element";

/** An action that is to bring the window into view: with its day, or no more than the frame. A new object each time. */
export interface RibbonReveal {
  frameOnly: boolean;
}

/** A held frame this close to an end scrolls the ribbon, the faster the closer. */
const EDGE_SCROLL_PX = 32;
const EDGE_SCROLL_PX_PER_MS = 0.9;

/** A press on the ribbon, on the frame or with a mouse beside it. */
interface RibbonPress {
  pointerId: number;
  startX: number;
  lastX: number;
  startScroll: number;
  /** It pulls the ribbon; one on the frame is the line's, and here only for the ribbon's ends. */
  pulls: boolean;
  /** It has travelled: a pull, not a tap. */
  moved: boolean;
}

/**
 * The closed day view's days, as one scrolling timeline with the chart's window
 * drawn on it as a frame.
 *
 * One line of days in a sideways scroller. Scrolling only browses: it changes no
 * day and no window. What is pressed and dragged on the days is the line's to
 * report; the ribbon adds the days it settled on.
 */
@customElement("helman-solar-day-ribbon")
export class HelmanSolarDayRibbon extends SolarDaysElement {
  /** The first and the last day navigation reaches; with the house in focus that is today. */
  @property({ attribute: false }) minDate = "";
  @property({ attribute: false }) maxDate = "";
  /** How wide a day is on a phone, as the card's option has it. */
  @property({ attribute: false }) phoneDayWidth?: number;
  /** The last action that is to bring the window into view. */
  @property({ attribute: false }) reveal: RibbonReveal = { frameOnly: false };

  /** The days in the page. */
  @state() private _rendered: DaySpan | null = null;
  @state() private _more = { before: false, after: false };
  /** The end the frame is out of view at. */
  @state() private _frameSide: "before" | "after" | null = null;
  @state() private _pulling = false;
  /** The keyboard is on a day. */
  @state() private _keyboard = false;

  @query("helman-solar-day-line") private _line?: HelmanSolarDayLine;

  private _geometry: RibbonGeometry | null = null;
  /** The geometry the scroller was last placed for. */
  private _placedFor: RibbonGeometry | null = null;
  /** Where the content is scrolled, as last measured or about to be set. */
  private _scrollX = 0;
  private _press: RibbonPress | null = null;
  private _suppressClick = false;
  private _scrollFrame = 0;
  private _edgeFrame = 0;

  private readonly _geometryOf = memoOne(ribbonGeometry);

  static styles = css`
    :host {
      display: block;
      position: relative;
      isolation: isolate;
      min-width: 0;
      color: var(--primary-text-color);
      --frame-color: var(--primary-color, #2563eb);
    }

    button {
      font: inherit;
      color: inherit;
      cursor: pointer;
    }

    /* Only sideways: the page keeps the vertical wheel and the vertical swipe. */
    .scroller {
      overflow-x: auto;
      overflow-y: hidden;
      overflow-anchor: none;
      overscroll-behavior-x: contain;
      scrollbar-width: none;
      border-block: 1px solid var(--divider-color);
      border-radius: 8px;
      user-select: none;
      -webkit-user-select: none;
      --fade-before: 0px;
      --fade-after: 0px;
      mask-image: linear-gradient(
        to right,
        transparent,
        black var(--fade-before),
        black calc(100% - var(--fade-after)),
        transparent
      );
    }

    .scroller::-webkit-scrollbar {
      display: none;
    }

    .scroller.more-before {
      --fade-before: 16px;
    }

    .scroller.more-after {
      --fade-after: 16px;
    }

    .pulling {
      cursor: grabbing;
    }

    .side {
      position: absolute;
      inset-block: 0;
      display: flex;
      align-items: center;
      gap: 2px;
      pointer-events: none;
    }

    .side.before {
      left: 4px;
    }

    .side.after {
      right: 4px;
      flex-direction: row-reverse;
    }

    .side button {
      pointer-events: auto;
    }

    /* Out of the way until a mouse or the keyboard is on the ribbon, and beside
       the labels: over the previews they would cover the frame's grips. */
    .arrow {
      display: flex;
      align-self: flex-start;
      width: ${HEAD_PX}px;
      height: ${HEAD_PX}px;
      align-items: center;
      justify-content: center;
      padding: 0;
      border: none;
      border-radius: 50%;
      background: color-mix(in srgb, var(--card-background-color) 75%, transparent);
      color: var(--secondary-text-color);
      opacity: 0;
      transition: opacity 120ms ease;
    }

    .arrow ha-icon {
      --mdc-icon-size: 18px;
      display: flex;
    }

    @media (hover: hover) {
      :host(:hover) .arrow {
        opacity: 1;
      }
    }

    :host(:not(:hover)) .arrow {
      pointer-events: none;
    }

    .scroller.keyboard ~ .side .arrow,
    .side:has(:focus-visible) .arrow {
      opacity: 1;
    }

    /* A finger scrolls the ribbon itself. */
    @media (hover: none) {
      .arrow {
        display: none;
      }
    }

    .show-window {
      padding: 4px 10px;
      border: 1px solid var(--frame-color);
      border-radius: 14px;
      background: var(--card-background-color);
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.3);
      font-size: 0.75rem;
      white-space: nowrap;
    }

    @media (prefers-reduced-motion: reduce) {
      .arrow {
        transition: none;
      }
    }
  `;

  connectedCallback() {
    super.connectedCallback();
    // Put back into the page, the scroller starts from its left end again.
    this._geometry = this._placedFor = null;
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    cancelAnimationFrame(this._scrollFrame);
    this._scrollFrame = 0;
    this._endPress();
  }

  protected willUpdate(): void {
    if (this._viewportPx === 0 || this.minDate === "") return;
    const previous = this._geometry;
    const geometry = this._geometry = this._geometryOf(
      this.minDate, this.maxDate, this.currentDate, this._viewportPx, this._gripPx, this.houseFocus,
      this.phoneDayWidth,
    );
    if (previous === null) this._scrollX = this._openingScroll(geometry);
    // From where it was last scrolled: a wider box has already cut the scroller's own position short.
    else if (previous !== geometry) {
      const scrollX = keepScroll(previous, this._scrollX, geometry);
      // What is pulled travels from where it stands now, not from where the content stood.
      if (this._press !== null) this._press.startScroll += scrollX - this._scrollX;
      this._scrollX = scrollX;
    }
    this._measureView();

    if (this._rendered === null) this._pills = [];
    else this._buildDays(this._rendered);
  }

  protected updated(changed: PropertyValues<this>): void {
    const scroller = this._scroller;
    if (this._geometry === null || !scroller) return;
    // Only a ribbon measured anew is put anywhere: no other update may scroll it.
    if (this._geometry !== this._placedFor) {
      this._placedFor = this._geometry;
      scroller.scrollLeft = this._scrollX;
      this._settleSoon();
    }
    if (changed.has("reveal") && changed.get("reveal") !== undefined) this._revealWindow(this.reveal.frameOnly);
  }

  /** With today selected the ribbon opens on it; with another day, around that one. */
  private _openingScroll(geometry: RibbonGeometry): number {
    const target = this._target(geometry);
    const visible = target.left >= geometry.openingX && target.right <= geometry.openingX + geometry.viewport;
    return visible ? geometry.openingX : centreScroll(geometry, target.left, target.right);
  }

  /** What an action brings into view: the selected day and all of its window. */
  private _target(geometry: RibbonGeometry): { left: number; right: number } {
    const day = this._selected;
    const start = Math.min(0, this.window?.startMinutes ?? 0);
    const end = Math.max(MINUTES_PER_DAY, this.window?.endMinutes ?? 0);
    return { left: ribbonX(geometry, day, start), right: ribbonX(geometry, day, end) };
  }

  /** The frame's edges, where it is dragged or where the chart's window is. */
  private _frameX(geometry: RibbonGeometry): { left: number; right: number } | null {
    const frame = this._frame;
    if (frame === null) return null;
    const { date, window } = frame;
    return { left: ribbonX(geometry, date, window.startMinutes), right: ribbonX(geometry, date, window.endMinutes) };
  }

  /** Work out what the scroll position shows; each part is written only when it moved. */
  private _measureView(): void {
    const geometry = this._geometry!;
    const same = (a: DaySpan | null, b: DaySpan | null) => a?.first === b?.first && a?.last === b?.last;
    const rendered = daysToRender(geometry, this._scrollX);
    if (!same(rendered, this._rendered)) this._rendered = rendered;
    const inView = daysInView(geometry, this._scrollX);
    if (!same(inView, this._inView)) this._inView = inView;
    const before = this._scrollX > 1;
    const after = this._scrollX + geometry.viewport < geometry.width - 1;
    if (before !== this._more.before || after !== this._more.after) this._more = { before, after };
    const frame = this._frameX(geometry);
    this._frameSide = frame === null ? null
      : frame.right <= this._scrollX ? "before"
      : frame.left >= this._scrollX + geometry.viewport ? "after"
      : null;
  }

  private readonly _handleScroll = (): void => {
    this._settleSoon();
    if (this._scrollFrame !== 0) return;
    this._scrollFrame = requestAnimationFrame(() => {
      this._scrollFrame = 0;
      this._syncScroll();
    });
  };

  private _syncScroll(): void {
    if (this._geometry === null || !this._scroller) return;
    this._scrollX = this._scroller.scrollLeft;
    this._measureView();
  }

  protected _settledView(): DaySpan | null {
    this._syncScroll();
    return this._inView;
  }

  private _scrollTo(left: number): void {
    const instant = matchMedia("(prefers-reduced-motion: reduce)").matches;
    this._scroller?.scrollTo({ left, behavior: instant ? "instant" : "smooth" });
  }

  /**
   * Bring the selected day and the window back, unless they are on screen. After
   * a change of the window only the frame, and no further than it takes: the
   * reader is looking at that spot.
   */
  private _revealWindow(frameOnly = false): void {
    const geometry = this._geometry;
    if (geometry === null) return;
    this._syncScroll();
    const { left, right } = (frameOnly ? this._frameX(geometry) : null) ?? this._target(geometry);
    const scrollX = revealScroll(geometry, this._scrollX, left, right);
    const toToday = !frameOnly && scrollX !== this._scrollX && this._selected === this.currentDate;
    // Also when nothing is out of view: a jump still running would take it there.
    this._scrollTo(toToday ? this._openingScroll(geometry) : scrollX);
  }

  private _page(direction: -1 | 1): void {
    const geometry = this._geometry!;
    this._scrollTo(this._scrollX + direction * Math.max(geometry.dayWidth, geometry.viewport - geometry.dayWidth));
  }

  render() {
    const geometry = this._geometry;
    return html`
      <div
        class="scroller ${this._pulling ? "pulling" : ""} ${this._keyboard ? "keyboard" : ""} ${this._more.before ? "more-before" : ""} ${this._more.after ? "more-after" : ""}"
        role="group"
        aria-label=${this._t("day_pills")}
        @scroll=${this._handleScroll}
        @pointerdown=${this._handlePointerDown}
        @click=${{ handleEvent: this._handleClickCapture, capture: true }}
        @focusin=${this._handleFocusIn}
        @focusout=${() => { this._keyboard = false; }}
      >
        ${geometry === null ? nothing : this._renderLine(geometry, this._pills)}
      </div>
      ${(["before", "after"] as const).map((side) => html`
        <div class="side ${side}">
          ${!this._more[side] ? nothing : html`<button
            class="arrow"
            type="button"
            aria-label=${this._t(side === "before" ? "ribbon.earlier" : "ribbon.later")}
            @click=${() => this._page(side === "before" ? -1 : 1)}
          ><ha-icon icon=${side === "before" ? "mdi:chevron-left" : "mdi:chevron-right"}></ha-icon></button>`}
          ${this._frameSide !== side ? nothing : html`<button
            class="show-window"
            type="button"
            title=${this._t("show_selected_day")}
            @click=${() => this._revealWindow()}
          >${side === "before" ? "←" : "→"} ${dayName(this.selectedDate, this.currentDate, this.locale, this.localize)}</button>`}
        </div>
      `)}
    `;
  }

  private readonly _handleFocusIn = (event: FocusEvent): void => {
    this._keyboard = (event.composedPath()[0] as Element).matches(":focus-visible");
  };

  /**
   * A press with a mouse beside the frame pulls the ribbon. A finger there is
   * left to the browser, which scrolls by itself.
   */
  private readonly _handlePointerDown = (event: PointerEvent): void => {
    this._suppressClick = false;
    const holdsFrame = this._line?.holding ?? false;
    if (this._press !== null || !event.isPrimary || event.button !== 0 || !this._scroller) return;
    if (!holdsFrame && event.pointerType !== "mouse") return;
    this._press = {
      pointerId: event.pointerId,
      startX: event.clientX,
      lastX: event.clientX,
      startScroll: this._scroller.scrollLeft,
      pulls: !holdsFrame,
      moved: false,
    };
    // After the line's own, which has moved the frame by the time these run.
    window.addEventListener("pointermove", this._handlePointerMove);
    window.addEventListener("pointerup", this._handlePointerUp);
    window.addEventListener("pointercancel", this._handlePointerUp);
  };

  private readonly _handlePointerMove = (event: PointerEvent): void => {
    const press = this._press;
    if (press === null || event.pointerId !== press.pointerId || !this._scroller) return;
    // A mouse moving with no button down was released where this never heard of it.
    if (event.pointerType === "mouse" && event.buttons === 0) {
      this._handlePointerUp(event);
      return;
    }
    press.lastX = event.clientX;
    if (!press.pulls) {
      if (this._line!.dragging && this._edgeFrame === 0) this._edgeFrame = requestAnimationFrame((at) => this._scrollAtEdge(at, at));
      return;
    }
    if (!press.moved && Math.abs(event.clientX - press.startX) <= PAN_THRESHOLD_PX) return;
    press.moved = true;
    this._pulling = true;
    this._scroller.scrollLeft = press.startScroll - (event.clientX - press.startX);
  };

  /** While the held frame is near an end, the ribbon runs on under it, until a limit stops the frame. */
  private _scrollAtEdge(at: number, previous: number): void {
    this._edgeFrame = 0;
    const press = this._press;
    const scroller = this._scroller;
    if (press === null || !scroller || !this._line!.dragging) return;
    const box = scroller.getBoundingClientRect();
    const near = (distance: number) => Math.min(1, Math.max(0, 1 - distance / EDGE_SCROLL_PX));
    // Only towards the end the drag heads for: a frame is often grabbed right beside one.
    const pull = press.lastX > press.startX ? near(box.right - press.lastX) : -near(press.lastX - box.left);
    if (pull === 0) return;
    const before = scroller.scrollLeft;
    scroller.scrollLeft = before + pull * EDGE_SCROLL_PX_PER_MS * (at - previous);
    if (!this._line!.moveFrame()) {
      scroller.scrollLeft = before;
      return;
    }
    this._edgeFrame = requestAnimationFrame((next) => this._scrollAtEdge(next, at));
  }

  private readonly _handlePointerUp = (event: PointerEvent): void => {
    const press = this._press;
    if (press === null || event.pointerId !== press.pointerId) return;
    if (press.moved) {
      this._suppressClick = true;
      setTimeout(() => { this._suppressClick = false; });
    }
    this._endPress();
  };

  private _endPress(): void {
    cancelAnimationFrame(this._edgeFrame);
    this._edgeFrame = 0;
    this._press = null;
    this._pulling = false;
    window.removeEventListener("pointermove", this._handlePointerMove);
    window.removeEventListener("pointerup", this._handlePointerUp);
    window.removeEventListener("pointercancel", this._handlePointerUp);
  }

  /** The click that ends a pull is not a press on a spot, so it does not reach the line. */
  private readonly _handleClickCapture = (event: MouseEvent): void => {
    if (!this._suppressClick || event.detail === 0) return;
    this._suppressClick = false;
    event.stopPropagation();
  };

  private _t(key: string, values?: Record<string, string | number>): string {
    return this.localize(`bias_correction.inspector.${key}`, values);
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "helman-solar-day-ribbon": HelmanSolarDayRibbon;
  }
}
