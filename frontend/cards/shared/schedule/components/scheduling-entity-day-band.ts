import { pad2 } from "../../time/slot-time";
import { LitElement, css, html, unsafeCSS, type PropertyValues } from "lit-element";
import { customElement, property, state } from "lit/decorators.js";
import { nothing } from "lit-html";
import type { HomeAssistant } from "../../../../types/ha";
import { helmanColorVars } from "../../../color-vars";
import {
    resolveSocDirection,
    socColumnBackground,
    type SocDirection,
} from "../../../shared/soc-columns";
import type { LocalizeFunction } from "../../../localize/localize";
import type {
    EntityActualSegment,
    EntityScheduleAction,
    EntityScheduleBlock,
    EntityScheduleDay,
    EntityScheduleRange,
} from "../model/entity-day-schedule-model";
import {
    formatLaneRunHours,
    formatLaneRunRange,
    resolveLaneRunPresentation,
    type EntityDayBandLane,
} from "../model/entity-lane-source";
import type { ScheduleApplianceProjectionBadge } from "../model/schedule-appliance-projection";
import { getScheduleApplianceProjectionBadgeLabel } from "../model/schedule-appliance-projection-presentation";
import { areEntityScheduleActionsEqual } from "../model/entity-day-schedule-model";
import {
    formatScheduleSpanTime,
    formatScheduleTime,
    formatScheduleWeekday,
    getScheduleLocalDayStartMs,
    getScheduleLocalTimeParts,
    getScheduleNextLocalDayStartMs,
    resolveScheduleSpanClock,
    type ScheduleSpanClock,
} from "../model/schedule-time";
import type { SlotForecastPoint } from "../model/slot-forecast-model";
import { schedulingSharedStyles } from "../styles/scheduling-shared-styles";
import { SLOT_GRID_LINE_OPACITY, slotGridTicks, type SlotGridTick } from "../../slot-gridlines";
import { hourAnchorOffset, selectLabelledColumns } from "../../strip-value-labels";
import "../../optimizer/helman-optimizer-edit-dialog";
import { NARROW_VIEWPORT_PX } from "../../viewport";
import {
    getLaneAutomationCoverage,
    getSharedAutomationCoverage,
    type AutomationCoverageIndex,
} from "../../optimizer/automation-coverage";

const MINUTE_MS = 60_000;
/** An hour label this close to an edge is pulled inside it rather than centred. */
const AXIS_EDGE_PERCENT = 0.5;
/** Half the room the drag readout needs, so it can be kept inside the track. */
const DRAG_READOUT_HALF_WIDTH_PX = 58;
/** The same, when its times carry their weekday too. */
const DRAG_READOUT_HALF_WIDTH_DAYS_PX = 80;
/** A bar this short still has to be visible, or a small value reads as none. */
const MIN_BAR_PCT = 8;
/** A press that travels less than this is a tap, not a drag. */
const TAP_SLOP_PX = 5;
/** Room the "now 10:20" label takes at the axis's left edge; hours inside it are skipped. */
const NOW_LABEL_CLEARANCE_PX = 84;
/** Room the pan hint takes at the axis's right edge. */
const PAN_HINT_CLEARANCE_PX = 28;
/** A generous character of the free-track hint, and what its box adds around the text. */
const GAP_HINT_CHAR_WIDTH_PX = 6.5;
const GAP_HINT_PADDING_PX = 24;
/** A pause in the wheel this long ends one scroll, so the next starts from the window again. */
const WHEEL_IDLE_MS = 250;
/** Segments narrower than this are move-only: two edge handles would not fit. */
const MIN_RESIZABLE_WIDTH_PX = 34;
/** Wide enough for the projected energy to carry its unit as well as its value. */
const MIN_UNIT_LABEL_WIDTH_PX = 62;
/** Below this a run is icon-only: a clipped number is worse than no number. */
const MIN_FIGURE_WIDTH_PX = 38;
/** A charging run this wide can say where it leaves the vehicle. */
const MIN_SOC_END_WIDTH_PX = 44;
/** And this wide, where it found it as well. */
const MIN_SOC_BOTH_WIDTH_PX = 96;
/** Room the two levels take at a run's edges, which the centre figure gives up. */
const SOC_ENDPOINT_ALLOWANCE_PX = 52;
/**
 * Room a forecast slot's number needs before its neighbour gets one too.
 *
 * Half a day of slots on a phone leaves single digits of room each, and a
 * clipped "12" that reads as "1" is worse than nothing -- so below this the row
 * labels every second or third slot instead of every one. The hovered slot gets
 * its number back regardless, which is the case where the user is actually
 * asking.
 */
const MIN_SLOT_VALUE_WIDTH_PX = 17;

/**
 * Where a forecast row's number sits: how far up the plot its bar reaches, and
 * which end of the bar the number goes on.
 *
 * A percentage of the plot rather than pixels, because that is what the bars
 * themselves are sized in -- the two have to move together or the number drifts
 * off its column at some row height nobody tested.
 */
interface SlotValueAnchor {
    /** The bar's end, as a percentage of the plot measured from its bottom. */
    pct: number;
    /** True for a bar that hangs below the zero line, whose number goes under it. */
    below?: boolean;
}

export type { EntityDayBandLane, EntityScheduleRange };

export interface EntityDayBandBlockSelectDetail {
    laneKey: string;
    blockKey: string;
}

export interface EntityDayBandGapSelectDetail {
    laneKey: string;
    startMs: number;
    /** Where the free stretch ends, so the new block stops short of it. */
    limitMs: number;
}

export interface EntityDayBandLaneSelectDetail {
    laneKey: string;
}

export const SHOW_CONTROLLABLE_DETAIL_EVENT = "show-controllable-detail";

export interface ShowControllableDetailDetail {
    controllableId: string;
    entityId: string;
}

/** Which slot of which lane was pressed, on a band drawing the slot grid. */
export interface EntityDayBandSlotSelectDetail {
    laneKey: string;
    slotId: string;
}

export interface EntityDayBandRangeChangeDetail {
    startMs: number;
    endMs: number;
}

/** A new manual range being painted across the selected lane. */
export interface EntityDayBandRangePaintDetail {
    laneKey: string;
    startMs: number;
    endMs: number;
    /**
     * The gesture's opening paint: the host starts a new block on it, and
     * every later one reshapes that block rather than starting another.
     */
    first: boolean;
}

/** The selected block was pressed again: the host lets go of it. */
export interface EntityDayBandDeselectDetail {
    laneKey: string;
}

/** Where the host should move the window to; the host clamps it. */
export interface EntityDayBandWindowChangeDetail {
    startMs: number;
}

/** A stretch of the day the host wants marked, and why. */
export interface EntityDayBandHighlight {
    startMs: number;
    endMs: number;
    kind: "selected" | "hover";
}

/** One line of a host-supplied time grid; `major` lines are the labelled ones. */
export interface EntityDayBandGridTick {
    atMs: number;
    major: boolean;
    /** A local midnight, dashed down through every row. */
    midnight?: boolean;
}

export interface EntityDayBandTimeHoverDetail {
    /** Where the pointer is on the time axis, or null when it has left. */
    atMs: number | null;
}

/**
 * Every genuine pointer move over the band, with its viewport position --
 * unlike `entity-day-band-time-hover`, which a host uses to move a shared
 * highlight and so only fires when the time itself changes, a host drawing
 * something that follows the cursor (a popup) needs every move, even a purely
 * vertical one where the time under the pointer stayed the same.
 */
export interface EntityDayBandPointerMoveDetail {
    atMs: number | null;
    clientX: number;
    clientY: number;
}

/** The edges and the middle reshape a manual block; "paint" lays down a new one. */
type DragMode = "start" | "end" | "move" | "paint";

interface DragSession {
    laneKey: string;
    mode: DragMode;
    /** The pressed block, or null for a press on the free track. */
    block: EntityScheduleBlock | null;
    /** The pressed free stretch, or null for a press on a block. */
    gap: EntityScheduleRange | null;
    /** The block's range when the drag began, or the pressed slot when painting. */
    originStartMs: number;
    originEndMs: number;
    grabMs: number;
    /** How far the range may travel: the editable boundary and the last slot's end. */
    minMs: number;
    maxMs: number;
    trackRect: DOMRect;
    pointerId: number;
    /** Where the press landed, to tell a tap from a drag. */
    pressX: number;
    pressY: number;
    /** The pointer has travelled far enough for this to be a drag. */
    started: boolean;
}

/** A drag that moves the window rather than anything on it. */
interface PanSession {
    /** The pointer doing it, or null for two fingers, which pan by their midpoint. */
    pointerId: number | null;
    anchorX: number;
    anchorStartMs: number;
    msPerPx: number;
}

/**
 * One day of every controllable entity's schedule, as a stack of clock-time
 * tracks over a shared battery/solar/price chart.
 *
 * All the entities share one time axis on purpose: the question this editor
 * answers is *when*, and "when" is only answerable against the forecast and
 * against what everything else in the house is already doing. One lane is the
 * selected one -- it is the only one the block list and the editor below are
 * about -- and the rest are muted so the stack still reads as context rather
 * than as seven equal things.
 *
 * On the selected lane a manual block's edges resize it and its middle moves
 * it, while a drag across an automation block or the free track paints a new
 * manual range. Manual always wins, so none of these stop at a neighbour: what
 * they cover is replaced, and the host decides what that means for the draft.
 * Automation blocks are context and are never dragged themselves.
 *
 * It also serves as a read-only readout wherever else the day is worth showing.
 * In that mode it authors nothing and answers nothing: it reports which run was
 * pressed and where the pointer is, and the host decides what those mean. The
 * geometry bends to fit -- the tracks can span a slice of the day rather than
 * all of it, drop the forecast rows and the axis, and carry their names inside
 * themselves -- because a band next to somebody else's chart has to share that
 * chart's axis to be worth putting there.
 */
