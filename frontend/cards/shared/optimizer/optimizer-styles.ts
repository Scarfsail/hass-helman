import { css } from "lit";

/**
 * The rules the optimizer card's own markup needs, on top of
 * `configFormStyles`.
 *
 * Split from the form styles rather than merged into them because these follow
 * `optimizer-card.ts` / `optimizer-condition-groups.ts`: a change to what those
 * render belongs here, and a change to how a field looks belongs there.
 */
export const optimizerCardStyles = css`
    details.optimizer-card,
    details.optimizer-card > summary {
        border-radius: 12px;
    }

    details.optimizer-card[open] > summary {
        border-radius: 12px 12px 0 0;
    }

    details.optimizer-card > summary {
        padding: 10px 14px;
    }

    /* It writes nothing, so it steps back from the ones that do. */
    details.optimizer-card--disabled {
        opacity: 0.6;
    }

    /* The title gives way: a long list of appliance names ellipsizes, and the
       chips and controls keep their place. */
    details.optimizer-card .appliance-summary-left {
        flex: 1 1 0;
    }

    details.optimizer-card .card-title {
        min-width: 0;
        gap: 2px;
        /* The dialog's own line height is taller than the panel's. */
        line-height: normal;
    }

    details.optimizer-card .card-title > * {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    /* A requires_appliance provider planned later in the appliance section --
       the same warning palette the config editor's own tab counters use. */
    .optimizer-warning-badge {
        display: inline-flex;
        align-items: center;
        border-radius: 999px;
        padding: 2px 8px;
        font-size: 0.76rem;
        font-weight: var(--ha-font-weight-medium, 500);
        background: rgba(255, 152, 0, 0.12);
        color: #ef6c00;
        white-space: nowrap;
    }

    .summary-chips {
        display: flex;
        flex-wrap: wrap;
        justify-content: flex-end;
        gap: 6px;
    }

    /* The summary's right end: the mounter's controls and the card's own mode
       switch. */
    .summary-actions,
    .summary-actions > .list-actions {
        display: flex;
        align-items: center;
        flex-shrink: 0;
        gap: 10px;
    }

    .summary-actions .list-actions button.icon {
        border-color: transparent;
        background: transparent;
    }

    /* On a phone the title keeps the first line; the chips and the controls share the next. */
    @media (max-width: 600px) {
        details.optimizer-card .appliance-summary-row {
            flex-wrap: wrap;
            row-gap: 8px;
        }

        details.optimizer-card .appliance-summary-left {
            flex-basis: 100%;
        }

        .summary-chips {
            justify-content: flex-start;
        }

        .summary-actions {
            margin-left: auto;
        }
    }

    details.optimizer-card > .appliance-body {
        grid-template-columns: minmax(0, 1fr);
        padding: 14px 16px 16px;
    }

    /* A switch or a list of appliances takes the whole line. */
    .field-grid > .toggle-row,
    .field-grid > .controllable-targets {
        grid-column: 1 / -1;
    }

    /* "Runs when" and the sections under it. */
    .optimizer-heading {
        display: flex;
        align-items: center;
        gap: 6px;
        min-width: 0;
        min-height: 24px;
        font-size: 0.93rem;
    }

    .optimizer-heading > strong:first-child {
        flex-shrink: 0;
    }

    /* A target and, for a climate appliance, its mode, on one line. */
    .controllable-target-fields {
        display: flex;
        gap: 10px;
    }

    .controllable-target-fields > .field {
        flex: 1 1 0;
    }

    .controllable-target-fields > .climate-mode-field {
        flex: 0 0 140px;
    }

    @media (max-width: 600px) {
        .controllable-target-fields {
            flex-direction: column;
        }

        .controllable-target-fields > .climate-mode-field {
            flex-basis: auto;
        }
    }

    /* The EV chargers are a set, not an order: no handle to drag them by. */
    .slim-row.controllable-row {
        grid-template-columns: minmax(0, 1fr) 36px;
    }

    /* One wrapper for the groups, which is what ha-sortable drags the
       children of -- the heading and the add button are not list items. */
    .condition-group-list {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        gap: 12px;
    }

    /* An optional param object: its toggle, then the fields that only exist
       while it is on. */
    .optional-param-group {
        grid-column: 1 / -1;
        display: grid;
        grid-template-columns: subgrid;
        gap: 10px 16px;
    }

    .optional-param-group > .field-label-row {
        grid-column: 1 / -1;
    }

    .optional-param-group > .field-label-row label {
        display: flex;
        align-items: center;
        gap: 8px;
        font-weight: 500;
        font-size: 0.93rem;
    }

    /* A group's name and its pencil; a long name ellipsizes, the pencil stays. */
    .condition-group-title {
        display: flex;
        align-items: center;
        gap: 4px;
        min-width: 0;
    }

    .condition-group-name {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font-weight: var(--ha-font-weight-medium, 500);
    }

    .rename-condition-group {
        flex-shrink: 0;
    }

    .condition-group-name-input {
        font: inherit;
        font-weight: var(--ha-font-weight-medium, 500);
        padding: 2px 6px;
        min-width: 0;
        max-width: 100%;
    }
`;
