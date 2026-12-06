import { nothing, svg } from "lit";
import { getScheduleLocalTimeParts } from "../shared/schedule/model/schedule-time";
import { slotSelectionModeForEvent, type SlotPickDetail } from "./slot-selection.js";
import { slotGridTicks, type SlotGridTick } from "../shared/slot-gridlines";
import { overhangSide } from "./pan-window";
import { STRIP_LABEL_FONT_SIZE } from "../shared/strip-value-labels";
import { BAND_FILL_OPACITY, EDGE_WIDTH } from "../shared/band-look";

const MINUTES_PER_DAY = 1440;

/**
 * "Nothing is selected", for every strip that bands the inspector's selection.
 *
 * One frozen array rather than a fresh `[]` per render: the strips compare the
 * property by identity, and the ordinary state while a pointer sweeps the
 * chart is exactly this one -- a new empty array each time would re-render all
 * three rows on every move.
 */
export const EMPTY_SELECTED_MINUTES: readonly number[] = Object.freeze([]);

/**
 * How a strip under the inspector's charts maps a minute-of-day to a horizontal
 * fraction of the chart viewBox.
 *
 * Its own module rather than one strip's, because every row below the charts
 * has to answer this the same way -- a strip that computed its own alignment
 * would be a strip that drifts out of step with the chart it sits under.
 */
export interface ScheduleStripGeometry {
    /** Chart viewBox width (the inspector's captured `_chartWidth`). */
    width: number;
    /** Chart plot-area left margin, in viewBox units. */
    marginLeft: number;
    /** Chart plot-area width, in viewBox units. */
    plotWidth: number;
    /** Minute-of-day at the plot's left edge; defaults to 0 (whole day). */
    startMinutes?: number;
    /** Minute-of-day at the plot's right edge; defaults to 1440 (whole day). */
    endMinutes?: number;
}

/** The minute-of-day window the plot spans, defaulting to the whole day. */
export function stripWindow(geometry: ScheduleStripGeometry): { start: number; end: number } {
    const start = geometry.startMinutes ?? 0;
    const end = geometry.endMinutes ?? MINUTES_PER_DAY;
    return end > start ? { start, end } : { start: 0, end: MINUTES_PER_DAY };
}

/**
 * Invert a strip's x mapping: a viewBox x back to its minute-of-day, or null
 * in the gutter -- and over a neighbouring day a drag has brought into view,
 * whose slots are not the selected day's to hover or select.
 */
export function stripMinutesForSvgX(geometry: ScheduleStripGeometry, svgX: number): number | null {
    const minutes = stripWindowMinutesForSvgX(geometry, svgX);
    return minutes === null ? null : minutesOfDayOrNull(minutes);
}

/** A strip's viewBox x as a minute of its window -- outside 0..1440 over a neighbour -- or null in the gutter. */
function stripWindowMinutesForSvgX(geometry: ScheduleStripGeometry, svgX: number): number | null {
    const plotRight = geometry.marginLeft + geometry.plotWidth;
    if (svgX < geometry.marginLeft || svgX > plotRight) {
        return null;
    }
    const { start, end } = stripWindow(geometry);
    return start + ((svgX - geometry.marginLeft) / geometry.plotWidth) * (end - start);
}

/** A minute of the selected day, or null for one on a neighbouring day. */
export function minutesOfDayOrNull(minutes: number): number | null {
    return minutes < 0 || minutes >= MINUTES_PER_DAY ? null : minutes;
}

/**
 * The time grid of a window, for every row of the inspector.
 *
 * A window a drag carried past either midnight names the midnights, so the
 * hours past one read as the clock (01, not 25) and the day boundary is
 * marked; a window inside its day is ruled exactly as it always was.
 */
export function windowGridTicks(
    startMinutes: number,
    endMinutes: number,
    slotMinutes: number,
    plotWidth: number,
): SlotGridTick[] {
    const overhangs = overhangSide({ startMinutes, endMinutes }) !== 0;
    return slotGridTicks({
        startMinutes,
        endMinutes,
        slotMinutes,
        plotWidth,
        midnightMinutes: overhangs ? [-MINUTES_PER_DAY, 0, MINUTES_PER_DAY, 2 * MINUTES_PER_DAY] : undefined,
    });
}

/**
 * Whether a value label centred at x stays on its own day's side of a midnight
 * the window was dragged across. The neighbouring day's instance writes its own
 * labels up to the same seam, and the two thin their labels apart, so one that
 * reached over it would run into the other day's figures. The width is an
 * estimate off the text's length, a digit being about 0.6em.
 */
export function labelClearsSeam(
    x: number,
    text: string,
    window: { start: number; end: number },
    xForMinutes: (minutes: number) => number,
): boolean {
    const halfWidth = (text.length * STRIP_LABEL_FONT_SIZE * 0.6) / 2 + 1;
    return !(window.start < 0 && x - halfWidth < xForMinutes(0))
        && !(window.end > MINUTES_PER_DAY && x + halfWidth > xForMinutes(MINUTES_PER_DAY));
}

/**
 * The pointer's x in the viewBox of the SVG the event's listener sits on.
 *
 * Every row under the charts is drawn at the chart's viewBox width and scaled
 * to the card, so a client x has to be mapped back through that scale before
 * any row can say which minute it is over.
 */