@customElement("scheduling-entity-day-band")
export class SchedulingEntityDayBand extends LitElement {
    static styles = [
        helmanColorVars,
        schedulingSharedStyles,
        css`
            .band {
                display: grid;
                grid-template-columns: 1fr;
                align-items: center;
                gap: 2px 8px;
                touch-action: pan-y;
            }

            /* A host aligning the tracks to its own chart inset them to that
               chart's plot area, leaving the axis gutters bare on both sides.
               The tracks take the insets; the lane does not, so the name inside
               it can start at the host's own left edge -- a name is not a time,
               and on a narrow screen the gutter is the only room it has. */
            .band .track,
            .band .context-row,
            .band.label-column .axis {
                margin-left: var(--entity-day-band-track-inset-start, 0px);
                margin-right: var(--entity-day-band-track-inset-end, 0px);
            }

            /* A label column is that same start inset, taken by the band for
               its own names: every track, chart row and the axis start after
               it, so nothing schedulable is drawn under a name. */
            .band.label-column {
                --entity-day-band-track-inset-start: min(160px, 30%);
            }

            @media (max-width: ${unsafeCSS(NARROW_VIEWPORT_PX - 1)}px) {
                .band.label-column {
                    --entity-day-band-track-inset-start: 110px;
                }

                .band.label-column .lane-total {
                    display: none;
                }
            }

            .band .lane,
            .band .context-cell {
                display: block;
                position: relative;
            }

            /* The live badge stands in for that icon, so it has to be boxed to
               the same size -- left to itself it sizes for an entity row and
               would set the lane's height. */
            .track-label state-badge {
                flex: 0 0 auto;
                width: 18px;
                height: 18px;
                line-height: 18px;
                cursor: pointer;
            }

            .lane.unavailable state-badge {
                opacity: 0.6;
            }

            /* Whether a lane is on autopilot, next to the icon that says which
               lane it is. Boxed to the entity icon's size for the same reason
               the live badge is: a lane's height is set by its label row.

               The palette is the authorship palette the action chips already
               use, because it is the same distinction -- automation against the
               user's own hand -- and two colour vocabularies for one question
               would be one to unlearn. */
            .automation-badge {
                display: inline-flex;
                align-items: center;
                justify-content: center;
                flex: 0 0 auto;
                width: 18px;
                height: 18px;
                padding: 0;
                border: none;
                border-radius: 4px;
                background: none;
                color: var(--automation-badge-color);
                --mdc-icon-size: 14px;
            }

            .automation-badge.active {
                --automation-badge-color: var(--schedule-authorship-automation-color, #2563eb);
            }

            .automation-badge.disabled_only {
                --automation-badge-color: var(--schedule-authorship-mixed-color, #ea7a18);
            }

            .automation-badge.none {
                --automation-badge-color: var(--schedule-authorship-user-color, #c49012);
            }

            /* Only the pressable one takes the pointer: on a manual lane the
               badge says something and does nothing, and the run underneath
               must stay what a press in the track finds. */
            button.automation-badge {
                cursor: pointer;
                pointer-events: auto;
            }

            button.automation-badge:hover {
                background: color-mix(in srgb, var(--automation-badge-color) 18%, transparent);
            }

            .lane-name {
                flex: 1 1 auto;
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
            }

            .lane-total {
                flex: 0 0 auto;
                font-size: 0.66rem;
                font-variant-numeric: tabular-nums;
                opacity: 0.75;
            }

            .lane.unavailable .lane-name {
                font-style: italic;
            }

            /* Tall enough for a row of numbers above the bars: the columns are
               read for what they say as often as for their shape, and a value
               nobody can read is a tooltip nobody hovers. */
            .context-row {
                position: relative;
                height: 30px;
                border-radius: 4px;
                background: var(--secondary-background-color);
                overflow: hidden;
                cursor: default;
            }

            /* Price gets more room: it is drawn around a zero line, so each
               half only has half the height to work with -- and both halves
               carry numbers, at the top and at the bottom. */
            .context-row.price {
                height: 38px;
            }

            /* The bars stop short of the row's top edge by exactly one label's
               height. Each number sits on top of its own column, so the tallest
               column in the row needs somewhere for its number to go -- and
               giving every row the same reserve keeps the full-height case from
               being the one that clips. */
            .context-row .plot {
                position: absolute;
                left: 0;
                right: 0;
                top: 11px;
                bottom: 0;
            }

            .context-bar {
                position: absolute;
            }

            /* One slot's reading, riding on top of the column it belongs to --
               the way the solar inspector's strips write theirs. A number level
               with its own bar says the shape and the value in one glance,
               where a number in a row along the top makes the eye travel down
               to find which column it belongs to.
               Centred on the column and clipped to it, so a number never claims
               a neighbour's minutes. Inert: the hit layer above it is what
               answers the pointer, and the whole strip is a readout.
               The offset that puts it there comes from the bar's own height and
               is set inline. */
            .slot-value {
                position: absolute;
                height: 11px;
                display: flex;
                align-items: center;
                justify-content: center;
                overflow: hidden;
                color: var(--secondary-text-color);
                font-size: 8.5px;
                line-height: 11px;
                font-variant-numeric: tabular-nums;
                white-space: nowrap;
                pointer-events: none;
            }

            /* The slot being asked about says its number in the row's own ink,
               which is also what makes a number that did not fit legible when it
               is drawn anyway. */
            .slot-value.hovered {
                z-index: 2;
                overflow: visible;
                color: var(--primary-text-color);
                font-weight: 600;
            }

            .context-bar.solar {
                bottom: 0;
                background: color-mix(in srgb, var(--helman-solar) 65%, transparent);
            }

            /* Positive prices grow up from the zero line, negative ones hang
               below it, each half scaled to its own extreme -- a -0.2 next to a
               +4.6 has to be as visible as the day's worst hour, because it is
               the hour the user is looking for. */
            .zero-line {
                position: absolute;
                left: 0;
                right: 0;
                top: 50%;
                border-top: 1px dashed color-mix(in srgb, var(--primary-text-color) 22%, transparent);
            }

            .context-bar.price-positive {
                bottom: 50%;
                background: color-mix(in srgb, var(--helman-price-positive) 70%, transparent);
            }

            .context-bar.price-negative {
                top: 50%;
                background: color-mix(in srgb, var(--helman-price-negative) 78%, transparent);
            }

            /* One slot of the chart, as a target and nothing else: the hairlines
               that tie a column to the run under it are the time grid, drawn on
               this row and on every other by the same ticks. */
            .slot-hit {
                position: absolute;
                top: 0;
                bottom: 0;
                z-index: 1;
            }

            /* Same wash as the lanes give the slot under the pointer: one slice
               of time lights up everywhere it is drawn, which is the whole
               reason the rows share an axis. */
            .slot-hit.co-hovered {
                background: color-mix(in srgb, var(--primary-color) 12%, transparent);
            }

            .slot-hit.hovered {
                background: color-mix(in srgb, var(--primary-color) 22%, transparent);
            }

            /* One slot of the day, as a target. The hairline that says where it
               begins belongs to the time grid, which rules every row alike;
               what is left here is the hit area and the marks on it. Over the
               runs, because where the slot is what a press means, the run is
               what is being asked about. */
            .slot-pick {
                position: absolute;
                top: 0;
                bottom: 0;
                /* Above the runs and the ramp, below the in-track lane name --
                   which is the one thing here that is still worth pressing for
                   its own sake. */
                z-index: 1;
                /* Held open for the selected slot, which does draw its own edge:
                   a border appearing only when a slot is picked would shift the
                   wash beside it by a pixel. */
                border-left: 1px solid transparent;
                /* Nothing to press while the band is being authored: the track
                   is a drag surface there, and a layer of targets over every run
                   would swallow the grabs the blocks are drawn to invite. */
                pointer-events: none;
            }

            .slot-pick.pickable {
                pointer-events: auto;
                cursor: pointer;
            }

            /* The slot under the pointer, and the same slot in every other lane.
               The row being pointed at is the darker of the two: the pointer is
               on one appliance's hour, and the rest are what that hour costs
               everywhere else. */
            .slot-pick.hovered {
                background: color-mix(in srgb, var(--primary-color) 22%, transparent);
            }

            .slot-pick.co-hovered {
                background: color-mix(in srgb, var(--primary-color) 12%, transparent);
            }

            /* The answered slot stays marked once the pointer has moved on --
               otherwise the diagram below is about a slot nothing points to. */
            .slot-pick.selected {
                background: color-mix(in srgb, var(--primary-color) 22%, transparent);
                border-left-color: var(--primary-color);
                box-shadow: inset -1px 0 0 0 var(--primary-color);
            }

            /* Columns stand on the floor of the row; their colour is set
               per column, from the shared SoC palette. */
            .context-bar.soc {
                bottom: 0;
            }

            /* The lane rows are laid out by the grid, so the row wrapper only
               exists to carry the selected/muted state down to both cells. */
            .lane {
                display: contents;
            }

            /* Slimmer where the host is stacking rows between charts, taller
               where the track is the control surface and has to be grabbable. */
            /* Framed with an outline rather than a border, because everything
               on the track is placed as a percentage of it: a border would take
               its pixel out of that span on each side, so a run -- and the now
               marker -- would drift from the same minute on a host's chart by
               up to a pixel and a half towards the end of the day. */
            .track {
                position: relative;
                height: var(--entity-day-band-track-height, 30px);
                outline: 1px solid var(--divider-color);
                outline-offset: -1px;
                border-radius: 6px;
                background: var(--card-background-color);
                overflow: hidden;
            }

            /* The lane's name floating at the head of its own track. Inert, so
               the run underneath is still what the pointer finds; the gradient
               is what keeps the name readable when there is one. */
            .track-label {
                position: absolute;
                top: 0;
                bottom: 0;
                left: 0;
                z-index: 3;
                display: flex;
                align-items: center;
                gap: 4px;
                max-width: calc(min(45%, 180px) + var(--entity-day-band-track-inset-start, 0px));
                padding: 0 14px 0 5px;
                background: linear-gradient(
                    to right,
                    var(--card-background-color) 0%,
                    color-mix(in srgb, var(--card-background-color) 85%, transparent) 70%,
                    transparent 100%
                );
                color: var(--primary-text-color);
                font-size: 0.68rem;
                pointer-events: none;
            }

            .track-label ha-icon {
                flex: 0 0 auto;
                --mdc-icon-size: 13px;
            }

            /* The label itself takes no pointer events so the runs under it stay
               the thing being pointed at; the badge is the one exception, because
               it is a control of its own. */
            .track-label state-badge {
                --mdc-icon-size: 13px;
                pointer-events: auto;
            }

            .track-label .automation-badge {
                width: 16px;
                height: 16px;
                --mdc-icon-size: 13px;
            }

            /* The lane under edit, said the same way the label column said it. */
            .lane.selected .track-label {
                font-weight: 600;
            }

            .lane.unavailable .track-label .lane-name {
                font-style: italic;
            }

            /* A chart row's name sits on the row's own colour, and reads as a
               caption rather than as a thing on the chart. */
            .context-cell .track-label {
                left: var(--entity-day-band-track-inset-start, 0px);
                border-radius: 4px 0 0 4px;
                letter-spacing: 0.04em;
                text-transform: uppercase;
                color: var(--secondary-text-color);
                font-size: 0.58rem;
                background: linear-gradient(
                    to right,
                    var(--secondary-background-color) 0%,
                    color-mix(in srgb, var(--secondary-background-color) 85%, transparent) 70%,
                    transparent 100%
                );
            }

            /* In a label column the name is a cell of its own rather than an
               overlay: nothing under it to keep readable, so no gradient, and
               nothing under it to reach, so it takes the pointer itself. */
            .band.label-column .track-label {
                left: 0;
                box-sizing: border-box;
                width: var(--entity-day-band-track-inset-start);
                max-width: none;
                padding: 0 6px 0 2px;
                overflow: hidden;
                background: none;
                pointer-events: auto;
            }

            /* A narrow container can still crowd the name out, so the total
               gives way first; on a phone it is hidden altogether. */
            .band.label-column .lane-total {
                flex-shrink: 1;
                min-width: 0;
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
            }

            /* Icon and name as one press: the whole name opens what the icon
               opens. Never narrower than the icon and a few letters of the
               name, which is what makes a stack of lanes readable. */
            .lane-label {
                display: flex;
                flex: 1 1 auto;
                align-items: center;
                gap: 4px;
                min-width: 44px;
                padding: 0;
                border: 0;
                background: none;
                color: inherit;
                font: inherit;
                text-align: start;
                cursor: pointer;
            }

            /* One line of the time grid, ruled across every row alike: the
               lanes, the forecast charts, and -- when a host is stacking the
               band under charts of its own -- those. The lines that carry an
               hour are drawn stronger, which is what keeps the coarse scale
               readable once there is a line every quarter hour; the weights
               come from the shared grid module, so a line means the same thing
               here as on the inspector's charts. */
            .time-grid-line {
                position: absolute;
                top: 0;
                bottom: 0;
                width: 0;
                border-left: 1px solid var(--divider-color);
                pointer-events: none;
            }

            /* A local midnight, dashed down through every row so a run that
               crosses it is seen to. */
            .time-grid-line.midnight {
                border-left: 1px dashed color-mix(in srgb, var(--primary-text-color) 70%, transparent);
            }

            /* A stretch of time the host is asking about, in the colours the
               rest of the surface uses for the same two questions. */
            .time-highlight {
                position: absolute;
                top: 0;
                bottom: 0;
                border-radius: 4px;
                pointer-events: none;
            }

            .time-highlight.selected {
                background: color-mix(in srgb, var(--helman-grid-import) 13%, transparent);
                box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--helman-grid-import) 50%, transparent);
            }

            .time-highlight.hover {
                background: color-mix(in srgb, var(--helman-selection) 14%, transparent);
                box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--helman-selection) 55%, transparent);
            }

            /* Muting the unselected lanes is what makes the selected one a
               foreground: they stay legible as context, but they do not compete
               with the row the editor below is about. With nothing selected
               there is no foreground to protect, so the day reads at full
               strength as the plan for the whole house. */
            .band.has-selection .lane:not(.selected) .track {
                opacity: 0.45;
            }

            .band.has-selection .lane:not(.selected) .track:hover {
                opacity: 0.75;
            }

            .lane.selected .track {
                border-color: color-mix(in srgb, var(--primary-color) 55%, var(--divider-color));
                box-shadow: 0 0 0 1px color-mix(in srgb, var(--primary-color) 30%, transparent);
            }

            /* A lane being authored: the selected one is the control surface
               and gets the room a press needs, alone or among others; the
               others shrink to context. Pressing one of them selects it. */
            .band.stack .lane.selected .track {
                height: 44px;
            }

            .band.stack .lane:not(.selected) .track {
                height: 26px;
                cursor: pointer;
            }

            /* A saved manual stretch the draft gives back: nothing is planned
               there until the automation re-plans it after Save. Dashed in the
               automation colour, the legend in the dialog footer says so. */
            .freed {
                position: absolute;
                top: 2px;
                bottom: 2px;
                box-sizing: border-box;
                border: 1px dashed var(--schedule-authorship-automation-color, #2563eb);
                border-radius: 4px;
                background: color-mix(in srgb, var(--schedule-authorship-automation-color, #2563eb) 8%, transparent);
                pointer-events: none;
            }

            .gap,
            .segment {
                position: absolute;
                top: 0;
                bottom: 0;
                padding: 0;
                border: none;
                font: inherit;
            }

            .gap {
                background: none;
                cursor: copy;
            }

            /* On the selected lane a drag across free track paints, so the
               browser must not take it for a scroll. */
            .lane.selected .gap {
                touch-action: none;
            }

            .gap:hover,
            .gap:focus-visible {
                background: color-mix(in srgb, var(--primary-color) 8%, transparent);
            }

            /* What a press here does, over the grid lines and out of the
               pointer's way: the gap under it is what gets pressed. */
            .gap-hint {
                position: absolute;
                top: 50%;
                left: 50%;
                z-index: 1;
                padding: 3px 10px;
                border: 1px dashed color-mix(in srgb, var(--primary-text-color) 45%, transparent);
                border-radius: 8px;
                background: var(--card-background-color);
                color: var(--secondary-text-color);
                font-size: 0.8rem;
                line-height: 1.3;
                white-space: nowrap;
                transform: translate(-50%, -50%);
                pointer-events: none;
            }

            .segment {
                display: flex;
                align-items: center;
                justify-content: center;
                border-left: 1px solid color-mix(in srgb, var(--card-background-color) 60%, transparent);
                border-right: 1px solid color-mix(in srgb, var(--card-background-color) 60%, transparent);
                background: color-mix(in srgb, var(--schedule-action-tone-accent, var(--primary-color)) 38%, transparent);
                color: var(--schedule-action-tone-color, var(--primary-text-color));
                cursor: grab;
                overflow: hidden;
                touch-action: none;
            }

            .segment.dragging {
                cursor: grabbing;
            }

            /* Read-only context: a drag across it paints a new manual range. */
            .segment.authorship-automation {
                cursor: copy;
            }

            /* What the run still has left to draw, beside its own icon. It is
               dropped rather than shrunk when the run is too narrow to hold it
               -- the hover title carries the figure either way, and a clipped
               "1." is a worse answer than none. */
            .segment-figure {
                flex: 0 1 auto;
                margin-left: 3px;
                overflow: hidden;
                font-size: 0.62rem;
                font-variant-numeric: tabular-nums;
                line-height: 1;
                white-space: nowrap;
                opacity: 0.9;
            }

            /* The vehicle's projected charge, under everything the lane plans.
               Bottom-anchored columns rather than a line: the track is 16px in
               the inspector, and a 1px path across it is not a shape anybody
               can read. Inert -- the runs above it are what gets pointed at. */
            .soc-ramp {
                position: absolute;
                bottom: 0;
                z-index: 0;
                background: color-mix(in srgb, var(--helman-charge) 22%, transparent);
                pointer-events: none;
            }

            /* The levels either side of a charging run, on the run's own edges.
               Inert, so the run underneath is still what gets pressed. */
            .soc-endpoint {
                position: absolute;
                top: 50%;
                transform: translateY(-50%);
                font-size: 0.58rem;
                font-variant-numeric: tabular-nums;
                line-height: 1;
                white-space: nowrap;
                opacity: 0.85;
                pointer-events: none;
            }

            .soc-endpoint.start {
                left: 3px;
            }

            .soc-endpoint.end {
                right: 3px;
            }

            /* Nothing here can be taken hold of, but everything can be asked
               about: a press hands the run to the host. */
            .band.readonly .segment {
                cursor: pointer;
            }

            /* Who put the run here, in the colours the rest of the card uses
               for it: a bar under the whole segment, so the answer is legible
               on a 30px track without competing with the tone that says what
               the run does. The bar carries authorship alone -- the fill is
               left free to say something else. */
            .segment.authorship-user {
                --schedule-authorship-color: var(--schedule-authorship-user-color, #c49012);
            }

            .segment.authorship-automation {
                --schedule-authorship-color: var(--schedule-authorship-automation-color, #2563eb);
            }

            .segment {
                box-shadow: inset 0 -3px 0 var(--schedule-authorship-color, transparent);
            }

            /* Candidate: planned, but its execution condition is not currently
               met, so nothing will run unless that changes. Hatched rather
               than merely faded -- a 30px track has no room for a dashed
               outline, and "provisional" has to survive being 20px wide. The
               chips in the list use dashed + muted for the same fact. */
            .segment.candidate {
                background:
                    repeating-linear-gradient(
                        135deg,
                        color-mix(in srgb, var(--schedule-action-tone-accent, var(--primary-color)) 34%, transparent) 0 6px,
                        color-mix(in srgb, var(--schedule-action-tone-accent, var(--primary-color)) 16%, transparent) 6px 12px
                    );
            }

            .segment.dirty {
                outline: 2px solid var(--schedule-authorship-user-color, #c49012);
                outline-offset: -2px;
            }

            /* The selected block. */
            .segment.editing {
                z-index: 2;
                outline: 2px solid var(--primary-color);
                outline-offset: -2px;
                box-shadow:
                    inset 0 -3px 0 var(--schedule-authorship-color, transparent),
                    0 0 0 1px color-mix(in srgb, var(--primary-color) 40%, transparent);
            }

            .segment.past {
                opacity: 0.45;
                cursor: pointer;
            }

            /* What already happened: flat and quiet. No stripes and no
               authorship bar -- nobody "set" the past, it simply is -- and
               nothing to drag. It does keep its hit area, because a run you
               cannot point at cannot tell you what it was; pressing it selects
               its lane, exactly as the bare track does. */
            .segment.actual {
                background: color-mix(in srgb, var(--schedule-action-tone-accent, var(--primary-color)) 22%, transparent);
                box-shadow: none;
                opacity: 0.85;
                cursor: pointer;
            }

            .segment.actual ha-icon {
                opacity: 0.6;
            }

            /* The moment the setting changed, on a seam that would otherwise be
               invisible. Drawn from the text colour so it reads as a cut in
               both themes rather than as a black line that only suits one. */
            .segment.changed::before {
                content: "";
                position: absolute;
                top: 0;
                bottom: 0;
                left: 0;
                width: 2px;
                background: color-mix(in srgb, var(--primary-text-color) 65%, transparent);
            }

            .segment ha-icon {
                --mdc-icon-size: 14px;
                pointer-events: none;
            }

            /* What the drag is currently set to, over the edge being pulled.
               Above everything the track draws, including the block under it:
               it is the answer to the question the drag is asking, and it lasts
               only as long as the button is held. */
            .drag-readout {
                position: absolute;
                top: 50%;
                z-index: 4;
                display: flex;
                align-items: baseline;
                gap: 4px;
                padding: 1px 6px;
                border-radius: 5px;
                background: var(--card-background-color);
                box-shadow:
                    0 0 0 1px color-mix(in srgb, var(--primary-color) 45%, transparent),
                    0 2px 6px rgba(0, 0, 0, 0.28);
                color: var(--primary-text-color);
                font-size: 0.66rem;
                font-variant-numeric: tabular-nums;
                line-height: 1.35;
                white-space: nowrap;
                transform: translate(-50%, -50%);
                pointer-events: none;
            }

            /* The two times are what is being set; how long that leaves the run
               is a consequence, and reads as one. */
            .drag-readout-duration {
                color: var(--secondary-text-color);
                font-size: 0.6rem;
            }

            .handle {
                position: absolute;
                top: 0;
                bottom: 0;
                width: 8px;
                cursor: ew-resize;
                touch-action: none;
            }

            .handle::after {
                content: "";
                position: absolute;
                top: 20%;
                bottom: 20%;
                left: 3px;
                width: 2px;
                border-radius: 1px;
                background: color-mix(in srgb, var(--primary-text-color) 34%, transparent);
            }

            .handle.start {
                left: 0;
            }

            .handle.end {
                right: 0;
            }

            /* The hours already lived through, washed out the same way on every
               row of the day: the forecast behind the now-line is history just
               as much as the runs are, and reading one as live and the other as
               past is what made the two halves of the band feel unrelated. */
            .past-overlay {
                position: absolute;
                top: 0;
                bottom: 0;
                left: 0;
                background: color-mix(in srgb, var(--primary-text-color) 8%, transparent);
                pointer-events: none;
            }

            /* A chart sits on the grey row rather than on the card, so a dark
               wash over it does nothing. It is veiled in the row's own colour
               instead -- the bars fade towards the background they stand on,
               which is the same "this is behind us" the tracks get, said in the
               colour that works here. */
            .context-row .past-overlay {
                border-radius: 4px 0 0 4px;
                background: color-mix(in srgb, var(--secondary-background-color) 62%, transparent);
            }

            /* Centred on the moment, not started at it: left alone put the
               whole 2px body to the right of the time it marks, which is a
               visible drift against a host's charts drawing the same minute. */
            .now-marker {
                position: absolute;
                top: -2px;
                bottom: -2px;
                width: 2px;
                transform: translateX(-50%);
                background: var(--primary-color);
                pointer-events: none;
            }

            .axis {
                position: relative;
                height: 14px;
            }

            /* A window that moves: its axis is the handle to move it by, so it
               reads as a strip of its own rather than as loose numbers. */
            .band.pannable .axis {
                height: 18px;
                border-radius: 4px;
                background: var(--secondary-background-color);
                cursor: grab;
                touch-action: none;
                user-select: none;
            }

            .band.pannable .axis-tick {
                top: 2px;
            }

            .band.pannable .axis-tick.edge-start {
                padding-left: 4px;
            }

            /* Where a new day begins, named rather than numbered. */
            .axis-tick.midnight {
                color: var(--primary-text-color);
                font-weight: 700;
            }

            /* The window opening at now says so at its left edge. */
            .axis-tick.axis-now {
                color: var(--error-color, #db4437);
                font-weight: 700;
                white-space: nowrap;
            }

            .axis-pan-hint {
                position: absolute;
                top: 1px;
                right: 4px;
                color: var(--secondary-text-color);
                font-size: 0.75rem;
                pointer-events: none;
            }

            .axis-tick {
                position: absolute;
                top: 0;
                color: var(--secondary-text-color);
                font-size: 0.65rem;
                transform: translateX(-50%);
            }

            /* An hour sitting on an edge of the window is pulled inside it: a
               label centred on the day's first minute would hang half off the
               card, and one on its last would push the row wider than the
               tracks it belongs to. */
            .axis-tick.edge-start {
                transform: none;
            }

            .axis-tick.edge-end {
                transform: translateX(-100%);
            }
        `,
    ];

