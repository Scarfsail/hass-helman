import type { LovelaceCardConfig } from "../../types/ha";
import type { SeriesKey } from "./inspector-day-model";

export interface HelmanSolarInspectorCardConfig extends LovelaceCardConfig {
    /** When true, the card background is transparent. Default: false. */
    transparent_background?: boolean;
    /**
     * Solar power at or above which a slot counts as carrying sun energy, in
     * watts. Sets which hours the window control's Sun fits. Default: 100.
     */
    daylight_threshold_w?: number;
    /**
     * Internal, for the config editor's Diagnostics embeds, and not a documented
     * card option: open on today's sun hours, or on the whole of today, without
     * following the clock. Unset, the card opens on 12 hours following now.
     */
    opening_window?: "sun" | "day";
    /**
     * Slot width the chart is bucketed into when the card first opens, in
     * minutes. One of 15, 30 or 60. The window control still overrides it at
     * runtime. When unset the width is chosen from the page width — a phone opens
     * at 60, a laptop at 30.
     */
    slot_minutes?: 15 | 30 | 60;
    /**
     * When true, the bias-correction diagnostics are visible from the moment the
     * card opens: the forecast before each correction as dashed lines on the
     * chart, the correction-impact strip below it, and in the selected-slot
     * detail the fitted per-slot factor (the actual-over-forecast bias ratio)
     * and the training-contribution table. A click on the forecast-corrections
     * tile or the strip's own switch still hides them again at runtime.
     * Default: false.
     */
    show_bias_ratio?: boolean;
    /**
     * When true, the forecast corrections are not rendered, in the daily
     * totals, the selected-slot detail or the span totals. It is shown
     * otherwise, whatever `chart_series` lists. Default: false.
     */
    hide_corrections?: boolean;
    /**
     * When true, a chart column whose data is incomplete — a slot the sensor
     * behind one of its series published nothing for — is drawn dimmed, so a
     * column that is short of readings cannot be read as one that was genuinely
     * low. Default: true.
     *
     * Turning it off removes only the dimming. The daily total of an incomplete
     * series still carries its marker, and the selected-slot panel still names
     * what is missing: those state a number's limits rather than colouring the
     * chart, and a total that quietly reads low is the thing worth knowing
     * whatever the chart looks like.
     */
    dim_incomplete_slots?: boolean;
    /**
     * When true, the scheduled-actions row below the chart is not rendered.
     * A hard hide: there is no runtime control that brings it back.
     * Default: false.
     */
    hide_schedule_strip?: boolean;
    /**
     * When true, the import/export price rails are not rendered — and with them
     * the slot detail's price tiles, which are fed by the rails. Default: false.
     */
    hide_price_strip?: boolean;
    /**
     * When true, the money rails are not rendered, and neither are the money
     * tiles in the daily totals and in the selected-slot detail. Default: false.
     */
    hide_money_strip?: boolean;
    /**
     * When true, the month and year views are not offered. A hard hide: there is
     * no runtime control that brings them back. Default: false.
     */
    hide_aggregate_views?: boolean;
    /**
     * When true, the card is set up to judge the house consumption forecast:
     * the day pills compare each past day's actual house energy with what was
     * predicted for it, and the daily totals and the selected-slot detail show
     * the forecast error (actual minus predicted). Default: false.
     */
    house_focus?: boolean;
    /**
     * The day-chart series the card may draw. When unset every series is drawn.
     * A series left out is not drawn, has no legend tile and no metric row, and
     * no runtime control brings it back — so a card listing only the solar
     * series reads as a solar chart rather than as a dashboard card with four
     * rows switched off.
     */
    chart_series?: SeriesKey[];
    /**
     * How wide a day is in the day ribbon on a phone, in px, from 48 to 160: the
     * narrower, the more days fit. Default: 72.
     */
    phone_day_width?: number;
}
