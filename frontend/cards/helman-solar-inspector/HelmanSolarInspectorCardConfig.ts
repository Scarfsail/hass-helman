import type { LovelaceCardConfig } from "../../types/ha";
import type { SeriesKey } from "./inspector-day-model";

export interface HelmanSolarInspectorCardConfig extends LovelaceCardConfig {
    /** When true, the card background is transparent. Default: false. */
    transparent_background?: boolean;
    /**
     * Solar power at or above which a slot counts as carrying sun energy, in
     * watts. Sets where the "hours with solar energy" view crops the day.
     * Default: 100.
     */
    daylight_threshold_w?: number;
    /**
     * Whether the "hours with solar energy" view is on when the card first opens.
     * The header toggle still overrides it at runtime. Default: true.
     */
    daylight_only_default?: boolean;
    /**
     * Slot width the chart is bucketed into when the card first opens, in
     * minutes. One of 15, 30 or 60. The header toggle still overrides it at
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
     * When true, the forecast-corrections tile is not rendered, in the daily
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
     * When true, the month-of-days ("D") and year-of-months ("M") view stops are
     * not rendered; the 15/30/60 day-view stops stay. A hard hide: there is no
     * runtime control that brings them back. Default: false.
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
     * A series left out is not drawn, has no legend tile and no metric tile, and
     * no runtime control brings it back — so a card listing only the solar
     * series reads as a solar chart rather than as a dashboard card with four
     * rows switched off.
     */
    chart_series?: SeriesKey[];
}