    /**
     * Only the lane labels need it: with `hass` the icon beside a lane's name is
     * that entity's live state badge instead of a flat glyph. Without it the
     * band still draws in full, on the static icon the lane carries.
     */
    @property({ attribute: false }) public hass?: HomeAssistant;
    @property({ attribute: false }) public localize!: LocalizeFunction;
    @property({ attribute: false }) public day!: EntityScheduleDay;
    @property({ attribute: false }) public lanes: readonly EntityDayBandLane[] = [];
    @property({ attribute: false }) public forecastPoints: ReadonlyMap<string, SlotForecastPoint> = new Map();
    /** The selected block's range on the selected lane, highlighted; pressing it again lets go. */
    @property({ attribute: false }) public editingRange: EntityScheduleRange | null = null;
    /** The lane the editor below is about. */
    @property({ type: String }) public selectedLaneKey: string | null = null;
    @property({ type: Number }) public nowMs = Date.now();
    /** How the price is denominated, for the chart's own tooltips. */
    @property({ type: String }) public priceUnit: string | null = null;
    @property({ type: String }) public locale = "cs";
    @property({ type: String }) public timeZone = "UTC";
    /**
     * Nothing here can be authored: no gaps to press, no handles, no drags.
     *
     * The runs stay live targets, though. A read-only band is still the
     * quickest way to say "that one" -- it just hands the question to whoever
     * is hosting it rather than answering it in place.
     */
    @property({ type: Boolean }) public readonly = false;
    /**
     * The slice of the day the tracks span, when the host is aligning them to
     * something else. Defaults to the whole day.
     *
     * A host that crops its charts to daylight has to crop the band the same
     * way or the two stop being the same axis, which is the only reason to put
     * them next to each other.
     */
    @property({ type: Number }) public windowStartMs: number | null = null;
    @property({ type: Number }) public windowEndMs: number | null = null;
    /** Draw the battery/solar/price rows, or leave the context to the host. */
    @property({ type: Boolean }) public showForecastRows = true;
    /** Draw the hour ticks, or leave the axis to the host's own chart. */
    @property({ type: Boolean }) public showAxis = true;
    /**
     * Name each lane in its track: its state, its automation, its name and
     * its run total.
     *
     * A host about one device has already said which one it is; there the
     * label only covers the runs it is showing.
     */
    @property({ type: Boolean }) public showLaneLabel = true;
    /**
     * Where a lane says its name: in a column beside the tracks, or inside the
     * track itself.
     *
     * In-track labels are what a host with no room for a label column gets --
     * giving one up is what lets the tracks line up with a chart above.
     */
    @property({ type: Boolean }) public labelColumn = false;
    /**
     * Draw the day's own slots on every lane and every forecast row.
     *
     * The unit the schedule stores, made visible: a hairline where a slot
     * begins, and the slot under the pointer washed everywhere it is drawn.
     * Reading a plan means asking what a run costs, and the answer is in a row
     * three tracks away -- so the whole stack lights the same slice of time,
     * which is the only reason it shares one axis.
     *
     * The lines come from `day.slots` rather than from a fixed half hour, and
     * thin out where a slot is too narrow to rule -- the same grid, and the same
     * rules for it, that the inspector's charts are drawn on. The cells stay one
     * per slot regardless: the slot ids are what an answer is keyed by, so a
     * cell that is not a slot is a cell nothing can be looked up for.
     */
    @property({ type: Boolean }) public slotGrid = false;
    /**
     * Let a press on the grid name the slot it landed on.
     *
     * Separate from drawing the grid, because a band being authored draws it
     * too: there the track is a drag surface, and a layer of slot targets over
     * every run would take the grabs the blocks exist to invite. A host asking
     * "why this slot" turns this on and gets the targets the runs cannot offer
     * -- the gap between two runs is not a time you can press, and a run spans
     * thirty of them.
     */
    @property({ type: Boolean }) public slotPicks = false;
    /**
     * The slot the host is showing an answer for, marked where it was pressed.
     *
     * A lane and a slot, unlike hover: hovering asks what the whole house is
     * doing at an hour, but the answer below is about one appliance at one
     * hour, and marking those minutes in every lane would say it was about all
     * of them.
     */
    @property({ attribute: false }) public selectedSlot: EntityDayBandSlotSelectDetail | null = null;
    /**
     * Stretches of the day to wash, whatever it is that makes them special.
     *
     * The band is told which times matter rather than working it out: what
     * counts as selected is the host's question, and the same mark serves a
     * chart's selected slot, a hovered hour, and -- eventually -- the block
     * under the pointer in the list beside it.
     */
    @property({ attribute: false }) public highlightRanges: readonly EntityDayBandHighlight[] = [];
    /**
     * The host's time grid, as instants to rule the tracks at.
     *
     * A host stacking the band under charts of its own passes its grid down,
     * because the grid belongs to whatever the band sits beneath: that host has
     * already chosen which lines carry an hour, and a band that picked its own
     * would rule the same day twice, differently. Empty is the standalone case,
     * where the band is that host and derives the very same ticks from
     * `day.slots` -- see `slotGrid`.
     */
    @property({ attribute: false }) public timeGridTicks: readonly EntityDayBandGridTick[] = [];
    /**
     * The window can be moved along the day: by dragging the axis, by dragging
     * with the secondary button or two fingers anywhere, or by a sideways
     * wheel. The band only says where to; the host owns the window and its
     * limits, and answers by handing a new `windowStartMs` back down.
     *
     * One finger and the primary button keep painting and moving blocks on a
     * lane -- those gestures are what the lanes are for.
     */
    @property({ type: Boolean }) public pannable = false;
    /**
     * The window opens at now, which its left edge then says. Told by the
     * host rather than read off the times: a window that merely starts at the
     * same instant -- a run that began a moment ago -- is not "now".
     */
    @property({ type: Boolean }) public windowAtNow = false;
    /** What pressing free track does, said in the selected lane's widest gap; null says nothing. */
    @property({ attribute: false }) public gapHint: string | null = null;

    @state() private _drag: DragSession | null = null;
    /**
     * The slot the pointer is over, taken from where it is on the time axis
     * rather than from what it is on top of.
     *
     * A slice of time, not a cell: the pointer is over one row, but the question
     * a hovered slot asks -- what else is happening then -- is answered by the
     * other rows, so all of them mark it.
     */
    @state() private _hoveredSlotId: string | null = null;
    /**
     * Which lane the pointer is actually in, when it is in one at all.
     *
     * The marked slot is the same everywhere; this is what makes one of them
     * the one being pointed at, and it is null over the forecast rows and over
     * the gaps between tracks.
     */
    @state() private _hoveredLaneKey: string | null = null;
    /**
     * Which lanes an automation drives, read from the config once per
     * connection.
     *
     * `null` until the first read lands, which the badge draws as nothing at
     * all: an unanswered question must not be shown as "no automation here".
     */
    @state() private _automationCoverage: AutomationCoverageIndex | null = null;
    /**
     * The automations a badge press asked to open, or null.
     *
     * The dialog is mounted from the band rather than from each host because
     * the badge is the band's control: the inspector's strip and the day
     * editor both draw this element, and a dialog per host would be the same
     * wiring written twice.
     */
    @state() private _automationEditIds: readonly string[] | null = null;
    /**
     * The track's width, measured after each update rather than while
     * rendering: reading it per segment forces a synchronous layout for every
     * block of every lane, and during a drag that happens at pointer rate.
     */
    @state() private _trackWidthPx = 0;
    /**
     * The day's own grid, and the grid every row is actually ruled by --
     * settled once at the head of each render and read from there by the rows,
     * the axis and the tracks.
     */
    private _ownTicks: readonly SlotGridTick[] = [];
    private _gridTicks: readonly EntityDayBandGridTick[] = [];
    /**
     * The local midnight the window opens on: the axis counts its minutes from
     * there, so its hours are clock hours whatever instant the window starts at.
     */
    private _axisOriginMs = 0;
    /**
     * Whether the day runs past a midnight, so its times say which day they
     * are on, and which midnight closes it.
     */
    private _spanClock: ScheduleSpanClock = { startMs: 0, closingMidnightMs: 0, crossesMidnight: false };
    /** The slots the window shows, which are all a forecast row draws. */
    private _windowSlots: EntityScheduleDay["slots"] = [];
    private _pan: PanSession | null = null;
    /** Touch pointers down on the band, and where each one is now. */
    private readonly _touches = new Map<number, number>();
    private _panListening = false;
    /** Where a run of wheel events has asked the window to go, raw. */
    private _wheelTargetMs: number | null = null;
    private _wheelIdleTimer: ReturnType<typeof setTimeout> | undefined;

    private readonly _handlePointerMove = (event: PointerEvent): void => {
        const drag = this._drag;
        if (drag === null || event.pointerId !== drag.pointerId) {
            return;
        }

        event.preventDefault();
        if (!drag.started) {
            if (Math.hypot(event.clientX - drag.pressX, event.clientY - drag.pressY) < TAP_SLOP_PX) {
                return;
            }

            this._drag = { ...drag, started: true };
            // Reshaping a block edits it, so a drag on one that was not
            // selected selects it first -- synchronously, so the host has a
            // session open before the first range arrives.
            if (drag.block !== null && drag.mode !== "paint" && !this._isEditing(drag.block)) {
                this._emitBlockSelect(drag.laneKey, drag.block);
            }
        }

        const pointerMs = this._readPointerMs(event, drag.trackRect);
        const first = drag.mode === "paint" && this._dragRange === null;
        const range = drag.mode === "paint"
            ? this._resolvePaintRange(drag, pointerMs)
            : this._resolveDragRange(drag, this._snapMs(pointerMs));
        // Ranges are snapped to whole slots, so most pointer moves land where
        // the last one did. Announcing those rebuilds the draft for nothing --
        // and the readout says the same two times either way.
        if (!first && range.startMs === this._dragRange?.startMs && range.endMs === this._dragRange.endMs) {
            return;
        }

        this._dragRange = range;
        if (drag.mode === "paint") {
            this.dispatchEvent(new CustomEvent<EntityDayBandRangePaintDetail>("entity-day-band-range-paint", {
                bubbles: true,
                composed: true,
                detail: { laneKey: drag.laneKey, ...range, first },
            }));
            return;
        }

        this.dispatchEvent(new CustomEvent<EntityDayBandRangeChangeDetail>("entity-day-band-range-change", {
            bubbles: true,
            composed: true,
            detail: range,
        }));
    };

