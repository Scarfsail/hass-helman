/**
 * The one palette every inspector chart is drawn from.
 *
 * It lives in its own module rather than in `helman-solar-inspector.ts` only so
 * that the aggregate chart can share it without importing the card that mounts
 * it -- the map is the day view's, and the aggregate views take it as-is so the
 * two granularities cannot drift into two sets of colours for one quantity.
 *
 * `raw`, `slots`, `snow` and `live` are the solar forecast's correction layers,
 * shared by the forecast-corrections cells and the dashed lines the day chart
 * draws for them, so a layer reads as one colour wherever it shows.
 *
 * The pale `slots` and `snow` vanish as ink on a light theme, so their arrows
 * and bars there take `CORRECTION_LIGHT_INK` instead.
 *
 * `grid` is the *net* grid series the day chart draws as one signed band. Where
 * import and export are separate meters -- the money rows, the aggregate
 * views' six-meter panels -- they take `gridImport` and `gridExport`, because
 * two directions painted one colour say they are the same reading.
 */
import {
  BATT_COLOR,
  CHARGE_COLOR,
  DEFERRABLE_HOUSE_COLOR,
  DISCHARGE_COLOR,
  FORECAST_RAW_COLOR,
  GRID_COLOR,
  GRID_EXPORT_COLOR,
  GRID_IMPORT_COLOR,
  HOUSE_COLOR,
  NEUTRAL_COLOR,
  SOLAR_COLOR,
} from "../color-utils";

export const CHART_COLORS = {
  raw:             FORECAST_RAW_COLOR,
  slots:           "#a78bfa", // violet-400
  snow:            "#7fd8f0", // ice
  live:            "#fb7d64", // coral
  corrected:       SOLAR_COLOR,
  actual:          SOLAR_COLOR,
  house:           HOUSE_COLOR,
  houseDeferrable: DEFERRABLE_HOUSE_COLOR,
  battery:         BATT_COLOR,
  grid:            GRID_COLOR,
  gridImport:      GRID_IMPORT_COLOR,
  gridExport:      GRID_EXPORT_COLOR,
  impactPositive:  CHARGE_COLOR,
  impactNegative:  DISCHARGE_COLOR,
  unattributed:    NEUTRAL_COLOR,
} as const;

/** A correction layer's ink on a light theme, where its own colour is too pale to read. */
export const CORRECTION_LIGHT_INK = {
  slots: "#7c3aed", // violet-600
  snow:  "#0e7490", // cyan-700
  live:  CHART_COLORS.live,
} as const;

/**
 * Fill of a measured (actual) band -- low enough that a forecast outline reads
 * through it. Shared by the day chart, the aggregate views and the device
 * reports, so a measured quantity looks the same wherever it is drawn.
 */
export const ACTUAL_FILL_OPACITY = 0.45;
