import { css } from "lit";

/**
 * The form and card styles the Helman config surfaces share.
 *
 * Lifted out of `helman-config-editor`'s one big `static styles` block when the
 * optimizer card became a mountable element of its own. Two elements now draw
 * the same markup -- the config panel and `<helman-optimizer-editor>` -- and a
 * copy of these rules in each would drift the moment either got a tweak.
 *
 * Selectors the optimizer element never renders (`.nested-card`,
 * `details.section-card`) are kept in the rules they were written with rather
 * than split out: they cost the element nothing, and splitting a shared
 * declaration block is how the two surfaces would start looking different.
 */
/**
 * The one field look: a label row (label and its ?) above a rounded box.
 *
 * Its own export because `helman-entity-group` draws a field in a shadow
 * root of its own, and has to look exactly like the fields beside it.
 */
export const fieldStyles = css`
    .field {
        display: grid;
        gap: 8px;
        align-content: start;
        min-width: 0;
    }

    .field label {
        font-weight: 500;
        font-size: 0.93rem;
    }

    /* One label-row height (the ? button's), so every box in a grid row starts at the same y. */
    .field > label,
    .field-label-row {
        min-height: 18px;
    }

    .field-label-row {
        display: flex;
        align-items: center;
        gap: 6px;
    }

    /* The ? sits right after the label text, not at the far end of the row. */
    .field-label-row label {
        flex: 0 1 auto;
        min-width: 0;
    }

    .help-btn {
        flex-shrink: 0;
        width: 18px;
        height: 18px;
        border-radius: 50%;
        border: 1px solid var(--secondary-text-color);
        background: transparent;
        color: var(--secondary-text-color);
        cursor: pointer;
        font: inherit;
        font-size: 0.72rem;
        font-weight: 700;
        line-height: 1;
        padding: 0;
        display: inline-flex;
        align-items: center;
        justify-content: center;
    }

    .help-btn:hover {
        border-color: var(--primary-color);
        color: var(--primary-color);
        background: rgba(3, 169, 244, 0.08);
    }

    .helper {
        color: var(--secondary-text-color);
        font-size: 0.86rem;
        line-height: 1.4;
    }

    /*
     * An HA picker (ha-entity-picker, the icon ha-selector) in Helman's box.
     *
     * Their field is ha-picker-field, which exports no ::part and pins its own
     * height (56px) on the item inside it; what it does read from outside are
     * theme custom properties. So its own fill and underline go transparent,
     * its floating label goes transparent too (it stays in the DOM, where it
     * names the control for a screen reader), and the box is drawn on the
     * host. The clip keeps HA's ripple and focus line inside the rounded
     * corners; the list it opens is a top-layer popover, which no clip reaches.
     */
    .picker-box {
        display: block;
        box-sizing: border-box;
        width: 100%;
        min-width: 0;
        max-width: 100%;
        border-radius: 12px;
        border: 1px solid var(--divider-color);
        background: var(--secondary-background-color);
        overflow: hidden;
        --ha-color-form-background: transparent;
        --ha-color-form-background-disabled: transparent;
        --ha-color-border-neutral-loud: transparent;
        --mdc-select-label-ink-color: transparent;
    }

    .picker-box:focus-within {
        border-color: var(--primary-color);
    }

    /* A few values as buttons in one box: see renderChoiceField. As tall as
       the boxes beside it. */
    .choice-buttons {
        display: inline-flex;
        justify-self: start;
        max-width: 100%;
        min-height: 58px;
        box-sizing: border-box;
        border-radius: 12px;
        border: 1px solid var(--divider-color);
        background: var(--secondary-background-color);
        overflow: hidden;
    }

    .choice-buttons button {
        flex: 0 1 auto;
        min-width: 0;
        padding: 0 16px;
        border: none;
        border-left: 1px solid var(--divider-color);
        background: transparent;
        color: var(--primary-text-color);
        font: inherit;
        cursor: pointer;
    }

    .choice-buttons button:first-child {
        border-left: none;
    }

    .choice-buttons button:hover:not(:disabled) {
        background: rgba(127, 127, 127, 0.08);
    }

    .choice-buttons button[aria-pressed="true"] {
        background: rgba(3, 169, 244, 0.16);
        color: var(--primary-color);
        font-weight: 600;
    }

    .choice-buttons button:disabled {
        cursor: default;
        color: var(--secondary-text-color);
    }

    .choice-buttons button:focus-visible {
        outline: 2px solid var(--primary-color);
        outline-offset: -2px;
    }
`;