    /**
     * Where the drag has got to, held here rather than read back off the block.
     *
     * The block being dragged is redrawn from the draft the host rebuilds, which
     * is a round trip; the readout has to say what the pointer is doing now.
     * It doubles as the "did anything change" guard, so the two can never
     * disagree about which range is current.
     */
    @state() private _dragRange: EntityScheduleRange | null = null;
    /** The last hover announced, so a pointer crossing rows says it once. */
    private _lastHoverMs: number | null = null;

    private readonly _handlePointerUp = (event: PointerEvent): void => {
        const drag = this._drag;
        if (drag !== null && event.pointerId !== drag.pointerId) {
            return;
        }

        this._endDrag();
        if (drag !== null && !drag.started && event.type === "pointerup") {
            this._handleTap(drag);
        }
    };

    /** The track currently under observation, kept for identity comparison. */
    private _observedTrack: Element | null = null;
    private _trackResizeObserver: ResizeObserver | null = null;

    /** Dropped on detach and re-taken on the next `hass`; see `_syncAutomationCoverage`. */
    private _unsubscribeAutomationCoverage: (() => void) | null = null;
    private _coverageHass: HomeAssistant | null = null;

    connectedCallback(): void {
        super.connectedCallback();
        // Re-attaching does not schedule an update, so the observer the
        // detach dropped has to be put back by hand.
        if (this.hasUpdated) {
            this._syncTrackResizeObserver();
        }
        this._syncAutomationCoverage();
    }

    disconnectedCallback(): void {
        super.disconnectedCallback();
        this._endDrag();
        this._pan = null;
        this._touches.clear();
        this._syncPanListeners();
        clearTimeout(this._wheelIdleTimer);
        this._wheelTargetMs = null;
        this._disconnectTrackResizeObserver();
        this._unsubscribeAutomationCoverage?.();
        this._unsubscribeAutomationCoverage = null;
        this._coverageHass = null;
    }

    protected willUpdate(changed: PropertyValues<this>): void {
        if (changed.has("hass")) {
            this._syncAutomationCoverage();
        }
    }

    /**
     * Follow the shared coverage source, and re-follow it when `hass` changes.
     *
     * Re-followed rather than left alone because `hass` is replaced wholesale
     * on every state update in Home Assistant, and only the connection behind
     * it is stable -- which is exactly what the shared source is keyed by, so
     * a resubscribe on a live connection costs nothing but the closure.
     */
    private _syncAutomationCoverage(): void {
        const hass = this.hass;
        if (!hass || !this.isConnected) {
            return;
        }
        if (this._coverageHass?.connection === hass.connection && this._unsubscribeAutomationCoverage) {
            return;
        }

        this._unsubscribeAutomationCoverage?.();
        this._coverageHass = hass;
        const source = getSharedAutomationCoverage(hass);
        this._automationCoverage = source.get();
        this._unsubscribeAutomationCoverage = source.subscribe((index) => {
            this._automationCoverage = index;
        });
    }

    updated(): void {
        // Only ever a tree walk. Measuring the track here instead -- straight
        // after Lit has written the DOM -- is a read-after-write, and the band
        // updates often enough that the forced reflow was the card's single
        // largest layout cost. The width now arrives from the observer, which
        // is delivered after layout has happened anyway.
        this._syncTrackResizeObserver();
    }

    private _syncTrackResizeObserver(): void {
        const laneKey = this.lanes[0]?.key ?? "";
        const track = this.renderRoot.querySelector(`.lane[data-lane="${laneKey}"] .track`);
        if (track === null) {
            this._disconnectTrackResizeObserver();
            this._trackWidthPx = 0;
            return;
        }

        if (track === this._observedTrack) {
            return;
        }

        this._disconnectTrackResizeObserver();
        this._observedTrack = track;
        this._trackResizeObserver = new ResizeObserver((entries) => {
            const entry = entries[entries.length - 1];
            if (entry === undefined) {
                return;
            }

            // `borderBoxSize` rather than `contentRect`: the track has an
            // outline today and so the two agree, but a border added later
            // would silently shrink the content box under every segment.
            const width = entry.borderBoxSize?.[0]?.inlineSize ?? entry.contentRect.width;
            this._trackWidthPx = width;
        });
        this._trackResizeObserver.observe(track);
    }

    private _disconnectTrackResizeObserver(): void {
        this._trackResizeObserver?.disconnect();
        this._trackResizeObserver = null;
        this._observedTrack = null;
    }

    render() {
        if (!this.day) {
            return nothing;
        }

        // The axis, the grid and the rows all read these, so they are settled
        // once here rather than per row.
        const windowStartMs = this._windowStartMs;
        const windowEndMs = this._windowEndMs;
        this._axisOriginMs = getScheduleLocalDayStartMs(windowStartMs, this.timeZone);
        // Measured to the last slot's end rather than to the day's own end: a
        // single day is shaped as 24 hours, which on a 23-hour daylight-saving
        // day runs past its real midnight.
        const lastSlotEndMs = this.day.slots[this.day.slots.length - 1]?.endMs ?? this.day.endMs;
        this._spanClock = resolveScheduleSpanClock(this.day.startMs, lastSlotEndMs, this.timeZone);
        this._windowSlots = this.day.slots.filter((slot) => slot.endMs > windowStartMs && slot.startMs < windowEndMs);
        // Once per render, not once per row: every row is ruled by the same
        // ticks, and deriving them per lane would be the same walk of the day
        // repeated seven times on every pointer move.
        const needsOwnTicks = this.showAxis || (this.slotGrid && this.timeGridTicks.length === 0);
        this._ownTicks = needsOwnTicks ? this._ownGridTicks() : [];
        this._gridTicks = this._resolveGridTicks();
        const hasSelection = this.lanes.some((lane) => lane.key === this.selectedLaneKey);
        const classes = [
            "band",
            hasSelection ? "has-selection" : "",
            hasSelection && !this.readonly ? "stack" : "",
            this.readonly ? "readonly" : "",
            this.pannable ? "pannable" : "",
            this.labelColumn ? "label-column" : "",
        ].filter((value) => value.length > 0).join(" ");
        return html`
            <div
                class=${classes}
                @mousemove=${this._handleTimeHover}
                @mouseleave=${() => { this._clearHoveredSlot(); this._emitTimeHover(null); }}
                @pointerdown=${{ handleEvent: this._handleBandPointerDownCapture, capture: true }}
                @contextmenu=${this._handleContextMenu}
                @wheel=${this._handleWheel}
            >
                ${this.showForecastRows ? html`
                    ${this._renderSolarRow()}
                    ${this._renderSocRow()}
                    ${this._renderPriceRow()}
                ` : nothing}
                <!-- The host's own row above the lanes; empty, it takes no grid row. -->
                <slot name="lane-header"></slot>
                ${this.lanes.map((lane) => this._renderLane(lane))}
                ${this.showAxis ? html`
                    <div
                        class="axis"
                        title=${this.pannable ? this.localize("scheduling.window.pan_hint") : nothing}
                        @pointerdown=${this._handleAxisPointerDown}
                    >
                        ${this._renderAxisTicks()}
                        ${this.pannable ? html`<span class="axis-pan-hint" aria-hidden="true">⟷</span>` : nothing}
                    </div>
                ` : nothing}
            </div>
            <!-- Outside the band, which is a grid: a dialog is not a row of it. -->
            ${this._renderAutomationEditDialog()}
        `;
    }

    /**
     * The day's own grid: a line per slot, hours labelled as densely as the
     * width allows.
     *
     * The slot length comes from the day rather than from a constant, because
     * the slots are what the schedule is kept in -- a grid on a fixed half hour
     * would rule a quarter-hourly day between its slots. Empty until the track
     * has been measured: how many lines and how many numbers fit is the one
     * thing that cannot be answered without a width.
     */
    private _ownGridTicks(): SlotGridTick[] {
        const slots = this.day?.slots ?? [];
        if (slots.length === 0 || this._trackWidthPx <= 0) {
            return [];
        }

        const originMs = this._axisOriginMs;
        return slotGridTicks({
            startMinutes: (this._windowStartMs - originMs) / MINUTE_MS,
            endMinutes: (this._windowEndMs - originMs) / MINUTE_MS,
            slotMinutes: this.day.slotMinutes,
            plotWidth: this._trackWidthPx,
            midnightMinutes: this._spanClock.crossesMidnight ? this._windowMidnightMinutes() : undefined,
            clockMinutesAt: (minutes) => {
                const parts = getScheduleLocalTimeParts(originMs + minutes * MINUTE_MS, this.timeZone);
                return parts === null ? minutes : parts.hour * 60 + parts.minute;
            },
        });
    }

    /**
     * Every local midnight from the axis's origin to the window's end, in
     * minutes from the origin -- taken from the clock in the configured time
     * zone rather than by adding days, so a daylight-saving day lines up.
     */
    private _windowMidnightMinutes(): number[] {
        const minutes: number[] = [];
        for (
            let midnightMs = this._axisOriginMs;
            midnightMs <= this._windowEndMs;
            midnightMs = getScheduleNextLocalDayStartMs(midnightMs, this.timeZone)
        ) {
            minutes.push((midnightMs - this._axisOriginMs) / MINUTE_MS);
        }

        return minutes;
    }

    /**
     * Which lines this band is ruled by: the host's, when it is stacked under
     * charts that already ruled the same day, and otherwise its own.
     *
     * A host's grid wins because a band under a chart has to be ruled by that
     * chart -- two grids over one day is two answers to where a slot begins.
     * Standing alone the band is the host, and derives the very same ticks.
     */
    private _resolveGridTicks(): readonly EntityDayBandGridTick[] {
        if (this.timeGridTicks.length > 0) {
            return this.timeGridTicks;
        }

        if (!this.slotGrid) {
            return [];
        }

        return this._ownTicks.map((tick) => ({
            atMs: this._axisOriginMs + tick.minutes * MINUTE_MS,
            major: tick.hour !== null,
            midnight: tick.midnight === true,
        }));
    }

    /**
     * The hour labels, on the lines that carry them.
     *
     * The same ticks the grid is drawn from, so every number sits on a line
     * that is there -- and as many of them as the width has room for, which on
     * a wide dialog is every hour and on a phone is every sixth. Cropping to
     * daylight drops the hours that scrolled off rather than squeezing them
     * into what is left: a "00" at the left edge of a band that starts at 04:00
     * is worse than no tick at all.
     */
    private _renderAxisTicks() {
        // A window opening at now says so at its left edge, and the hours that
        // label would cover give way to it.
        const atNow = this.windowAtNow;
        const widthPx = this._trackWidthPx;
        const ticks = this._ownTicks.flatMap((tick) => {
            if (tick.hour === null) {
                return [];
            }

            const atMs = this._axisOriginMs + tick.minutes * MINUTE_MS;
            const percent = this._toPercent(atMs);
            const fromStartPx = (percent / 100) * widthPx;
            if ((atNow && fromStartPx < NOW_LABEL_CLEARANCE_PX)
                || (this.pannable && widthPx - fromStartPx < PAN_HINT_CLEARANCE_PX)) {
                return [];
            }

            const edge = percent <= AXIS_EDGE_PERCENT
                ? " edge-start"
                : percent >= 100 - AXIS_EDGE_PERCENT ? " edge-end" : "";
            return [html`
                <span class=${`axis-tick${edge}${tick.midnight ? " midnight" : ""}`} style=${`left: ${percent}%`}>
                    ${tick.midnight ? formatScheduleWeekday(atMs, this.locale, this.timeZone) : pad2(tick.hour)}
                </span>
            `];
        });
        return atNow ? html`
            <span class="axis-tick axis-now edge-start" style="left: 0%">
                ${this.localize("scheduling.window.now_mark")} ${formatScheduleTime(this.nowMs, this.locale, this.timeZone)}
            </span>
            ${ticks}
        ` : ticks;
    }

    private _renderContextTrackLabel(labelKey: string) {
        // In a label column the caption is beside its row, not over it, so it
        // answers a press the way the row does.
        return html`
            <span class="track-label context" @pointerdown=${this._handleContextPointerDown}>${this.localize(labelKey)}</span>
        `;
    }

    /**
     * Battery state of charge as a column per slot, coloured by what the
     * battery does over that slot.
     *
     * The same reading the solar inspector's SoC strip gives, in the same
     * colours -- the direction and the palette come from the shared module, so
     * a green column means the same thing on both surfaces. A percentage is a
     * level, so the columns stand on a fixed 0-100 scale rather than one scaled
     * to the day. Every column here is plan, with no measured half to be
     * lighter than, so all of them are painted solid.
     */
    private _renderSocRow() {
        const columns = this._readSocColumns();
        if (columns.length === 0) {
            return nothing;
        }

        const anchors = new Map(columns.map(({ slot, socPct }) => [slot.id, { pct: socPct }]));
        return html`
            <div class="context-cell">
                <div class="context-row" @pointerdown=${this._handleContextPointerDown}>
                    <div class="plot">
                        ${columns.map(({ slot, socPct, direction }) => html`
                            <span
                                class="context-bar soc"
                                style=${`left: ${this._toPercent(slot.startMs)}%; width: ${this._toSlotWidthPercent(slot)}%; height: ${socPct}%; background: ${socColumnBackground(direction)}`}
                            ></span>
                        `)}
                        ${this._renderSlotValues("battery", anchors)}
                    </div>
                    ${this._renderSlotHits("battery")}
                    ${this._renderRowOverlays()}
                </div>
                ${this._renderContextTrackLabel("scheduling.forecast.battery_label")}
            </div>
        `;
    }

    /**
     * The day's SoC readings as columns, each carrying the move it leads into.
     *
     * A reading is instantaneous but a column covers the slot that starts at
     * it, so the movement it stands for is the step to the next reading -- the
     * next one that exists, since a gap in the forecast must not read as the
     * battery holding. The last column of the day has nothing to move towards
     * and reads as idle.
     */
    private _readSocColumns(): {
        slot: EntityScheduleDay["slots"][number];
        socPct: number;
        direction: SocDirection;
    }[] {
        const readings = this.day.slots.flatMap((slot) => {
            const socPct = this.forecastPoints.get(slot.id)?.socPct;
            return socPct === undefined || socPct === null
                ? []
                : [{ slot, socPct: Math.max(0, Math.min(socPct, 100)) }];
        });

        // Directions come from the whole day, so the column at the window's
        // right edge still leads into the reading past it.
        return readings
            .map((reading, index) => ({
                ...reading,
                direction: index + 1 < readings.length
                    ? resolveSocDirection(readings[index + 1].socPct - reading.socPct)
                    : "idle" as SocDirection,
            }))
            .filter(({ slot }) => slot.endMs > this._windowStartMs && slot.startMs < this._windowEndMs);
    }