export function svgXFromEvent(event: MouseEvent, viewBoxWidth: number): number {
    const rect = (event.currentTarget as Element).getBoundingClientRect();
    return ((event.clientX - rect.left) / rect.width) * viewBoxWidth;
}

/**
 * What a click on a strip asks the inspector to select: the minute under the
 * pointer, or `null` in the axis gutter so the inspector clears its selection,
 * matching how clicking outside the plot on the chart deselects. A click over
 * a neighbouring day a drag brought into view asks for nothing at all.
 */
export function stripClickDetail(event: MouseEvent, geometry: ScheduleStripGeometry): SlotPickDetail | null {
    const minutes = stripWindowMinutesForSvgX(geometry, svgXFromEvent(event, geometry.width));
    if (minutes !== null && minutesOfDayOrNull(minutes) === null) {
        return null;
    }
    return { minutes, mode: slotSelectionModeForEvent(event) };
}

/**
 * Minute-of-day the day turns from measured into upcoming: the start of the
 * slot `nowMs` is inside when `date` is today, otherwise the whole day is past
 * (an earlier day) or entirely upcoming (a later day).
 *
 * The seam snaps back to the slot start rather than sitting on the exact minute
 * because a slot only counts as measured once it has fully elapsed -- the same
 * rule the chart above applies to its actuals, so the whole inspector changes
 * vintage on one line.
 */
export function seamMinutes(nowMs: number, date: string, timeZone: string, slot: number): number {
    const now = getScheduleLocalTimeParts(nowMs, timeZone);
    if (now === null) {
        return MINUTES_PER_DAY;
    }
    if (now.dayKey === date) {
        return Math.floor((now.hour * 60 + now.minute) / slot) * slot;
    }
    return date < now.dayKey ? MINUTES_PER_DAY : 0;
}

/**
 * The blue selection or orange hover look for "this slot", as an inline style:
 * one definition for every chart and strip that bands a slot or a bucket.
 */
export const SLOT_BAND_STYLE: Readonly<Record<"selected" | "hover", string>> = {
    selected: "fill: color-mix(in srgb, var(--helman-grid-import) 13%, transparent);"
        + " stroke: var(--helman-grid-import); stroke-width: 1; stroke-opacity: 0.5;",
    hover: "fill: color-mix(in srgb, var(--helman-selection) 14%, transparent);"
        + " stroke: var(--helman-selection); stroke-width: 1; stroke-opacity: 0.55;",
};

/**
 * The blue selection or orange hover band behind a slot, on any row of the
 * inspector: one look for "this slot", whichever chart or strip draws it.
 */
export function renderSlotBand(x: number, width: number, y: number, height: number, kind: "selected" | "hover") {
    return svg`
        <rect
            x=${x} y=${y} width=${width} height=${height}
            style=${SLOT_BAND_STYLE[kind]}
            rx="1"
            pointer-events="none"
        ></rect>
    `;
}

/**
 * The band behind the strip cell `minutes` falls in, full strip height, or
 * nothing when no cell holds it.
 */
export function renderCellBand(
    cells: readonly { startMinutes: number; endMinutes: number }[],
    minutes: number | null,
    kind: "selected" | "hover",
    height: number,
    xForMinutes: (minutes: number) => number,
) {
    if (minutes === null) return nothing;
    const cell = cells.find((c) => minutes >= c.startMinutes && minutes < c.endMinutes);
    if (!cell) return nothing;
    const x = xForMinutes(cell.startMinutes);
    return renderSlotBand(x, Math.max(2, xForMinutes(cell.endMinutes) - x), 0, height, kind);
}

/**
 * One column of a strip under the inspector's charts (SoC, prices, money), in
 * the bands' look: a flat fill with no border and a lit edge on its end away
 * from zero. A forecast column is fainter, with a dashed edge whose dashes
 * scale with the column, so it still reads as dashed on a 3 px column.
 *
 * A column is one quantity rather than a share of a stack, so its edge is
 * always full strength. `top` and `bottom` are the drawn endpoints, which
 * lets a price spread start a column away from the zero line.
 */
export function renderStripColumn(column: {
    x: number;
    width: number;
    top: number;
    bottom: number;
    color: string;
    forecast: boolean;
    edge: "top" | "bottom";
}) {
    const { x, width, top, bottom, color, forecast } = column;
    const y = column.edge === "top" ? top : bottom;
    const dash = Math.min(3, Math.max(1, width / 3));
    return svg`
        <rect
            x=${x} y=${top}
            width=${width} height=${bottom - top}
            style="fill: ${color};"
            fill-opacity=${forecast ? BAND_FILL_OPACITY / 2 : BAND_FILL_OPACITY}
        ></rect>
        <line
            class="strip-edge"
            x1=${x} y1=${y} x2=${x + width} y2=${y}
            style="stroke: ${color};"
            stroke-width=${EDGE_WIDTH}
            stroke-opacity=${forecast ? 0.8 : 1}
            stroke-dasharray=${forecast ? `${dash} ${dash}` : nothing}
            pointer-events="none"
        ></line>
    `;
}
