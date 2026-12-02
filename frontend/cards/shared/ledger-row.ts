import { css } from "lit";

/**
 * A ledger row's look: a label after a rail in its colour, its figures, and
 * the value chips, the actual flat and the forecast hatched.
 *
 * Shared by the solar inspector's ledger and `helman-correction-layers`, which
 * draws its rows in its own shadow root, so the corrections and the rows
 * beside them draw chips from one definition. The column widths and the
 * figures' sizes are CSS variables, which cross the shadow boundary: `--cw` a
 * value column, `--correction-cw` the corrections' change column, and
 * `--ledger-label-size` and `--ledger-value-size` for a narrow card.
 */

/** The tinted fill that marks a value chip as forecast (hatched) or actual (flat). */
export function chipFill(color: string, forecast: boolean): string {
  return forecast
    ? `repeating-linear-gradient(-45deg, color-mix(in srgb, ${color} 42%, transparent) 0px, color-mix(in srgb, ${color} 42%, transparent) 3px, transparent 3px, transparent 7px)`
    : `color-mix(in srgb, ${color} 34%, transparent)`;
}

export const ledgerRowStyles = css`
  .ledger-column,
  .ledger-empty {
    box-sizing: border-box;
    width: var(--cw, 92px);
  }

  .ledger-column.correction {
    width: var(--correction-cw, 118px);
  }

  .ledger-column {
    padding-right: 7px;
    text-align: right;
    font-size: 0.69rem;
    color: var(--secondary-text-color);
    text-transform: lowercase;
  }

  .metric-label {
    display: flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
    font-size: var(--ledger-label-size, 0.82rem);
    line-height: 1.2;
    color: color-mix(in srgb, var(--primary-text-color) 82%, transparent);
    overflow-wrap: anywhere;
  }

  .metric-label::before {
    content: "";
    flex: none;
    width: 3px;
    height: 16px;
    border-radius: 2px;
    background: var(--rail, transparent);
  }

  .metric-value {
    color: var(--primary-text-color);
    font-weight: 700;
    font-size: var(--ledger-value-size, 0.9rem);
    line-height: 1.35;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }

  /* A fixed width, so a chip's width says nothing; a figure too long for it
     widens its own chip rather than being cut. */
  .metric-chip {
    box-sizing: border-box;
    min-width: var(--cw, 92px);
    padding: 1px 7px;
    border-radius: 4px;
    text-align: right;
  }

  /* The day-total counterpart of the chart's partial-bucket scrim: a sum
     whose series has an interior hole is real but short, so it keeps its
     own colour rather than being greyed out like a genuinely missing value
     -- only the mark says it should be read as a lower bound. */
  .incomplete-mark {
    color: var(--secondary-text-color);
    font-weight: 700;
    margin-left: 1px;
  }
`;