    private _renderSolarRow() {
        const values = this._readSeries("solar");
        const maxWh = values.reduce((max, entry) => Math.max(max, entry.value), 0);
        if (maxWh === 0) {
            return nothing;
        }

        const anchors = new Map(values.map(({ slot, value }) =>
            [slot.id, { pct: this._toBarPct(value, maxWh) }]));
        return html`
            <div class="context-cell">
                <div class="context-row" @pointerdown=${this._handleContextPointerDown}>
                    <div class="plot">
                        ${values.map(({ slot, value }) => value === 0 ? nothing : html`
                            <span
                                class="context-bar solar"
                                style=${`left: ${this._toPercent(slot.startMs)}%; width: ${this._toSlotWidthPercent(slot)}%; height: ${this._toBarPct(value, maxWh)}%`}
                            ></span>
                        `)}
                        ${this._renderSlotValues("solar", anchors)}
                    </div>
                    ${this._renderSlotHits("solar")}
                    ${this._renderRowOverlays()}
                </div>
                ${this._renderContextTrackLabel("scheduling.forecast.solar_label")}
            </div>
        `;
    }

    private _renderPriceRow() {
        const values = this._readSeries("price");
        const maxPositive = values.reduce((max, entry) => Math.max(max, entry.value), 0);
        const maxNegative = values.reduce((max, entry) => Math.max(max, -entry.value), 0);
        if (maxPositive === 0 && maxNegative === 0) {
            return nothing;
        }

        // Each half owns 50% of the plot, so a bar's own percentage is halved to
        // stay inside it -- and its number is measured from the zero line the
        // bar grows out of, up for a positive rate and down for a negative one.
        const halfHeight = ({ value }: { value: number }) =>
            this._toBarPct(Math.abs(value), value > 0 ? maxPositive : maxNegative) / 2;
        const anchors = new Map(values.map((entry) => [
            entry.slot.id,
            entry.value < 0
                ? { pct: 50 - halfHeight(entry), below: true }
                : { pct: 50 + halfHeight(entry) },
        ]));
        return html`
            <div class="context-cell">
                <div class="context-row price" @pointerdown=${this._handleContextPointerDown}>
                    <div class="plot">
                        <span class="zero-line"></span>
                        ${values.map((entry) => {
                            if (entry.value === 0) {
                                return nothing;
                            }
    
                            const positive = entry.value > 0;
                            return html`
                                <span
                                    class=${`context-bar ${positive ? "price-positive" : "price-negative"}`}
                                    style=${`left: ${this._toPercent(entry.slot.startMs)}%; width: ${this._toSlotWidthPercent(entry.slot)}%; height: ${halfHeight(entry)}%`}
                                ></span>
                            `;
                        })}
                        ${this._renderSlotValues("price", anchors)}
                    </div>
                    ${this._renderSlotHits("price")}
                    ${this._renderRowOverlays()}
                </div>
                ${this._renderContextTrackLabel("scheduling.forecast.price_label")}
            </div>
        `;
    }

    /**
     * Where one run becomes a different one with no gap between them.
     *
     * Two runs that touch are only distinguishable by their icon, and actions
     * of the same kind share a colour -- stopping the export looks exactly like
     * stopping the charge. Without a mark, the moment the setting changed is
     * invisible, which is the one thing a strip of time is there to show.
     *
     * Runs that touch and agree are deliberately left unmarked: that is the
     * still-running case, where the past meeting its scheduled continuation has
     * to read as one bar.
     */
    private _resolveChangeBoundaries(lane: EntityDayBandLane): Set<number> {
        const runs = [...lane.actualSegments, ...lane.blocks]
            .sort((left, right) => left.startMs - right.startMs);
        const boundaries = new Set<number>();
        for (let index = 1; index < runs.length; index += 1) {
            const previous = runs[index - 1];
            const run = runs[index];
            if (
                previous.endMs === run.startMs
                && !areEntityScheduleActionsEqual(previous.action, run.action)
            ) {
                boundaries.add(run.startMs);
            }
        }

        return boundaries;
    }

    private _renderLane(lane: EntityDayBandLane) {
        const selected = lane.key === this.selectedLaneKey;
        const changeBoundaries = this._resolveChangeBoundaries(lane);
        const classes = [
            "lane",
            selected ? "selected" : "",
            lane.isAvailable ? "" : "unavailable",
        ].filter((value) => value.length > 0).join(" ");
        return html`
            <div class=${classes} data-lane=${lane.key}>
                <!--
                    Bare track: the elapsed stretch carries no gap button, so a
                    press there would otherwise do nothing. Pressing a lane
                    anywhere means "this entity", exactly as its name does.
                -->
                <div
                    class="track"
                    title=${!this.readonly ? lane.name : nothing}
                    @click=${(event: Event) => this._handleTrackClick(event, lane.key)}
                >
                    ${this._renderVehicleSocRamp(lane)}
                    ${lane.actualSegments.map((segment) => this._renderActualSegment(lane, segment, changeBoundaries))}
                    ${this._renderGaps(lane, selected)}
                    ${lane.freedRanges.map((range) => html`
                        <span
                            class="freed"
                            style=${`left: ${this._toPercent(range.startMs)}%; width: ${this._toWidthPercent(range.startMs, range.endMs)}%`}
                        ></span>
                    `)}
                    ${lane.blocks.map((block) => block.endMs <= this._windowStartMs || block.startMs >= this._windowEndMs
                        ? nothing
                        : this._renderSegment(lane, block, selected, changeBoundaries))}
                    ${this._renderRowOverlays()}
                    ${this._renderSlotPicks(lane)}
                    ${this._renderDragReadout(lane)}
                </div>
                <!--
                    Outside the track, which clips: the name has to be free to
                    reach back into whatever gutter the host inset the track by.
                -->
                ${this.showLaneLabel ? this._renderTrackLabel(lane) : nothing}
            </div>
        `;
    }

    /**
     * The day's slots, drawn on one lane.
     *
     * A cell per slot, whatever the grid over it chose to rule: on a narrow
     * dialog the lines thin out to stay readable, but the slot is still what a
     * press means and what a hover is about, so every one of them keeps its
     * target. Above the runs, because where the slot is what a press means, the
     * run is what is being asked about.
     *
     * Every lane marks the same slot, and the lane the pointer is in marks it
     * harder. The question a hovered hour asks is what else is going on then,
     * and one washed cell in one track cannot answer it.
     */
    private _renderSlotPicks(lane: EntityDayBandLane) {
        if (!this.slotGrid) {
            return nothing;
        }

        return this._windowSlots.map((slot) => {
            const hovered = this._hoveredSlotId === slot.id;
            const classes = [
                "slot-pick",
                this.slotPicks ? "pickable" : "",
                hovered ? (this._hoveredLaneKey === lane.key ? "hovered" : "co-hovered") : "",
                this.selectedSlot?.laneKey === lane.key && this.selectedSlot.slotId === slot.id
                    ? "selected"
                    : "",
            ].filter((value) => value.length > 0).join(" ");
            return html`
                <span
                    class=${classes}
                    data-slot=${slot.id}
                    style=${`left: ${this._toPercent(slot.startMs)}%; width: ${this._toSlotWidthPercent(slot)}%`}
                    @click=${(event: Event) => this._handleSlotPickClick(event, lane, slot.id)}
                ></span>
            `;
        });
    }

    /**
     * The hours the drag is on right now, over the run being dragged.
     *
     * A drag is the one edit made with the pointer rather than with the fields
     * below, and a bar sliding along a track says "about eight" at best -- the
     * step is a whole slot, so the answer is exact and worth printing. Both
     * ends of it, whichever end is being pulled: moving a run changes both, and
     * resizing one changes where it now stops as much as how long it lasts.
     *
     * It rides the edge under the pointer, which is where the user is looking,
     * and is held inside the track so a run dragged to midnight still has its
     * hours legible. Inert -- the pointer is captured by the drag anyway.
     */
    private _renderDragReadout(lane: EntityDayBandLane) {
        const drag = this._drag;
        const range = this._dragRange;
        if (drag === null || range === null || drag.laneKey !== lane.key) {
            return nothing;
        }

        const anchorMs = drag.mode === "start"
            ? range.startMs
            : drag.mode === "end"
                ? range.endMs
                : (range.startMs + range.endMs) / 2;
        const halfWidthPx = this._spanClock.crossesMidnight ? DRAG_READOUT_HALF_WIDTH_DAYS_PX : DRAG_READOUT_HALF_WIDTH_PX;
        const halfPct = this._trackWidthPx > 0
            ? Math.min((halfWidthPx / this._trackWidthPx) * 100, 50)
            : 0;
        const leftPct = Math.min(Math.max(this._toPercent(anchorMs), halfPct), 100 - halfPct);
        return html`
            <span class="drag-readout" style=${`left: ${leftPct}%`}>
                <span class="drag-readout-range">${this._formatTime(range.startMs)}–${this._formatTime(range.endMs)}</span>
                <span class="drag-readout-duration">${formatLaneRunHours(range.endMs - range.startMs, this.locale)}</span>
            </span>
        `;
    }

    /**
     * Which slot -- and which lane's copy of it -- the pointer is on.
     *
     * Read off the time axis rather than off the element under the cursor,
     * because the mark has to appear in rows the pointer is nowhere near. The
     * lane comes from the DOM, since that is the one part of it that really is
     * about what is being pointed at; over a forecast row there is no lane, and
     * the slot is marked in every track equally.
     *
     * Both are held still unless they change: this runs at pointer rate, and
     * re-rendering forty slots across seven lanes for a cursor that moved two
     * pixels inside the same half hour is forty slots redrawn for nothing.
     */
    private _trackHoveredSlot(atMs: number | null, event: MouseEvent): void {
        if (!this.slotGrid) {
            return;
        }

        const slotId = atMs === null ? null : this._resolveSlotIdAt(atMs);
        const target = event.target;
        const laneKey = slotId === null || !(target instanceof Element)
            ? null
            : target.closest(".lane[data-lane]")?.getAttribute("data-lane") ?? null;
        if (this._hoveredSlotId !== slotId) {
            this._hoveredSlotId = slotId;
        }

        if (this._hoveredLaneKey !== laneKey) {
            this._hoveredLaneKey = laneKey;
        }
    }

    private _clearHoveredSlot(): void {
        this._hoveredSlotId = null;
        this._hoveredLaneKey = null;
    }

    private _resolveSlotIdAt(atMs: number): string | null {
        for (const slot of this.day.slots) {
            if (atMs >= slot.startMs && atMs < slot.endMs) {
                return slot.id;
            }
        }

        return null;
    }

    private _handleSlotPickClick(event: Event, lane: EntityDayBandLane, slotId: string): void {
        // The track's own press means "this lane"; a slot press already says
        // which lane it is in, so letting both fire would answer twice.
        event.stopPropagation();
        this.dispatchEvent(new CustomEvent<EntityDayBandSlotSelectDetail>("entity-day-band-slot-select", {
            bubbles: true,
            composed: true,
            detail: { laneKey: lane.key, slotId },
        }));
    }

    /**
     * The lane's name inside its own track, for hosts with no label column.
     *
     * It floats over whatever is there rather than pushing the track's start to
     * the right, because the track's start is a time and moving it would put the
     * whole band out of step with the chart it is aligned to. The gradient
     * behind it is what keeps it readable when an early run happens to sit
     * underneath, and it takes no pointer events, so the run it covers is still
     * the thing being pointed at.
     *
     * It starts at the lane's left edge, not the track's: where the host inset
     * the track to clear a chart's axis gutter, the name gets that gutter to
     * itself and covers that much less of the day.
     */
    private _renderTrackLabel(lane: EntityDayBandLane) {
        const stateObj = this.hass?.states?.[lane.entityId];
        // The name means what the icon beside it means: the detail where the
        // icon is a live badge, the lane where it is a flat icon.
        const press = stateObj === undefined
            ? (event: Event) => { event.stopPropagation(); this._emitLaneSelect(lane.key); }
            : (event: Event) => this._handleLaneIconClick(event, lane);
        const badge = this._renderAutomationBadge(lane);
        const identity = html`
            ${this._renderLaneIcon(lane, stateObj, press)}
            ${this.labelColumn ? nothing : badge}
            <span class="lane-name">${lane.name}</span>
        `;
        // In a label column icon and name are one press. The badge stays
        // outside it: it is a control of its own, and a button cannot hold
        // another. It comes last, after the total, so every lane's badge sits
        // flush with the column's right edge and the badges line up vertically.
        return html`
            <span class="track-label">
                ${this.labelColumn ? html`
                    <button class="lane-label" type="button" @click=${press}>${identity}</button>
                    ${this._renderLaneTotal(lane)}
                    ${badge}
                ` : html`${identity}${this._renderLaneTotal(lane)}`}
            </span>
        `;
    }

    /**
     * The lane's icon, live where it can be: with the entity's state to hand it
     * is that entity's own badge, coloured by what the entity is doing right
     * now, and pressing it requests controllable detail -- the same identity target the
     * card's running list gives its rows. An entity the state machine cannot
     * answer for falls back to the flat icon the lane carries, so no lane ever
     * loses its icon.
     */
    private _renderLaneIcon(
        lane: EntityDayBandLane,
        stateObj: HomeAssistant["states"][string] | undefined,
        press: (event: Event) => void,
    ) {
        if (stateObj === undefined) {
            // The flat icon has no entity to ask about, so it keeps the meaning
            // the label around it has: pressing it names the lane. It used to
            // get that for free by sitting inside the name button, which it no
            // longer does -- and a dead icon in the label row is a target that
            // looks pressable and is not.
            return html`<ha-icon .icon=${lane.icon} @click=${press}></ha-icon>`;
        }

        return html`
            <!--
                stateColor must be a property binding: state-badge declares it
                with attribute: false, so a bare attribute is ignored and the
                icon stays uncoloured.
            -->
            <state-badge
                .hass=${this.hass}
                .stateObj=${stateObj}
                .stateColor=${true}
                title=${lane.name}
                @click=${press}
            ></state-badge>
        `;
    }

    /**
     * Whether an automation is driving this lane, right of the lane's own icon.
     *
     * One glyph in three colours rather than three glyphs: the question is
     * "who is driving this", and a colour is the fastest possible answer to it
     * across a stack of lanes. The `title` carries the same answer in words, so
     * the distinction is never colour alone.
     *
     * Nothing at all until the coverage has been read: a lane whose coverage is
     * simply not known yet must not be drawn as a lane nothing automates.
     *
     * Every viewer sees it, but only an admin can press it: the optimizer
     * dialog it opens reads and saves the admin-only config.
     *
     * `disabled_only` says the automation is not running and offers to show it,
     * rather than offering to switch it on: the state is also what the
     * automation's *master* switch produces, and that switch lives in the
     * config panel, not in the dialog this opens. Promising a fix the
     * destination cannot perform would be worse than saying less.
     */
    private _renderAutomationBadge(lane: EntityDayBandLane) {
        if (this._automationCoverage === null) {
            return nothing;
        }

        const coverage = getLaneAutomationCoverage(this._automationCoverage, lane.target);
        const icon = html`<ha-icon icon="mdi:robot"></ha-icon>`;
        if (coverage.optimizerIds.length === 0 || this.hass?.user?.is_admin !== true) {
            const readonlyKey = coverage.state === "none" ? "none" : `${coverage.state}_readonly`;
            const readonlyTitle = this.localize(`scheduling.automation_coverage.${readonlyKey}`);
            // Nothing to open, or nothing this viewer may open. An inert span
            // rather than a disabled button: there is no action here to be
            // temporarily unavailable.
            return html`
                <span class=${`automation-badge ${coverage.state}`} title=${readonlyTitle}>${icon}</span>
            `;
        }

        const title = this.localize(`scheduling.automation_coverage.${coverage.state}`);
        return html`
            <button
                class=${`automation-badge ${coverage.state}`}
                type="button"
                title=${title}
                @click=${(event: Event) => this._handleAutomationBadgeClick(event, coverage.optimizerIds)}
            >${icon}</button>
        `;
    }