export const configFormStyles = css`
    * {
        box-sizing: border-box;
    }

    ${fieldStyles}

    .actions button,
    .inline-actions button,
    .list-actions button,
    .add-button {
        border: 1px solid var(--divider-color);
        background: var(--card-background-color);
        color: var(--primary-text-color);
        padding: 10px 14px;
        border-radius: 999px;
        cursor: pointer;
        font: inherit;
        transition: background 0.2s ease, border-color 0.2s ease;
    }

    .actions button:hover,
    .inline-actions button:hover,
    .list-actions button:hover,
    .add-button:hover {
        background: rgba(127, 127, 127, 0.08);
    }

    .actions button.primary,
    .add-button.primary {
        background: var(--primary-color);
        border-color: var(--primary-color);
        color: var(--text-primary-color, white);
    }

    .actions button.primary:hover,
    .add-button.primary:hover {
        filter: brightness(1.03);
    }

    .actions button.danger,
    .inline-actions button.danger,
    .list-actions button.danger {
        border-color: var(--error-color);
        color: var(--error-color);
    }

    .actions button:disabled,
    .inline-actions button:disabled,
    .list-actions button:disabled,
    .add-button:disabled {
        opacity: 0.55;
        cursor: not-allowed;
    }

    /* The same pill, shrunk to its glyph. Removing is the one action every list
       row carries, and a text pill per row crowded the summary lines they sit
       in -- so the text goes and the label moves to title/aria-label. */
    .actions button.icon,
    .inline-actions button.icon,
    .list-actions button.icon {
        padding: 6px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
    }

    .actions button.icon .icon-button-glyph,
    .inline-actions button.icon .icon-button-glyph,
    .list-actions button.icon .icon-button-glyph {
        width: 18px;
        height: 18px;
        fill: currentColor;
    }

    /* The grip ha-sortable drags a list item by. touch-action: none is what
       lets a drag beat the page's own scroll on a touch screen. */
    .sortable-handle {
        display: inline-flex;
        align-items: center;
        flex-shrink: 0;
        cursor: grab;
        color: var(--secondary-text-color);
        touch-action: none;
    }

    .sortable-handle:active {
        cursor: grabbing;
    }

    .sortable-handle-glyph {
        width: 18px;
        height: 18px;
        fill: currentColor;
    }

    /* SortableJS puts these on the item being dragged and on the gap it will
       land in. ha-sortable ships its own copy, but into the light DOM of
       whichever tree it is in -- so a card that adopts these styles is not
       relying on HA having styled them for us. */
    .sortable-ghost {
        opacity: 0.4;
        border-radius: 12px;
        box-shadow: 0 0 0 2px var(--primary-color);
    }

    .sortable-chosen {
        cursor: grabbing;
    }

    details.section-card,
    .list-card,
    .nested-card {
        border: 1px solid var(--divider-color);
        border-radius: 18px;
        background: var(--card-background-color);
    }

    /* Collapsible appliance cards */
    details.list-card {
        padding: 0;
    }

    details.list-card > summary {
        list-style: none;
        cursor: pointer;
        padding: 14px 16px;
        border-radius: 18px;
        transition: border-radius 0.15s ease;
        user-select: none;
    }

    details.list-card[open] > summary {
        border-radius: 18px 18px 0 0;
        border-bottom: 1px solid var(--divider-color);
    }

    details.list-card > summary::-webkit-details-marker {
        display: none;
    }

    .appliance-summary-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
    }

    .appliance-summary-left {
        display: flex;
        align-items: center;
        gap: 8px;
        min-width: 0;
    }

    .appliance-chevron {
        flex-shrink: 0;
        width: 16px;
        height: 16px;
        fill: var(--secondary-text-color);
        transition: transform 0.2s ease;
        transform: rotate(0deg);
        margin-left: 4px;
    }

    details.list-card[open] > summary .appliance-chevron {
        transform: rotate(90deg);
    }

    .appliance-body {
        padding: 16px;
        display: grid;
        gap: 14px;
    }

    /* A borderless glyph button, so renaming sits beside the name without
       competing with the actions on the other end of the row. */
    .icon-button {
        border: none;
        background: none;
        padding: 2px;
        display: inline-flex;
        align-items: center;
        cursor: pointer;
        border-radius: 6px;
        opacity: 0.6;
        transition: opacity 0.15s ease, background 0.15s ease;
    }

    .icon-button:hover {
        opacity: 1;
        background: rgba(127, 127, 127, 0.12);
    }

    .icon-button-glyph {
        width: 15px;
        height: 15px;
        fill: var(--secondary-text-color);
    }

    .field-grid {
        display: grid;
        gap: 16px;
        grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
    }

    .field-grid > * {
        min-width: 0;
    }

    /* Two columns that shrink with the section, one on a phone. */
    .field-grid--two {
        grid-template-columns: repeat(2, minmax(0, 1fr));
    }

    @media (max-width: 600px) {
        .field-grid--two {
            grid-template-columns: minmax(0, 1fr);
        }
    }

    .field-grid--roomy {
        grid-template-columns: repeat(auto-fit, minmax(min(320px, 100%), 1fr));
    }

    .field input,
    .field select,
    .field textarea {
        width: 100%;
        border-radius: 12px;
        border: 1px solid var(--divider-color);
        background: var(--secondary-background-color);
        color: var(--primary-text-color);
        padding: 12px 14px;
        font: inherit;
    }

    /* As tall as an HA picker box (see .picker-box: HA's 56px field plus
       its border), so a row that mixes the two lines up. The picker cannot
       be made shorter, so these grow. */
    .field input:not([type="checkbox"]),
    .field select {
        min-height: 58px;
    }

    .number-input-wrap {
        display: grid;
        grid-template-columns: minmax(0, 1fr) auto;
        align-items: stretch;
    }

    .number-input-wrap input:not(:last-child) {
        border-top-right-radius: 0;
        border-bottom-right-radius: 0;
    }

    .number-input-suffix {
        display: inline-flex;
        align-items: center;
        padding: 0 12px;
        border: 1px solid var(--divider-color);
        border-left: 0;
        border-top-right-radius: 12px;
        border-bottom-right-radius: 12px;
        background: var(--secondary-background-color);
        color: var(--secondary-text-color);
        font-size: 0.9rem;
        white-space: nowrap;
    }

    .field textarea {
        min-height: 120px;
        resize: vertical;
    }

    .field ha-selector {
        display: block;
        width: 100%;
        min-width: 0;
        max-width: 100%;
    }

    /* Any number of them can be on, so each one that is carries a tick. */
    .day-classes button[aria-pressed="true"]::before {
        content: "✓ ";
    }

    .day-classes button {
        white-space: nowrap;
    }

    @media (max-width: 600px) {
        .day-classes button {
            padding-inline: 8px;
        }
    }

    /* A short fact on an item's header line, such as a device's role or an optimizer's window. */
    .device-badge,
    .summary-chip {
        border-radius: 999px;
        padding: 2px 8px;
        font-size: 0.78rem;
        border: 1px solid var(--divider-color);
        color: var(--secondary-text-color);
        white-space: nowrap;
    }

    .list-card,
    .nested-card {
        padding: 16px;
    }

    .card-title {
        display: grid;
        gap: 4px;
    }

    .card-title strong {
        font-size: 1rem;
    }

    .card-subtitle {
        color: var(--secondary-text-color);
        font-size: 0.88rem;
    }

    .inline-actions,
    .list-actions {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
        align-items: center;
    }

    .summary-toggle {
        display: inline-flex;
        align-items: center;
    }

    .summary-toggle ha-switch {
        --mdc-theme-secondary: var(--primary-color);
    }

    pre.raw-preview {
        margin: 0;
        padding: 14px;
        border-radius: 14px;
        background: var(--secondary-background-color);
        overflow: auto;
        white-space: pre-wrap;
        font-size: 0.84rem;
        line-height: 1.45;
    }

    .help-overlay {
        position: fixed;
        inset: 0;
        background: rgba(0, 0, 0, 0.45);
        z-index: 9999;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 20px;
    }

    .help-dialog {
        background: var(--card-background-color);
        border-radius: 18px;
        padding: 22px 24px;
        max-width: 480px;
        width: 100%;
        box-shadow: 0 8px 32px rgba(0, 0, 0, 0.24);
    }

    .help-dialog-header {
        display: flex;
        justify-content: space-between;
        align-items: flex-start;
        gap: 12px;
        margin-bottom: 14px;
    }

    .help-dialog-header strong {
        font-size: 1.05rem;
        line-height: 1.3;
    }

    .help-dialog-close {
        flex-shrink: 0;
        border: 1px solid var(--divider-color);
        background: var(--card-background-color);
        color: var(--primary-text-color);
        width: 28px;
        height: 28px;
        border-radius: 50%;
        cursor: pointer;
        font: inherit;
        font-size: 0.9rem;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        padding: 0;
    }

    .help-dialog-close:hover {
        background: rgba(127, 127, 127, 0.08);
    }

    .help-dialog-body {
        white-space: pre-line;
        color: var(--secondary-text-color);
        line-height: 1.55;
        margin: 0;
        font-size: 0.93rem;
    }

    .help-dialog-body + .help-dialog-body {
        margin-top: 10px;
    }

    /* The per-item Visual / YAML switch and its editor -- see item-yaml.ts. */

    .mode-toggle {
        display: inline-flex;
        align-items: center;
        gap: 2px;
        padding: 2px;
        border: 1px solid var(--divider-color);
        border-radius: 999px;
        background: var(--card-background-color);
    }

    .mode-toggle button {
        border: none;
        background: transparent;
        color: var(--secondary-text-color);
        padding: 4px 10px;
        border-radius: 999px;
        cursor: pointer;
        font: inherit;
        font-size: 0.76rem;
        font-weight: 600;
    }

    .mode-toggle button:hover {
        background: rgba(127, 127, 127, 0.08);
    }

    .mode-toggle button.active {
        background: rgba(3, 169, 244, 0.12);
        color: var(--primary-color);
    }

    .mode-toggle button.active:hover {
        background: rgba(3, 169, 244, 0.16);
    }

    .yaml-surface {
        display: grid;
        gap: 12px;
    }

    .yaml-field ha-yaml-editor {
        display: block;
        --code-mirror-height: clamp(320px, 58vh, 720px);
        --code-mirror-max-height: clamp(320px, 58vh, 720px);
    }

    .message {
        border: 1px solid var(--divider-color);
        border-radius: 16px;
        padding: 14px 16px;
        margin-bottom: 16px;
        background: var(--card-background-color);
    }

    .message.success {
        border-color: #2e7d32;
        background: rgba(46, 125, 50, 0.08);
    }

    .message.error {
        border-color: var(--error-color);
        background: rgba(244, 67, 54, 0.08);
    }

    .message.info {
        border-color: var(--primary-color);
        background: rgba(3, 169, 244, 0.08);
    }

    .energy-import-preview li,
    .energy-export-preview li {
        overflow-wrap: anywhere;
    }

    .message.warning {
        border-color: var(--warning-color, #ffa600);
        background: rgba(255, 166, 0, 0.08);
    }

    /* Collapsible sections and the list furniture inside them. Lifted from
       the config panel when the device card became an element the card
       bundle mounts too: the device form is drawn with them. */
    .issue-path {
        font-family: var(--code-font-family, monospace);
        font-size: 0.9rem;
    }

    /* Folded, a section is its header line alone; open, a divider runs edge to edge under it. */
    details.section-card > summary {
        list-style: none;
        cursor: pointer;
        padding: 14px 20px;
        font-size: 1.14rem;
        font-weight: 600;
        border-bottom: 1px solid transparent;
        border-radius: 18px;
        transition: border-color 0.15s ease;
        user-select: none;
    }

    details.section-card[open] > summary {
        border-bottom-color: var(--divider-color);
        border-radius: 18px 18px 0 0;
    }

    .section-summary-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
    }

    /* Everything after the title; only a phone treats it as one box. */
    .section-summary-end {
        display: contents;
    }

    .section-summary-left {
        display: flex;
        align-items: center;
        gap: 8px;
        min-width: 0;
    }

    .section-icon {
        flex-shrink: 0;
        width: 20px;
        height: 20px;
        fill: var(--primary-color);
        opacity: 0.85;
    }

    .section-summary-label {
        min-width: 0;
    }

    /* What the section is set to, as a "More settings" row shows it: right-aligned, one line. */
    /* Zero basis and width: a long summary never widens the section, it ellipsizes. */
    .section-summary-value {
        flex: 1 1 0;
        width: 0;
        min-width: 0;
        text-align: right;
        color: var(--secondary-text-color);
        font-size: 0.86rem;
        font-weight: 400;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .section-summary-badge,
    .section-summary-controls {
        display: flex;
        align-items: center;
        flex-shrink: 0;
    }

    .section-chevron {
        flex-shrink: 0;
        width: 18px;
        height: 18px;
        fill: var(--secondary-text-color);
        transition: transform 0.2s ease;
        transform: rotate(0deg);
    }

    /* On a phone the title keeps the first line, and what follows it goes under it as a whole when it does not fit beside it. */
    @media (max-width: 600px) {
        .section-summary-row {
            flex-wrap: wrap;
            row-gap: 8px;
            /* The one-line summary must not widen the grids around the section. */
            contain: inline-size;
        }

        .section-summary-end {
            display: flex;
            flex: 1 1 auto;
            align-items: center;
            justify-content: flex-end;
            gap: 12px;
            min-width: 0;
        }

        /* Its own width counts for the wrap; only a line of its own that is still too short ellipsizes it. */
        .section-summary-value {
            flex: 1 1 auto;
            width: auto;
        }
    }

    details.section-card[open] > summary .section-chevron {
        transform: rotate(90deg);
    }

    details.section-card > summary::-webkit-details-marker {
        display: none;
    }

    .section-content {
        display: grid;
        gap: 16px;
        padding: 18px 20px 20px;
    }

    /* The dashed last leaf of a list, which adds to it: see renderAddLeaf. */
    .add-leaf {
        justify-self: start;
        padding: 10px 14px;
        border: 1px dashed var(--divider-color);
        border-radius: 12px;
        background: transparent;
        color: var(--primary-text-color);
        font: inherit;
        cursor: pointer;
    }

    .add-leaf:hover {
        border-color: var(--primary-color);
    }

    /*
     * A list item as one line: drag handle, its fields, a remove button; no
     * card around it. A list puts its column heads above in a .slim-head row.
     */
    .slim-list,
    .slim-rows {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        gap: 10px;
    }

    .slim-row {
        display: grid;
        grid-template-columns: 18px minmax(0, 1fr) 36px;
        gap: 10px;
        align-items: center;
    }

    .slim-row.import-window-row {
        grid-template-columns: 18px repeat(3, minmax(0, 1fr)) 36px;
    }

    /* On a phone the three values share what is left of one line: tighter boxes, no clock
       glyph, and no unit, which is the field above the list. */
    @media (max-width: 600px) {
        .slim-row.import-window-row {
            grid-template-columns: 18px repeat(2, minmax(0, 1.3fr)) minmax(0, 1fr) 32px;
            gap: 6px;
        }

        .import-window-row .field input {
            min-width: 0;
            padding-inline: 8px;
        }

        .import-window-row input::-webkit-calendar-picker-indicator {
            display: none;
        }

        .import-window-row .number-input-wrap {
            grid-template-columns: minmax(0, 1fr);
        }

        .import-window-row .number-input-wrap input {
            border-radius: 12px;
        }

        .import-window-row .number-input-suffix {
            display: none;
        }
    }

    .slim-head {
        color: var(--secondary-text-color);
        font-size: 0.86rem;
    }

    /* A slim row's or a folded row's remove is the bare icon, no pill around it. */
    .slim-row .list-actions button.icon,
    .group-row .list-actions button.icon,
    .more-row-actions button.icon {
        border-color: transparent;
        background: transparent;
    }

    .slim-head-cell {
        display: flex;
        align-items: center;
        gap: 6px;
    }

    /* The "More settings" heading and its folded rows: see renderMoreSettings. */
    .more-settings {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        gap: 12px;
    }

    /* A row that follows the list in the section, not in it, keeps the list's spacing. */
    .more-settings + details.more-row {
        margin-top: -4px;
    }

    .more-settings-heading {
        padding-top: 14px;
        border-top: 1px solid var(--divider-color);
        color: var(--secondary-text-color);
        font-size: 0.9rem;
    }

    /* Nothing above it to set off: no divider under the section's own. */
    .section-content > .more-settings:first-child .more-settings-heading {
        padding-top: 0;
        border-top: none;
    }

    /* A "More settings" row: its title, what it is set to, and a chevron; it opens in place. */
    details.more-row {
        border: 1px solid var(--divider-color);
        border-radius: 12px;
    }

    details.more-row > summary {
        /* A long one-line title must not widen the grids around the row. */
        contain: inline-size;
        list-style: none;
        display: flex;
        align-items: center;
        gap: 12px;
        min-height: 40px;
        padding: 8px 14px;
        cursor: pointer;
        user-select: none;
    }

    details.more-row > summary::-webkit-details-marker {
        display: none;
    }

    /* As wide as it is, and ellipsized only where the row has no room for it. */
    .more-row-title {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    /* Its ? sits against the title, not a gap away. */
    .more-row-title + .help-btn {
        margin-left: -6px;
    }

    .more-row-actions {
        flex-shrink: 0;
    }

    .more-row-summary {
        flex: 1 1 0;
        width: 0;
        min-width: 0;
        text-align: right;
        color: var(--secondary-text-color);
        font-size: 0.86rem;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .more-row-chevron {
        flex-shrink: 0;
        width: 18px;
        height: 18px;
        fill: var(--secondary-text-color);
        transition: transform 0.2s ease;
    }

    details.more-row[open] > summary .more-row-chevron {
        transform: rotate(90deg);
    }

    /* On a phone a row with actions has no room for its summary beside the title: it gets its own line under it. */
    @media (max-width: 600px) {
        details.more-row > summary:has(.more-row-actions) {
            flex-wrap: wrap;
            row-gap: 2px;
        }

        details.more-row > summary:has(.more-row-actions) .more-row-title {
            flex: 1 1 0;
        }

        details.more-row > summary:has(.more-row-actions) .more-row-summary {
            order: 1;
            flex: 0 0 100%;
            width: auto;
            text-align: left;
        }

        /* Under the name, not under the drag handle. */
        details.more-row > summary:has(.sortable-handle):has(.more-row-actions) .more-row-summary {
            padding-left: 30px;
            box-sizing: border-box;
        }
    }

    .more-row-body {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        gap: 14px;
        padding: 2px 14px 14px;
    }

    .toggle-field {
        display: block;
    }

    .toggle-field .field-label-row .toggle-label {
        flex: 1;
        min-width: 0;
    }

    .toggle-field .toggle-label {
        display: flex;
        align-items: center;
        min-height: 58px;
        width: 100%;
        box-sizing: border-box;
        padding: 12px 14px;
        border-radius: 12px;
        border: 1px solid var(--divider-color);
        background: var(--secondary-background-color);
        color: var(--primary-text-color);
    }

    /* A labelled switch: title and description on the left, the switch on
       the right, the whole row a click target. See renderToggleRow. */
    .toggle-row {
        display: flex;
        align-items: center;
        gap: 12px;
        min-height: 58px;
        padding: 10px 14px;
        border-radius: 12px;
        border: 1px solid var(--divider-color);
        background: var(--secondary-background-color);
        color: var(--primary-text-color);
        cursor: pointer;
    }

    .toggle-row.disabled {
        cursor: default;
    }

    .toggle-row-text {
        flex: 1;
        min-width: 0;
        display: grid;
        gap: 2px;
    }

    .toggle-row-title {
        display: flex;
        align-items: center;
        gap: 6px;
        font-weight: 600;
        font-size: 0.93rem;
    }

    .toggle-row-description {
        color: var(--secondary-text-color);
        font-size: 0.86rem;
        line-height: 1.4;
    }

    /* The switch's own label slot names it for a screen reader; the title
       beside it is what the eye reads, so the slot takes no room. */
    .toggle-row ha-switch::part(label),
    .summary-toggle ha-switch::part(label) {
        margin: 0;
        padding: 0;
    }

    .visually-hidden {
        position: absolute;
        width: 1px;
        height: 1px;
        overflow: hidden;
        clip-path: inset(50%);
        white-space: nowrap;
    }

    .list-stack {
        display: grid;
        gap: 14px;
    }

    .card-header {
        display: flex;
        justify-content: space-between;
        gap: 12px;
        align-items: center;
        margin-bottom: 14px;
    }

    .inline-note {
        color: var(--secondary-text-color);
        font-size: 0.9rem;
    }

    /* The × that ends a removable chip. */
    .chip-remove {
        padding: 4px;
        border: 0;
        border-radius: 999px;
        background: none;
        color: var(--secondary-text-color);
        font: inherit;
        cursor: pointer;
    }

    .chip-remove ha-icon {
        --mdc-icon-size: 14px;
        display: flex;
        color: inherit;
    }

    .chip-remove:hover {
        color: var(--primary-text-color);
    }

    .chip-remove:focus-visible {
        outline: 2px solid var(--primary-color);
    }

    .section-footer {
        display: flex;
        justify-content: flex-start;
        margin-top: 4px;
    }
`;