    /**
     * The badge means "show me what drives this lane", not "select this lane",
     * so it swallows the press the row around it would otherwise act on.
     */
    private _handleAutomationBadgeClick(event: Event, optimizerIds: readonly string[]): void {
        event.preventDefault();
        event.stopPropagation();
        this._automationEditIds = optimizerIds;
    }

    /**
     * The optimizer editor, mounted only once a badge has asked for it.
     *
     * Remounted per request, as the explanation panel's copy is: the dialog
     * reads the config when it connects, and a fresh element per press is what
     * keeps that a load rather than a reload path nobody exercises.
     */
    private _renderAutomationEditDialog() {
        const optimizerIds = this._automationEditIds;
        if (optimizerIds === null) {
            return nothing;
        }

        return html`
            <helman-optimizer-edit-dialog
                .hass=${this.hass}
                .localize=${this.localize}
                .open=${true}
                .optimizerIds=${optimizerIds}
                @closed=${() => { this._automationEditIds = null; }}
            ></helman-optimizer-edit-dialog>
        `;
    }

    /**
     * The icon means "tell me about this controllable / device", not "select this lane" -- so
     * it swallows the press that the label around it would otherwise turn into
     * a lane selection, and asks the host for its detail.
     */
    private _handleLaneIconClick(event: Event, lane: EntityDayBandLane): void {
        event.preventDefault();
        event.stopPropagation();
        this.dispatchEvent(new CustomEvent<ShowControllableDetailDetail>(SHOW_CONTROLLABLE_DETAIL_EVENT, {
            bubbles: true,
            composed: true,
            detail: { controllableId: lane.target, entityId: lane.entityId },
        }));
    }

    /**
     * The stretches with nothing scheduled, as buttons that start a new block
     * there -- pointing at an empty evening is the fastest way to say "run it
     * then". A tap adds an hour; a drag paints the range it crosses.
     */
    private _renderGaps(lane: EntityDayBandLane, laneSelected: boolean) {
        if (this.readonly) {
            return nothing;
        }

        const gaps: { startMs: number; endMs: number }[] = [];
        let cursorMs = Math.max(this.day.startMs, this.day.editableFromMs);
        for (const block of lane.blocks) {
            if (block.startMs > cursorMs) {
                gaps.push({ startMs: cursorMs, endMs: block.startMs });
            }
            cursorMs = Math.max(cursorMs, block.endMs);
        }
        if (cursorMs < this.day.endMs) {
            gaps.push({ startMs: cursorMs, endMs: this.day.endMs });
        }

        // Only what the window shows, as the blocks are: a gap scrolled off
        // would be a zero-width button that still takes focus and places a
        // block nobody can see. Cut at the slot the window opens in, so a block
        // added from the keyboard still starts on a slot; the end stays the
        // free stretch's own, as the limit a new block may run to.
        const visibleFromMs = this._floorMs(this._windowStartMs);
        const visibleGaps = gaps
            .filter((gap) => gap.endMs > this._windowStartMs && gap.startMs < this._windowEndMs)
            .map((gap) => ({ startMs: Math.max(gap.startMs, visibleFromMs), endMs: gap.endMs }));
        const hintedGap = laneSelected ? this._resolveHintedGap(visibleGaps) : null;
        return visibleGaps.map((gap) => html`
            <button
                class="gap"
                type="button"
                title=${this.localize("scheduling.entity_editor.add_block")}
                aria-label=${this.localize("scheduling.entity_editor.add_block")}
                style=${`left: ${this._toPercent(gap.startMs)}%; width: ${this._toWidthPercent(gap.startMs, gap.endMs)}%`}
                @pointerdown=${(event: PointerEvent) => this._handleLanePointerDown(event, lane, laneSelected, null, gap)}
                @click=${(event: MouseEvent) => this._handleKeyboardClick(event, lane, laneSelected, null, gap)}
            >${gap === hintedGap ? html`<span class="gap-hint">${this.gapHint}</span>` : nothing}</button>
        `);
    }

    /** The gap with the most of it on screen, when the hint fits inside it. */
    private _resolveHintedGap(gaps: readonly EntityScheduleRange[]): EntityScheduleRange | null {
        if (this.gapHint === null) {
            return null;
        }

        const widthPct = (gap: EntityScheduleRange): number => this._toWidthPercent(gap.startMs, gap.endMs);
        const widest = gaps.reduce<EntityScheduleRange | null>(
            (best, gap) => best === null || widthPct(gap) > widthPct(best) ? gap : best,
            null,
        );
        const hintWidthPx = this.gapHint.length * GAP_HINT_CHAR_WIDTH_PX + GAP_HINT_PADDING_PX;
        return widest !== null && (widthPct(widest) / 100) * this._trackWidthPx >= hintWidthPx ? widest : null;
    }

    /**
     * A new block starts where the pointer landed, not where the free stretch
     * began -- on a day with one block in it the gap is most of the day, and
     * "add a block" has to mean "here".
     */
    private _selectGapAt(
        laneKey: string,
        gap: EntityScheduleRange,
        pointerMs: number | null,
    ): void {
        const stepMs = this.day.slotMinutes * MINUTE_MS;
        const startMs = pointerMs === null
            ? gap.startMs
            : Math.min(
                Math.max(this._snapMs(pointerMs), gap.startMs),
                Math.max(gap.endMs - stepMs, gap.startMs),
            );
        this._emitGapSelect(laneKey, startMs, gap.endMs);
    }

    /**
     * A run that already happened.
     *
     * Drawn flat and inert: it is measured rather than planned, so it carries no
     * authorship bar, no handles and no hit area -- pressing it falls through to
     * the track, which selects the lane. It sits in the same tone as the action
     * it was, so a run that is still going reads as one bar across the now-line.
     */
    private _renderActualSegment(
        lane: EntityDayBandLane,
        segment: EntityActualSegment,
        changeBoundaries: ReadonlySet<number>,
    ) {
        const presentation = this._getPresentation(lane, segment);
        // The hours it really ran, which is not the width when it spent only
        // part of a slot doing it.
        const title = `${lane.name} · ${presentation.label} · ${formatLaneRunRange(segment, this.locale, this.timeZone, segment.activeMs)}`;
        return html`
            <span
                class=${`segment actual ${presentation.toneClass}${changeBoundaries.has(segment.startMs) ? " changed" : ""}`}
                title=${this.readonly ? nothing : title}
                style=${`left: ${this._toPercent(segment.startMs)}%; width: ${this._toWidthPercent(segment.startMs, segment.endMs)}%`}
                @click=${() => this._emitLaneSelect(lane.key)}
            >
                <ha-icon .icon=${presentation.icon}></ha-icon>
            </span>
        `;
    }

    private _renderSegment(
        lane: EntityDayBandLane,
        block: EntityScheduleBlock,
        laneSelected: boolean,
        changeBoundaries: ReadonlySet<number>,
    ) {
        const presentation = this._getPresentation(lane, block);
        const editing = laneSelected && this._isEditing(block);
        const widthPct = this._toWidthPercent(block.startMs, block.endMs);
        // Handles only on the lane being edited, and only on what the user
        // owns: eight tracks' worth of grips would be noise, a muted lane is
        // context, and an automation run is never reshaped -- only overridden.
        const resizable = laneSelected
            && !this.readonly
            && !block.isPast
            && block.authorship === "user"
            && this._isWideEnoughToResize(widthPct);
        // An edge the window crops gets no handle: drawn at the window's edge,
        // it would set the real edge, off screen, to wherever it was let go --
        // and drop the hidden part with it. Moving still works, and the pickers
        // still reach the edge. The window's own slot counts as shown, so a
        // window opening at now keeps the handle of a block starting there.
        const startHandle = resizable && block.startMs >= this._floorMs(this._windowStartMs);
        const endHandle = resizable && block.endMs <= this._ceilMs(this._windowEndMs);
        const classes = [
            "segment",
            presentation.toneClass,
            `authorship-${block.authorship}`,
            presentation.isCandidate ? "candidate" : "",
            block.isDirty ? "dirty" : "",
            block.isPast ? "past" : "",
            editing ? "editing" : "",
            changeBoundaries.has(block.startMs) ? "changed" : "",
            this._drag?.started === true && this._drag.mode !== "paint" && editing ? "dragging" : "",
        ].filter((value) => value.length > 0).join(" ");
        const projection = lane.blockProjections.get(block.key) ?? null;
        const blockSoc = lane.blockVehicleSoc.get(block.key);
        // The hover answers in full whatever the run was too narrow to show.
        const title = [
            `${lane.name} · ${presentation.label} · ${formatLaneRunRange(block, this.locale, this.timeZone)}`,
            projection === null
                ? ""
                : getScheduleApplianceProjectionBadgeLabel(projection, this.localize),
            blockSoc === undefined
                ? ""
                : `${this.localize("scheduling.appliance.ev.expected_soc")} ${
                    blockSoc.startPct === null ? "" : `${blockSoc.startPct} → `}${blockSoc.endPct} %`,
        ].filter((part) => part.length > 0).join(" · ");

        return html`
            <!--
                An elapsed block is a live button, not a disabled one: pressing
                it selects its lane, the same as pressing the lane's name or its
                empty track, and simply opens no edit session. Marking it
                disabled would make the oldest part of the day a dead zone --
                and would lie, since the press does do something.
            -->
            <button
                class=${classes}
                type="button"
                title=${this.readonly ? nothing : title}
                aria-label=${title}
                aria-pressed=${editing}
                style=${`left: ${this._toPercent(block.startMs)}%; width: ${widthPct}%`}
                @pointerdown=${(event: PointerEvent) => this._handleLanePointerDown(event, lane, laneSelected, block, null, "move")}
                @click=${(event: MouseEvent) => this.readonly
                    ? this._emitBlockSelect(lane.key, block)
                    : this._handleKeyboardClick(event, lane, laneSelected, block, null)}
            >
                ${startHandle ? html`
                    <span
                        class="handle start"
                        @pointerdown=${(event: PointerEvent) => this._handleLanePointerDown(event, lane, laneSelected, block, null, "start")}
                    ></span>
                ` : nothing}
                ${this._renderVehicleSocEndpoints(lane, block, widthPct)}
                <ha-icon .icon=${presentation.icon}></ha-icon>
                ${this._renderSegmentFigure(
                    projection,
                    widthPct,
                    lane.blockVehicleSoc.has(block.key) ? SOC_ENDPOINT_ALLOWANCE_PX : 0,
                )}
                ${endHandle ? html`
                    <span
                        class="handle end"
                        @pointerdown=${(event: PointerEvent) => this._handleLanePointerDown(event, lane, laneSelected, block, null, "end")}
                    ></span>
                ` : nothing}
            </button>
        `;
    }

    /**
     * The run's projected consumption, as much of it as the run is wide enough
     * to say.
     *
     * Three answers rather than two, because the unit is the first thing worth
     * giving up: on a narrow run "1.4" next to a boiler's icon is already
     * unambiguous, and holding out for "1.4 kWh" would mean saying nothing at
     * all on most of the runs in a day.
     */
    private _renderSegmentFigure(
        projection: ScheduleApplianceProjectionBadge | null,
        widthPct: number,
        reservedPx: number,
    ) {
        if (projection === null || projection.kind !== "energy") {
            return nothing;
        }

        // What is left after the run's edges have taken theirs, so a charging
        // run's kilowatt-hours and its two levels are not competing for the
        // same pixels.
        const widthPx = (widthPct / 100) * this._trackWidthPx - reservedPx;
        // Unmeasured: assume there is room, and let the next update settle it.
        // Guessing narrow would blank every figure on the first paint.
        if (this._trackWidthPx > 0 && widthPx < MIN_FIGURE_WIDTH_PX) {
            return nothing;
        }

        const withUnit = this._trackWidthPx === 0 || widthPx >= MIN_UNIT_LABEL_WIDTH_PX;
        return html`<span class="segment-figure">${
            withUnit ? `${projection.text} kWh` : projection.text
        }</span>`;
    }

    /**
     * The vehicle's charge climbing across the run that causes it.
     *
     * Drawn inside the run and nowhere else. The charge is what this block of
     * time is for, and carrying the level on past the run would say the plan is
     * still doing something during hours where it has stopped.
     */
    private _renderVehicleSocRamp(lane: EntityDayBandLane) {
        if (lane.blockVehicleSoc.size === 0) {
            return nothing;
        }

        // Drawn on the track rather than inside the runs, because the track is
        // what the day's percentages are measured against -- and the runs it
        // shows through are translucent, so a column still reads as belonging
        // to the one above it. Blocks never share a slot, so the runs' own maps
        // simply add up.
        const endPctBySlotId = new Map<string, number>();
        for (const blockSoc of lane.blockVehicleSoc.values()) {
            for (const [slotId, endPct] of blockSoc.endPctBySlotId) {
                endPctBySlotId.set(slotId, endPct);
            }
        }

        return this._windowSlots.map((slot) => {
            const endPct = endPctBySlotId.get(slot.id);
            if (endPct === undefined) {
                return nothing;
            }

            return html`
                <span
                    class="soc-ramp"
                    style=${`left: ${this._toPercent(slot.startMs)}%; width: ${this._toSlotWidthPercent(slot)}%; height: ${Math.max(0, Math.min(endPct, 100))}%`}
                ></span>
            `;
        });
    }

    /**
     * Where the run finds the vehicle and where it leaves it, pinned to its own
     * two edges.
     *
     * The edges are the point: a level at the left edge of a run reads as the
     * level going in, which is what makes the pair legible without an arrow
     * between them to say so. The ending level is the one worth protecting, so
     * a run too narrow for both keeps that one and drops the start.
     */
    private _renderVehicleSocEndpoints(lane: EntityDayBandLane, block: EntityScheduleBlock, widthPct: number) {
        const blockSoc = lane.blockVehicleSoc.get(block.key);
        if (blockSoc === undefined) {
            return nothing;
        }

        const widthPx = (widthPct / 100) * this._trackWidthPx;
        if (this._trackWidthPx > 0 && widthPx < MIN_SOC_END_WIDTH_PX) {
            return nothing;
        }

        const showStart = blockSoc.startPct !== null
            && (this._trackWidthPx === 0 || widthPx >= MIN_SOC_BOTH_WIDTH_PX);
        return html`
            ${showStart
                ? html`<span class="soc-endpoint start">${blockSoc.startPct}</span>`
                : nothing}
            <span class="soc-endpoint end">${blockSoc.endPct} %</span>
        `;
    }

    /**
     * How long this entity runs over what the band shows: the day, or the
     * window the host crops it to.
     *
     * The blocks say when; this says how much, which is the number a person
     * actually holds an opinion about ("the boiler only needs three hours").
     * It counts the hours already run as well as the ones still scheduled --
     * a day is not two days -- with the split in the tooltip, because adding a
     * measured past to a planned future hides which half is which. A planned
     * block counts only the part inside the window, so the figure is about the
     * hours on screen rather than ones scrolled off.
     */
    private _renderLaneTotal(lane: EntityDayBandLane) {
        const plannedMs = lane.blocks.reduce((total, block) => total + Math.max(
            0,
            Math.min(block.endMs, this._windowEndMs) - Math.max(block.startMs, this._windowStartMs),
        ), 0);
        const actualMs = lane.actualSegments.reduce((total, segment) => total + segment.activeMs, 0);
        if (plannedMs + actualMs <= 0) {
            return nothing;
        }

        const format = (ms: number): string => formatLaneRunHours(ms, this.locale);
        const title = actualMs > 0 && plannedMs > 0
            ? `${format(actualMs)} + ${format(plannedMs)}`
            : "";
        return html`<span class="lane-total" title=${title}>${format(plannedMs + actualMs)}</span>`;
    }

    /**
     * One cell per slot on a forecast row: the hover mark, and the tooltip that
     * says what the column is worth in full.
     *
     * A layer of its own rather than titles on the bars: a slot with no solar
     * draws no bar, and a slot with no reading at all draws nothing anywhere,
     * so there is nothing per-hour to hang a tooltip on. Inert beyond that --
     * pressing still falls through to the row, which clears the lane selection.
     *
     * Every slot gets a cell even when its reading is missing, because the row
     * is read across: skipping the hours the forecast has nothing to say about
     * would leave stretches that answer nothing when pointed at.
     */
    private _renderSlotHits(kind: "battery" | "solar" | "price") {
        return this._windowSlots.map((slot) => {
            const title = this._buildSlotHitTitle(kind, slot);
            const classes = [
                "slot-hit",
                this._hoveredSlotId === slot.id
                    ? (this._hoveredLaneKey === null ? "hovered" : "co-hovered")
                    : "",
            ].filter((value) => value.length > 0).join(" ");
            return html`
                <span
                    class=${classes}
                    title=${title ?? nothing}
                    style=${`left: ${this._toPercent(slot.startMs)}%; width: ${this._toSlotWidthPercent(slot)}%`}
                ></span>
            `;
        });
    }

    /**
     * What each slot of a forecast row is worth, written on the column it
     * belongs to.
     *
     * Level with its own bar rather than in a row along the top, which is how
     * the solar inspector's strips write theirs: a number that rides its column
     * says the value and the shape in one glance, where a number in a fixed row
     * makes the eye travel down the chart to work out which column it is for.
     * It sits just clear of the bar's end -- above a column that grows up,
     * below one that hangs down -- except where the bar reaches its own extreme
     * and there is no room left on that side, when the number is drawn over the
     * fill rather than dropped. The same trade the inspector's strips make: a
     * column at the day's maximum is exactly the one worth reading.
     *
     * Too narrow for every number, the row thins rather than empties: the shared
     * selector picks the widest-spaced set that still fits. The slot under the
     * pointer keeps its number whether or not it was picked -- it is the one
     * slot somebody is asking about, and it is allowed to spill over its
     * neighbours to be legible.
     */
    private _renderSlotValues(
        kind: "battery" | "solar" | "price",
        anchors: ReadonlyMap<string, SlotValueAnchor>,
    ) {
        const slots = this._windowSlots;
        const texts = slots.map((slot) => this._buildSlotValueText(kind, slot));
        const labelled = selectLabelledColumns(
            texts.map((text) => ({ text, value: text === null ? null : Number.parseFloat(text) })),
            {
                // The widest slot, not the first: `_toSlotWidthPercent` clamps
                // to the drawn window, so a day cropped past midnight reports 0
                // for its leading slots -- and a zero width reads as "not
                // measured yet" and turns the thinning off on exactly the
                // cramped layout it exists for. Before the track is measured,
                // label everything: a first paint that thins on a guessed width
                // would visibly re-thin once the real one arrives.
                columnWidthPx: this._trackWidthPx === 0
                    ? MIN_SLOT_VALUE_WIDTH_PX
                    : (Math.max(0, ...slots.map((slot) => this._toSlotWidthPercent(slot)))
                        / 100) * this._trackWidthPx,
                minLabelWidthPx: MIN_SLOT_VALUE_WIDTH_PX,
                anchorOffset: hourAnchorOffset(slots.map(
                    (slot) => (slot.startMs - this._axisOriginMs) / MINUTE_MS,
                )),
            },
        );
        return slots.map((slot, index) => {
            const text = texts[index];
            if (text === null) {
                return nothing;
            }

            const hovered = this._hoveredSlotId === slot.id;
            const widthPct = this._toSlotWidthPercent(slot);
            if (!hovered && !labelled[index]) {
                return nothing;
            }

            const anchor = anchors.get(slot.id) ?? { pct: 0, below: false };
            // `min()` keeps a bar at its own extreme from pushing its number out
            // of the row: the plot reserves one label's height above the bars,
            // which is where a full-height column's number lands, and a column
            // hanging to the floor has that much room below it and no more.
            const place = anchor.below
                ? `top: min(${100 - anchor.pct}%, 100% - 11px)`
                : `bottom: min(${anchor.pct}%, 100%)`;
            return html`
                <span
                    class=${`slot-value${hovered ? " hovered" : ""}`}
                    style=${`left: ${this._toPercent(slot.startMs)}%; width: ${widthPct}%; ${place}`}
                >${text}</span>
            `;
        });
    }

    /**
     * The slot's reading, short enough to fit in a slot's worth of room.
     *
     * Shorter than the tooltip on purpose: the tooltip names the series and the
     * hours, which the row and the axis already say to anyone reading the strip
     * -- what is left is the number, and the units are the row's, not the
     * cell's.
     */
    private _buildSlotValueText(
        kind: "battery" | "solar" | "price",
        slot: { id: string; startMs: number; endMs: number },
    ): string | null {
        const point = this.forecastPoints.get(slot.id);
        if (point === undefined) {
            return null;
        }

        if (kind === "battery") {
            return point.socPct === null || point.socPct === undefined
                ? null
                : `${Math.round(point.socPct)}`;
        }

        if (kind === "solar") {
            return point.solarWh === 0 ? null : this._formatSolarRate(slot);
        }

        return point.price === null || point.price === undefined
            ? null
            : point.price.toFixed(1);
    }

    /**
     * A slot's sun as kWh over a whole hour, whatever the slot's own length is.
     *
     * The forecast is energy per slot, so on a quarter-hour schedule the same
     * sunshine reads as a quarter of the number it does on an hourly one -- and
     * a row of figures that changes meaning with the slot length is a row nobody
     * can hold against the yield they know their roof gets at noon. Scaling to
     * the hour makes every reading the same reading, and it is the rate the
     * bars already draw.
     */
    private _formatSolarRate(slot: { id: string; startMs: number; endMs: number }): string | null {
        const solarWh = this.forecastPoints.get(slot.id)?.solarWh;
        if (solarWh === null || solarWh === undefined) {
            return null;
        }

        const perHour = solarWh * (3_600_000 / (slot.endMs - slot.startMs));
        const kwh = perHour / 1000;
        return kwh >= 10 ? `${Math.round(kwh)}` : kwh.toFixed(1);
    }

    private _buildSlotHitTitle(
        kind: "battery" | "solar" | "price",
        slot: { id: string; startMs: number; endMs: number },
    ): string | null {
        const point = this.forecastPoints.get(slot.id);
        if (point === undefined) {
            return null;
        }

        const range = `${formatScheduleTime(slot.startMs, this.locale, this.timeZone)}–${
            formatScheduleTime(slot.endMs, this.locale, this.timeZone)}`;
        if (kind === "battery") {
            return point.socPct === null || point.socPct === undefined
                ? null
                : `${this.localize("scheduling.forecast.battery_label")} · ${Math.round(point.socPct)} % · ${range}`;
        }

        if (kind === "solar") {
            const value = this._formatSolarRate(slot);
            return value === null
                ? null
                : `${this.localize("scheduling.forecast.solar_label")} · ${value} kWh/h · ${range}`;
        }

        if (point.price === null || point.price === undefined) {
            return null;
        }

        const price = this.priceUnit === null
            ? point.price.toFixed(1)
            : `${point.price.toFixed(1)} ${this.priceUnit}`;
        return `${this.localize("scheduling.forecast.price_label")} · ${price} · ${range}`;
    }

    /**
     * The two marks every row of the day carries: where the past ends and where
     * now is.
     *
     * Drawn per row rather than once over the band because the rows are laid
     * out by the grid and are only two pixels apart -- close enough to read as
     * one line -- and because pinning a single overlay to the time column would
     * mean fixing the label column's width, which the longest appliance name
     * gets to decide.
     */
    private _renderRowOverlays() {
        return html`${this._renderTimeGrid()}${this._renderHighlights()}${this._renderPastOverlay()}${this._renderNowMarker()}`;
    }

    /**
     * The grid, ruled across this row.
     *
     * Under the highlights and the runs: the grid is the ruler the row is read
     * against, not something drawn on top of what it measures. Lines outside
     * the drawn window are dropped rather than clamped, so a cropped day is not
     * ruled by a pile of ticks stacked on its edge -- and a line exactly on the
     * window's start is dropped too, since it would draw over the row's own
     * edge rather than inside it.
     */
    private _renderTimeGrid() {
        return this._gridTicks.map((tick) => {
            if (tick.atMs <= this._windowStartMs || tick.atMs > this._windowEndMs) {
                return nothing;
            }
            const percent = this._toPercent(tick.atMs);
            const opacity = tick.major ? SLOT_GRID_LINE_OPACITY.major : SLOT_GRID_LINE_OPACITY.minor;
            return html`
                <span
                    class=${`time-grid-line${tick.major ? " major" : ""}${tick.midnight ? " midnight" : ""}`}
                    style=${`left: ${percent}%; opacity: ${opacity}`}
                ></span>
            `;
        });
    }

    /**
     * The stretches the host asked to have marked.
     *
     * Behind the runs rather than over them: a highlight says which slice of
     * time is in question, and burying the answer under it would defeat the
     * asking. Inert, so pointing at a marked hour still reaches whatever is
     * drawn there.
     */
    private _renderHighlights() {
        return this.highlightRanges.map((range) => {
            const widthPct = this._toWidthPercent(range.startMs, range.endMs);
            return widthPct <= 0 ? nothing : html`
                <span
                    class=${`time-highlight ${range.kind}`}
                    style=${`left: ${this._toPercent(range.startMs)}%; width: ${widthPct}%`}
                ></span>
            `;
        });
    }

    /**
     * Where the pointer is on the time axis, for whoever is drawing the same
     * hours elsewhere.
     *
     * Measured against a track rather than the band, because a label column is
     * not part of the axis: a pointer over an entity's name is not over a time.
     * Any track will do -- they all span the same window -- so the first one
     * answers for the stack, including for the gaps between rows. The host's
     * row above the lanes is no time either, wherever on it the pointer is.
     */
    private readonly _handleTimeHover = (event: MouseEvent): void => {
        const rect = this._readTrackRect(this.lanes[0]?.key ?? "");
        if (rect === null || rect.width <= 0) {
            return;
        }

        const ratio = (event.clientX - rect.left) / rect.width;
        const onLaneHeader = event.target instanceof Element && event.target.closest('[slot="lane-header"]') !== null;
        const atMs = onLaneHeader || ratio < 0 || ratio > 1
            ? null
            : this._windowStartMs + ratio * (this._windowEndMs - this._windowStartMs);
        this._trackHoveredSlot(atMs, event);
        this._emitTimeHover(atMs);
        this.dispatchEvent(new CustomEvent<EntityDayBandPointerMoveDetail>("entity-day-band-pointer-move", {
            bubbles: true,
            composed: true,
            detail: { atMs, clientX: event.clientX, clientY: event.clientY },
        }));
    };

    private _renderPastOverlay() {
        const boundaryMs = Math.min(Math.max(this.day.editableFromMs, this.day.startMs), this.day.endMs);
        if (boundaryMs <= this.day.startMs) {
            return nothing;
        }

        return html`
            <span
                class="past-overlay"
                style=${`width: ${this._toWidthPercent(this.day.startMs, boundaryMs)}%`}
            ></span>
        `;
    }

    private _renderNowMarker() {
        if (this.nowMs < this.day.startMs || this.nowMs > this.day.endMs) {
            return nothing;
        }

        return html`
            <span
                class="now-marker"
                title=${this.localize("scheduling.badge.now")}
                style=${`left: ${this._toPercent(this.nowMs)}%`}
            ></span>
        `;
    }

    /**
     * Every press on the band passes here first, before any lane sees it.
     *
     * A second finger turns the gesture into a pan: whatever the first one
     * had started on a lane is dropped, and the host is told to put the draft
     * back the way it was at the press. The secondary button pans from
     * anywhere. Both are stopped here, so no lane takes them for a paint.
     */
    private readonly _handleBandPointerDownCapture = (event: PointerEvent): void => {
        if (!this.pannable) {
            return;
        }

        if (event.pointerType === "touch") {
            this._touches.set(event.pointerId, event.clientX);
            this._syncPanListeners();
            if (this._touches.size < 2) {
                return;
            }

            event.stopPropagation();
            event.preventDefault();
            if (this._pan?.pointerId !== null && this._touches.size === 2) {
                this._endDrag();
                this.dispatchEvent(new CustomEvent("entity-day-band-gesture-cancel", { bubbles: true, composed: true }));
                this._beginPan(null, this._touchMidpointX());
            }
            return;
        }

        if (event.button === 2) {
            event.stopPropagation();
            event.preventDefault();
            this._beginPan(event.pointerId, event.clientX);
        }
    };

    /** The axis strip is a handle on the window, for any pointer. */
    private readonly _handleAxisPointerDown = (event: PointerEvent): void => {
        if (!this.pannable || this._pan !== null) {
            return;
        }

        event.stopPropagation();
        event.preventDefault();
        this._beginPan(event.pointerId, event.clientX);
    };

    /** A right-button drag pans, so the menu it would open has no place here. */
    private readonly _handleContextMenu = (event: Event): void => {
        if (this.pannable) {
            event.preventDefault();
        }
    };

    /**
     * A sideways wheel, or Shift with an upright one, slides the window.
     *
     * The host snaps the window to whole slots, and one notch of a touchpad is
     * far less than a slot -- so the notches add up here into where the scroll
     * has got to, and only a pause starts the next scroll from the window.
     */
    private readonly _handleWheel = (event: WheelEvent): void => {
        if (!this.pannable) {
            return;
        }

        const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY)
            ? event.deltaX
            : event.shiftKey ? event.deltaY : 0;
        const msPerPx = this._msPerPx();
        if (delta === 0 || msPerPx === null) {
            return;
        }

        event.preventDefault();
        const deltaPx = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? delta * 16 : delta;
        // Held to where the window can go -- not before now, not past the
        // day's end -- so a flick beyond either limit builds no overshoot that
        // the opposite scroll would first have to undo before anything moved.
        const minMs = Math.max(this.day.startMs, this.nowMs);
        const maxMs = Math.max(minMs, this.day.endMs - (this._windowEndMs - this._windowStartMs));
        this._wheelTargetMs = Math.min(
            Math.max((this._wheelTargetMs ?? this._windowStartMs) + deltaPx * msPerPx, minMs),
            maxMs,
        );
        clearTimeout(this._wheelIdleTimer);
        this._wheelIdleTimer = setTimeout(() => {
            this._wheelTargetMs = null;
        }, WHEEL_IDLE_MS);
        this._emitWindowChange(this._wheelTargetMs);
    };

    private _beginPan(pointerId: number | null, anchorX: number): void {
        const msPerPx = this._msPerPx();
        if (msPerPx === null) {
            return;
        }

        this._pan = { pointerId, anchorX, anchorStartMs: this._windowStartMs, msPerPx };
        this._syncPanListeners();
    }

    private readonly _handlePanMove = (event: PointerEvent): void => {
        if (this._touches.has(event.pointerId)) {
            this._touches.set(event.pointerId, event.clientX);
        }

        const pan = this._pan;
        if (pan === null || (pan.pointerId === null ? !this._touches.has(event.pointerId) : event.pointerId !== pan.pointerId)) {
            return;
        }

        event.preventDefault();
        const x = pan.pointerId === null ? this._touchMidpointX() : event.clientX;
        this._emitWindowChange(pan.anchorStartMs - (x - pan.anchorX) * pan.msPerPx);
    };

    /** Lifting the panning pointer ends the pan, and so does lifting either finger. */
    private readonly _handlePanEnd = (event: PointerEvent): void => {
        this._touches.delete(event.pointerId);
        const pan = this._pan;
        if (pan !== null && (pan.pointerId === null || pan.pointerId === event.pointerId)) {
            this._pan = null;
        }

        this._syncPanListeners();
    };

    /** Listen on the window while anything is down, and only then. */
    private _syncPanListeners(): void {
        const listen = this._pan !== null || this._touches.size > 0;
        if (listen === this._panListening) {
            return;
        }

        this._panListening = listen;
        if (listen) {
            window.addEventListener("pointermove", this._handlePanMove);
            window.addEventListener("pointerup", this._handlePanEnd);
            window.addEventListener("pointercancel", this._handlePanEnd);
        } else {
            window.removeEventListener("pointermove", this._handlePanMove);
            window.removeEventListener("pointerup", this._handlePanEnd);
            window.removeEventListener("pointercancel", this._handlePanEnd);
        }
    }

    private _touchMidpointX(): number {
        const xs = [...this._touches.values()].slice(0, 2);
        return xs.reduce((sum, x) => sum + x, 0) / xs.length;
    }

    /** How much time a pixel of track is worth, or null before the track is laid out. */
    private _msPerPx(): number | null {
        const rect = this._readTrackRect(this.lanes[0]?.key ?? "");
        return rect === null || rect.width <= 0
            ? null
            : (this._windowEndMs - this._windowStartMs) / rect.width;
    }

    private _emitWindowChange(startMs: number): void {
        this.dispatchEvent(new CustomEvent<EntityDayBandWindowChangeDetail>("entity-day-band-window-change", {
            bubbles: true,
            composed: true,
            detail: { startMs },
        }));
    }

    /**
     * A press on a lane: a block or a stretch of free track.
     *
     * Nothing is decided until the pointer either travels or lets go. A press
     * that travels is a drag -- a manual block's edge or middle reshapes it,
     * anything else paints a new manual range -- and one that does not is a
     * tap, settled in `_handleTap`. A press on a muted lane only selects that
     * lane: it is context until it is chosen.
     */
    private _handleLanePointerDown(
        event: PointerEvent,
        lane: EntityDayBandLane,
        laneSelected: boolean,
        block: EntityScheduleBlock | null,
        gap: EntityScheduleRange | null,
        mode: DragMode = "move",
    ): void {
        if (this.readonly || event.button !== 0) {
            return;
        }

        event.stopPropagation();
        event.preventDefault();
        if (!laneSelected) {
            this._emitLaneSelect(lane.key);
            return;
        }

        if (block?.isPast === true) {
            this._emitBlockSelect(lane.key, block);
            return;
        }

        const trackRect = this._readTrackRect(lane.key);
        if (trackRect === null) {
            return;
        }

        const stepMs = this.day.slotMinutes * MINUTE_MS;
        const minMs = Math.max(this.day.startMs, this.day.editableFromMs);
        const maxMs = this.day.slots.reduce((max, slot) => Math.max(max, slot.endMs), minMs);
        const pointerMs = this._readPointerMs(event, trackRect);
        const reshaping = block !== null && block.authorship === "user";
        // A block that is already running starts in the past, but the session
        // the editor opened only owns the part still ahead. Dragging has to move
        // that part: taking the block's own start as the origin would carry the
        // elapsed hours along, and the clamp to the editable boundary would then
        // stretch the block by however much of it had already happened.
        // A paint starts from the slot that was pressed.
        const paintStartMs = Math.min(Math.max(this._floorMs(pointerMs), minMs), maxMs - stepMs);
        const originStartMs = reshaping ? Math.max(block.startMs, minMs) : paintStartMs;
        const originEndMs = reshaping ? block.endMs : paintStartMs + stepMs;
        this._drag = {
            laneKey: lane.key,
            mode: reshaping ? mode : "paint",
            block,
            gap,
            originStartMs,
            originEndMs,
            grabMs: this._snapMs(pointerMs),
            minMs,
            maxMs,
            trackRect,
            pointerId: event.pointerId,
            pressX: event.clientX,
            pressY: event.clientY,
            started: false,
        };
        // A reshape shows the run's own hours before the pointer has moved
        // anywhere: the readout is what says where the drag started from. A
        // paint has nothing to show until it has painted something.
        this._dragRange = reshaping ? { startMs: originStartMs, endMs: originEndMs } : null;
        window.addEventListener("pointermove", this._handlePointerMove);
        window.addEventListener("pointerup", this._handlePointerUp);
        window.addEventListener("pointercancel", this._handlePointerUp);
    }

    /**
     * A press that never became a drag.
     *
     * On a block it selects that block -- an automation run read-only, since
     * all it offers is to be overridden -- and on the block already selected it
     * lets go of it. On free track it adds an hour where it landed.
     */
    private _handleTap(drag: DragSession): void {
        if (drag.block === null) {
            if (drag.gap !== null) {
                this._selectGapAt(drag.laneKey, drag.gap, this._readPointerMs({ clientX: drag.pressX }, drag.trackRect));
            }
            return;
        }

        if (this._isEditing(drag.block)) {
            this.dispatchEvent(new CustomEvent<EntityDayBandDeselectDetail>("entity-day-band-deselect", {
                bubbles: true,
                composed: true,
                detail: { laneKey: drag.laneKey },
            }));
            return;
        }

        this._emitBlockSelect(drag.laneKey, drag.block);
    }

    /**
     * A click with no pointer behind it: Enter or Space on a focused block or
     * gap. A pointer's own click is ignored here, because the press already
     * said what it was when it was let go.
     */
    private _handleKeyboardClick(
        event: MouseEvent,
        lane: EntityDayBandLane,
        laneSelected: boolean,
        block: EntityScheduleBlock | null,
        gap: EntityScheduleRange | null,
    ): void {
        if (event.detail !== 0) {
            return;
        }

        if (!laneSelected) {
            this._emitLaneSelect(lane.key);
        } else if (block !== null) {
            this._emitBlockSelect(lane.key, block);
        } else if (gap !== null) {
            this._selectGapAt(lane.key, gap, null);
        }
    }

    /** Only presses that missed a gap or a segment; those speak for themselves. */
    private _handleTrackClick(event: Event, laneKey: string): void {
        if (event.target === event.currentTarget) {
            this._emitLaneSelect(laneKey);
        }
    }

    /** Pressing the forecast rows is how the user says "none of them". */
    private _handleContextPointerDown = (event: PointerEvent): void => {
        event.stopPropagation();
        this.dispatchEvent(new CustomEvent("entity-day-band-context-select", {
            bubbles: true,
            composed: true,
        }));
    };

    /** From the pressed slot to the slot under the pointer, whichever way it went. */
    private _resolvePaintRange(drag: DragSession, pointerMs: number): EntityScheduleRange {
        const stepMs = this.day.slotMinutes * MINUTE_MS;
        const pointerStartMs = Math.min(Math.max(this._floorMs(pointerMs), drag.minMs), drag.maxMs - stepMs);
        return {
            startMs: Math.min(drag.originStartMs, pointerStartMs),
            endMs: Math.max(drag.originEndMs, pointerStartMs + stepMs),
        };
    }

    private _resolveDragRange(drag: DragSession, pointerMs: number): EntityDayBandRangeChangeDetail {
        const stepMs = this.day.slotMinutes * MINUTE_MS;
        if (drag.mode === "start") {
            const startMs = Math.min(
                Math.max(pointerMs, drag.minMs),
                drag.originEndMs - stepMs,
            );
            return { startMs, endMs: drag.originEndMs };
        }

        if (drag.mode === "end") {
            const endMs = Math.max(
                Math.min(pointerMs, drag.maxMs),
                drag.originStartMs + stepMs,
            );
            return { startMs: drag.originStartMs, endMs };
        }

        const durationMs = drag.originEndMs - drag.originStartMs;
        const startMs = Math.min(
            Math.max(drag.originStartMs + (pointerMs - drag.grabMs), drag.minMs),
            drag.maxMs - durationMs,
        );
        return { startMs, endMs: startMs + durationMs };
    }

    private _endDrag(): void {
        if (this._drag === null) {
            return;
        }

        this._drag = null;
        this._dragRange = null;
        window.removeEventListener("pointermove", this._handlePointerMove);
        window.removeEventListener("pointerup", this._handlePointerUp);
        window.removeEventListener("pointercancel", this._handlePointerUp);
    }

    private _readTrackRect(laneKey: string): DOMRect | null {
        const track = this.renderRoot.querySelector(`.lane[data-lane="${laneKey}"] .track`);
        return track === null ? null : track.getBoundingClientRect();
    }

    private _readPointerMs(event: { clientX: number }, trackRect: DOMRect): number {
        if (trackRect.width <= 0) {
            return this._windowStartMs;
        }

        // Held to the window: a drag past the track's edge must not reach into
        // hours that are not on screen. Just short of the end, so a paint
        // there floors to the last slot shown rather than the first one after.
        const ratio = Math.min(Math.max((event.clientX - trackRect.left) / trackRect.width, 0), 1);
        return Math.min(
            this._windowStartMs + ratio * (this._windowEndMs - this._windowStartMs),
            this._windowEndMs - 1,
        );
    }

    /** The start of the slot a moment falls in. */
    private _floorMs(atMs: number): number {
        const stepMs = this.day.slotMinutes * MINUTE_MS;
        return this.day.startMs + Math.floor((atMs - this.day.startMs) / stepMs) * stepMs;
    }

    /** The end of the slot a moment falls in, or the moment itself on a boundary. */
    private _ceilMs(atMs: number): number {
        const stepMs = this.day.slotMinutes * MINUTE_MS;
        return this.day.startMs + Math.ceil((atMs - this.day.startMs) / stepMs) * stepMs;
    }

    /** The nearest slot boundary: a block never starts mid-slot. */
    private _snapMs(atMs: number): number {
        const stepMs = this.day.slotMinutes * MINUTE_MS;
        const steps = Math.round((atMs - this.day.startMs) / stepMs);
        return Math.min(
            Math.max(this.day.startMs + steps * stepMs, this.day.startMs),
            this.day.endMs,
        );
    }

    private _isWideEnoughToResize(widthPct: number): boolean {
        return this._trackWidthPx === 0
            || (widthPct / 100) * this._trackWidthPx >= MIN_RESIZABLE_WIDTH_PX;
    }

    private _isEditing(block: EntityScheduleBlock): boolean {
        const range = this.editingRange;
        return range !== null && block.startMs < range.endMs && block.endMs > range.startMs;
    }

    private _readSeries(kind: "solar" | "price") {
        return this._windowSlots.map((slot) => {
            const point = this.forecastPoints.get(slot.id);
            const value = point === undefined
                ? null
                : kind === "solar" ? point.solarWh : point.price;
            return { slot, value: value ?? 0 };
        });
    }

    private _toBarPct(value: number, max: number): number {
        if (max <= 0) {
            return 0;
        }

        return Math.max(Math.min(Math.abs(value) / max, 1) * 100, MIN_BAR_PCT);
    }

    /** A time on the drag readout, naming its day when the band spans more than one. */
    private _formatTime(atMs: number): string {
        return formatScheduleSpanTime(atMs, this._spanClock, this.locale, this.timeZone);
    }

    private _getPresentation(lane: EntityDayBandLane, run: { action: EntityScheduleAction }) {
        return resolveLaneRunPresentation(lane, run, this.localize);
    }

    /** The span the tracks are drawn across: the whole day, or the host's crop. */
    private get _windowStartMs(): number {
        return this.windowStartMs ?? this.day.startMs;
    }

    private get _windowEndMs(): number {
        return this.windowEndMs ?? this.day.endMs;
    }

    /**
     * A moment's place along the track, clamped to the window's own edges.
     *
     * Widths are the difference between two of these rather than a duration
     * scaled on its own, so a run that starts before the window or ends after
     * it is cropped to what is visible instead of overflowing by however much
     * of it fell outside.
     */
    private _toPercent(atMs: number): number {
        const durationMs = this._windowEndMs - this._windowStartMs;
        if (durationMs <= 0) {
            return 0;
        }

        return Math.max(0, Math.min((atMs - this._windowStartMs) / durationMs, 1)) * 100;
    }

    private _toWidthPercent(startMs: number, endMs: number): number {
        return Math.max(0, this._toPercent(endMs) - this._toPercent(startMs));
    }

    private _toSlotWidthPercent(slot: { startMs: number; endMs: number }): number {
        return this._toWidthPercent(slot.startMs, slot.endMs);
    }

    private _emitBlockSelect(laneKey: string, block: EntityScheduleBlock): void {
        if (block.isPast) {
            this._emitLaneSelect(laneKey);
            return;
        }

        this.dispatchEvent(new CustomEvent<EntityDayBandBlockSelectDetail>("entity-day-band-block-select", {
            bubbles: true,
            composed: true,
            detail: { laneKey, blockKey: block.key },
        }));
    }

    private _emitLaneSelect(laneKey: string): void {
        this.dispatchEvent(new CustomEvent<EntityDayBandLaneSelectDetail>("entity-day-band-lane-select", {
            bubbles: true,
            composed: true,
            detail: { laneKey },
        }));
    }

    private _emitTimeHover(atMs: number | null): void {
        if (atMs === this._lastHoverMs) {
            return;
        }

        this._lastHoverMs = atMs;
        this.dispatchEvent(new CustomEvent<EntityDayBandTimeHoverDetail>("entity-day-band-time-hover", {
            bubbles: true,
            composed: true,
            detail: { atMs },
        }));
    }

    private _emitGapSelect(laneKey: string, startMs: number, limitMs: number): void {
        this.dispatchEvent(new CustomEvent<EntityDayBandGapSelectDetail>("entity-day-band-gap-select", {
            bubbles: true,
            composed: true,
            detail: { laneKey, startMs, limitMs },
        }));
    }
}
