import { css } from "lit";
import { configFormStyles } from "../cards/shared/config/form-styles";
import { optimizerCardStyles } from "../cards/shared/optimizer/optimizer-styles";
import { deviceEditorStyles } from "../cards/shared/devices/helman-device-editor";
import { deviceEnergyStyles } from "../cards/shared/devices/device-energy";
import { hardwareProfileStyles } from "../cards/shared/devices/hardware-profile";

/**
 * Styles for the editor shell: layout, header, tabs, actions, issue board,
 * document-level YAML, and responsive layout.
 */
export const editorShellStyles = css`
  :host {
    display: block;
    min-height: 100%;
    background: var(--primary-background-color);
    color: var(--primary-text-color);
  }

  .page {
    max-width: 1240px;
    margin: 0 auto;
    padding: 24px 20px 48px;
  }

  .header {
    display: flex;
    justify-content: space-between;
    gap: 16px;
    align-items: flex-start;
    margin-bottom: 24px;
  }

  .title-block h1 {
    margin: 0 0 8px;
    font-size: 1.9rem;
    line-height: 1.2;
  }

  .title-block p {
    margin: 0;
    color: var(--secondary-text-color);
    max-width: 780px;
    line-height: 1.5;
  }

  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 12px;
    align-items: center;
    justify-content: flex-end;
  }

  .status-row {
    display: flex;
    flex-wrap: wrap;
    gap: 12px;
    align-items: center;
    margin-bottom: 16px;
  }

  .badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    border-radius: 999px;
    padding: 6px 12px;
    font-size: 0.88rem;
    border: 1px solid var(--divider-color);
    background: var(--card-background-color);
  }

  .badge.info {
    color: var(--secondary-text-color);
  }

  .tabs {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    margin-bottom: 20px;
  }

  .tabs button {
    border: 1px solid var(--divider-color);
    background: var(--card-background-color);
    color: var(--primary-text-color);
    border-radius: 999px;
    padding: 10px 16px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font: inherit;
  }

  .tabs button.active {
    border-color: var(--primary-color);
    color: var(--primary-color);
    background: rgba(3, 169, 244, 0.08);
  }

  .tab-count {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 22px;
    height: 22px;
    border-radius: 999px;
    padding: 0 6px;
    font-size: 0.78rem;
    background: rgba(127, 127, 127, 0.18);
    color: inherit;
  }

  .tab-count.errors {
    background: rgba(244, 67, 54, 0.12);
    color: var(--error-color);
  }

  .tab-count.warnings {
    background: rgba(255, 152, 0, 0.12);
    color: #ef6c00;
  }

  .tab-warning-dot {
    display: inline-block;
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background: var(--error-color, #db4437);
  }

  .issue-board {
    display: grid;
    gap: 14px;
    margin-bottom: 20px;
  }

  .issue-group {
    border: 1px solid var(--divider-color);
    border-radius: 16px;
    padding: 16px;
    background: var(--card-background-color);
  }

  .issue-group h3 {
    margin: 0 0 10px;
    font-size: 1rem;
  }

  .issue-group ul {
    margin: 0;
    padding-left: 18px;
    display: grid;
    gap: 8px;
  }

  .tab-body {
    display: grid;
    gap: 16px;
  }

  .tab-scope {
    display: grid;
    gap: 16px;
  }

  .scope-toolbar {
    display: flex;
    justify-content: flex-end;
    align-items: center;
    gap: 12px;
  }

  .tab-icon {
    flex-shrink: 0;
    width: 16px;
    height: 16px;
    fill: currentColor;
  }

  .yaml-field--document ha-yaml-editor {
    --code-mirror-height: clamp(420px, 72vh, 980px);
    --code-mirror-max-height: clamp(420px, 72vh, 980px);
  }

  .yaml-error {
    margin: 0;
  }

  @media (max-width: 900px) {
    .header {
      flex-direction: column;
    }

    .actions,
    .scope-toolbar {
      justify-content: flex-start;
    }
  }
`;

/** The Automation tab's "Add optimizer" menu. */
export const automationStyles = css`
  .add-optimizer {
    display: grid;
    justify-items: start;
    gap: 8px;
  }

  .add-optimizer-menu {
    display: grid;
    min-width: min(280px, 100%);
    border: 1px solid var(--divider-color);
    border-radius: 12px;
    background: var(--card-background-color);
    overflow: hidden;
  }

  .add-optimizer-menu button {
    display: grid;
    gap: 2px;
    padding: 10px 14px;
    border: none;
    border-top: 1px solid var(--divider-color);
    background: transparent;
    color: var(--primary-text-color);
    font: inherit;
    text-align: left;
    cursor: pointer;
  }

  .add-optimizer-menu button:first-child {
    border-top: none;
  }

  .add-optimizer-menu button:hover {
    background: rgba(127, 127, 127, 0.08);
  }

  .add-optimizer-description {
    color: var(--secondary-text-color);
    font-size: 0.86rem;
  }
`;

/**
 * Styles for the entities-only view filter.
 */
export const entitiesOnlyStyles = css`
  .entities-only-toggle {
    /* The toolbar packs to the right; this one control belongs on the left,
       away from the tab's YAML toggle it must not be mistaken for. */
    margin-right: auto;
  }

  /*
   * The entities-only view.
   *
   * Everything that is not an entity group goes away, and every container
   * left holding no group goes with it -- otherwise the view is a column of
   * empty section headings, which is the noise this exists to remove.
   *
   * :has() is what makes that possible without threading a "contains a
   * group" flag down every render path, and it is why the sections are forced
   * open by an attribute rather than by CSS: a closed details renders no
   * content at all, so :has() could not find a group inside one and every
   * collapsed section would hide itself.
   *
   * The guard against a group's *own* fields is the pair of rules at the end.
   * A group's slotted settings -- a polarity, a history-day count -- are not
   * in its shadow root; they are children of <helman-entity-group> in this
   * element's tree, which is exactly where .entities-only .field reaches.
   * Hiding them would leave every group showing a picker and a reading with
   * the settings that qualify it gone, which is the opposite of the point.
   */
  .entities-only .field,
  .entities-only .field-grid:not(:has(helman-entity-group)),
  .entities-only .device-form:not(:has(helman-entity-group)),
  .entities-only .list-stack:not(:has(helman-entity-group, .scope-yaml)),
  .entities-only .list-card:not(.scope-yaml):not(:has(helman-entity-group, .scope-yaml)),
  .entities-only details.section-card:not(.scope-yaml):not(:has(helman-entity-group, .scope-yaml)),
  .entities-only details.more-row:not(:has(helman-entity-group)),
  .entities-only .device-subsection:not(:has(helman-entity-group)),
  .entities-only .device-node:not(:has(helman-entity-group, .scope-yaml)),
  .entities-only .device-subheading,
  .entities-only helman-training-job-status,
  .entities-only .more-settings:not(:has(helman-entity-group)),
  .entities-only .more-settings-heading,
  .entities-only .add-leaf,
  .entities-only .add-child,
  .entities-only .add-optimizer,
  .entities-only .inline-note,
  .entities-only .toggle-row,
  .entities-only .section-footer,
  .entities-only .mode-toggle {
    display: none;
  }

  /* The daily energy list's label is not in a .field: it takes the field label look itself,
     and goes while the list holds no picker. */
  .daily-energy-label label {
    font-weight: 500;
    font-size: 0.93rem;
  }

  .entities-only .daily-energy-entities:not(:has(helman-entity-group)) .daily-energy-label {
    display: none;
  }

  /*
   * A device's children are on the tree below its card, not inside it. A
   * parent whose own card holds no group stays, as its summary only, so the
   * groups below it still read as its children.
   */
  .entities-only .device-node:has(helman-entity-group, .scope-yaml) > helman-device-editor > details.list-card.device-card {
    display: block;
  }

  .entities-only details.device-card:not(.scope-yaml):not(:has(helman-entity-group)) > .appliance-body {
    display: none;
  }

  .entities-only helman-entity-group .field,
  .entities-only helman-entity-group .field-grid {
    display: grid;
  }

  .entities-only helman-entity-group .toggle-field {
    display: block;
  }

  /*
   * A scope left in YAML mode is kept, editor and all.
   *
   * It renders a code editor instead of fields, so it holds no group and
   * every rule above would sweep it away -- and the rule that hides the
   * per-section mode toggles would take away the only control that could
   * switch it back. A user who left the Battery section in YAML mode and
   * later turns this view on to audit their entities would be shown a tab
   * with the battery silently missing from it and no way to find out.
   *
   * The promise is "nothing missed", not "nothing I can introspect". The
   * entity ids are right there in the YAML, so the honest answer is to show
   * the scope as it is and leave its toggle working.
   */
  .entities-only details.scope-yaml {
    display: block;
  }

  .entities-only .scope-yaml .yaml-surface,
  .entities-only .scope-yaml .yaml-field {
    display: grid;
  }

  .entities-only .scope-yaml > summary .mode-toggle {
    display: inline-flex;
  }

  /*
   * "There are no entities here", said only when it is true.
   *
   * The same :has() that hides the empty sections decides this, which is
   * what keeps the two from ever disagreeing: the message appears exactly
   * when every section on the tab has been hidden. Being a CSS question
   * rather than a piece of state also means it cannot flash before the first
   * inspection poll -- it is about whether the tab *configures* an entity,
   * not about whether a reading has arrived for one -- and a scope left in
   * YAML mode counts as content, because its entity ids are on screen even
   * though no group is.
   */
  .entities-only-empty {
    display: none;
  }

  .entities-only:not(:has(helman-entity-group, .scope-yaml)) > .entities-only-empty {
    display: block;
  }
`;

/**
 * The house modes list and the question before a mode is deleted.
 */
export const houseModesStyles = css`
  .house-modes {
    display: grid;
    gap: 10px;
  }

  .house-mode {
    display: grid;
    grid-template-columns: 18px 40px 40px minmax(0, 1fr) 36px;
    align-items: center;
    gap: 10px;
    padding: 12px;
    border: 1px solid var(--divider-color);
    border-radius: 12px;
    background: var(--card-background-color);
  }

  .house-mode--normal {
    grid-template-columns: 24px auto minmax(0, 1fr);
  }

  .house-mode--normal > ha-icon,
  .house-mode-look ha-icon {
    color: var(--mode-color);
  }

  .house-mode-look {
    position: relative;
    box-sizing: border-box;
    display: grid;
    place-items: center;
    width: 40px;
    height: 40px;
    overflow: hidden;
    border: 1px solid var(--divider-color);
    border-radius: 10px;
    background: var(--secondary-background-color);
  }

  .house-mode-look:focus-within {
    outline: 2px solid var(--primary-color);
  }

  /* Home Assistant's picker fills the box unseen: the icon under it shows the pick. */
  .house-mode-look ha-selector {
    position: absolute;
    inset: 0;
    opacity: 0;
  }

  .house-modes .house-mode-look input {
    box-sizing: border-box;
    width: 24px;
    height: 24px;
    min-height: 0;
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: none;
    outline: none;
    cursor: pointer;
  }

  .house-mode-look input::-webkit-color-swatch-wrapper {
    padding: 0;
  }

  .house-mode-look input::-webkit-color-swatch {
    border: 0;
    border-radius: 50%;
  }

  .house-mode-look input::-moz-color-swatch {
    border: 0;
    border-radius: 50%;
  }

  .house-modes .house-mode-name,
  .house-modes .new-house-mode {
    box-sizing: border-box;
    width: 100%;
    min-width: 0;
    min-height: 40px;
    padding: 6px 12px;
    border: 1px solid var(--divider-color);
    border-radius: 10px;
    background: var(--secondary-background-color);
    color: var(--primary-text-color);
    font: inherit;
  }

  .house-mode .list-actions button.icon {
    border-color: transparent;
    background: transparent;
  }

  .house-mode-forecast {
    grid-column: 2 / -1;
    display: flex;
    align-items: center;
    gap: 10px;
    cursor: pointer;
  }

  .house-mode > .house-mode-devices {
    grid-column: 2 / -1;
  }

  .house-mode-devices {
    min-width: 0;
    grid-template-columns: minmax(0, 1fr);
    display: grid;
    gap: 8px;
    font-size: 0.93rem;
  }

  .house-mode-devices .member-chip {
    max-width: 100%;
    box-sizing: border-box;
  }

  .house-mode-devices .member-chip-glyph {
    flex-shrink: 0;
  }

  .member-modes {
    display: flex;
    flex: none;
    /* Four icons fit beside the shortest name. */
    max-width: max(45%, 76px);
    flex-wrap: wrap;
    gap: 4px;
    --mdc-icon-size: 16px;
  }

  /* As tall as with the remove button. */
  .house-mode .member-chip {
    min-height: 32px;
  }

  /* Room for the remove button, which ends the chip. */
  .house-mode .member-chip.draggable {
    padding-right: 4px;
  }

  .house-mode-devices .member-name {
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .house-mode-delay {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 10px;
  }

  .house-mode-delay .field {
    grid-template-columns: minmax(0, 190px) 130px;
    align-items: center;
    gap: 10px;
  }

  .house-mode-delay .field input:not([type="checkbox"]) {
    min-height: 40px;
    padding-block: 6px;
  }

  .house-mode-forecast-text {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 2px 10px;
    min-width: 0;
  }

  .house-mode-status {
    color: var(--secondary-text-color);
    font-size: 0.9rem;
  }

  .house-mode--normal .house-mode-status {
    text-align: end;
  }

  .add-house-mode {
    justify-self: start;
  }

  .delete-house-mode-dialog p {
    margin: 0 0 10px;
    line-height: 1.5;
  }

  .delete-house-mode-dialog .actions {
    justify-content: flex-end;
    margin-top: 16px;
  }

  @media (max-width: 600px) {
    .house-mode:not(.house-mode--normal) {
      grid-template-columns: 18px 40px 40px minmax(0, 1fr) 32px;
      gap: 8px;
      padding: 10px 8px;
    }
  }
`;

/**
 * Styles for the Training tab: depth tables and job status.
 */
export const trainingTabStyles = css`
  /*
   * The training tab's per-entity depth tables.
   *
   * A horizontal scroller of its own -- a long entity id plus six numeric
   * columns does not fit a narrow panel, and the page itself must never
   * gain a horizontal scrollbar because of one table inside it.
   */
  .training-depth-table-wrap {
    overflow-x: auto;
    margin-top: 4px;
  }

  .training-depth-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.86rem;
  }

  .training-depth-table th,
  .training-depth-table td {
    padding: 6px 10px;
    text-align: left;
    vertical-align: top;
    border-bottom: 1px solid var(--divider-color);
  }

  /* Inside a section's folded Diagnostics row a phone has less width to
     give; tighter cells keep it from scrolling. */
  @media (max-width: 600px) {
    .training-depth-table th,
    .training-depth-table td {
      padding: 6px 5px;
    }
  }

  /* Only the digits hold a line. Everything else -- the prose, the entity
     ids, and these columns' own two-word headings -- wraps, so a narrow
     screen makes the table taller instead of pushing it sideways. */
  .training-depth-table th.training-depth-number,
  .training-depth-table td.training-depth-number {
    text-align: right;
  }

  .training-depth-table td.training-depth-number {
    white-space: nowrap;
  }

  .training-depth-table th {
    color: var(--secondary-text-color);
    font-weight: 600;
  }

  .training-depth-label {
    font-weight: 600;
  }

  .training-depth-entity-id {
    color: var(--secondary-text-color);
    font-size: 0.82rem;
    /* Entity ids are long and have no spaces to break at. */
    overflow-wrap: anywhere;
  }

  /* The name and id, as one target for HA's more-info dialog. A button so
     it is reachable by keyboard and announced as an action; styled back
     down to the plain two-line cell it replaces. */
  .training-depth-entity-button {
    display: block;
    width: 100%;
    padding: 0;
    border: none;
    background: none;
    font: inherit;
    color: inherit;
    text-align: left;
    cursor: pointer;
  }

  /* The id is as much the target as the name -- it is the part a reader
     recognises -- so both take the hover treatment, not just the heading. */
  .training-depth-entity-button:hover .training-depth-label,
  .training-depth-entity-button:hover .training-depth-entity-id,
  .training-depth-entity-button:focus-visible .training-depth-label,
  .training-depth-entity-button:focus-visible .training-depth-entity-id {
    color: var(--primary-color);
    text-decoration: underline;
  }

  .training-depth-entity-button:focus-visible {
    outline: 2px solid var(--primary-color);
    outline-offset: 2px;
  }

  .training-depth-unset {
    font-style: italic;
  }

  /* Entity names and ids. A share of the table rather than a width in ch,
     because the overflow-wrap: anywhere below drops the column's intrinsic
     width to a single character -- auto layout would otherwise hand the
     whole table to the prose column and break every id across four lines. */
  .training-depth-table td:first-child,
  .training-depth-table th:first-child {
    width: 26%;
  }

  /* The one column that is prose: it takes what the rest leaves and wraps
     inside it, so the table never needs horizontal scrolling. */
  .training-depth-role {
    color: var(--secondary-text-color);
  }

  /* Same hue the entity-group badge uses when a row's spliced depth falls
     short of its requirement. On the row rather than one cell since #186:
     it is the pair of columns that is short, not either one of them. The
     two cells that declare their own colour need it unset explicitly -- a
     declared value beats an inherited one whatever the selector's
     specificity, so without this the role and the entity id stay grey and
     the row reads as half-marked. */
  tr.training-depth-warn {
    color: var(--warning-color, #ffa600);
    font-weight: 600;
  }

  tr.training-depth-warn .training-depth-role,
  tr.training-depth-warn .training-depth-entity-id {
    color: inherit;
  }

  /* A folded Diagnostics row's summary: something inside is short or
     reported an issue. An icon, not a count -- the two sources overlap. */
  .training-attention {
    display: flex;
  }

  .training-attention-icon {
    width: 20px;
    height: 20px;
    fill: var(--warning-color, #ffa600);
  }
`;

/**
 * Styles for the Devices tab: group rows, member chips, groupings, phase board, and filter.
 */
export const devicesTabStyles = css`
  /* One group, one line: handle, name, id, short name, remove, with its
     devices on a lane under it. The columns are named once, in a head row,
     rather than labelled on every line. */
  .group-rows,
  .group-rows-list {
    display: grid;
    gap: 8px;
  }

  .group-row {
    display: grid;
    grid-template-columns: 18px minmax(0, 1.6fr) minmax(0, 1fr) minmax(56px, 0.5fr) 36px;
    gap: 8px;
    align-items: center;
  }

  .group-row .field input {
    min-height: 40px;
    padding: 8px 12px;
  }

  .group-row-head {
    color: var(--secondary-text-color);
    font-size: 0.86rem;
  }

  .group-row > ha-sortable {
    grid-column: 2 / -1;
  }

  /* A group's or a phase's devices. The lane keeps a height when empty, so a
     device can still be dropped into it. */
  .group-members {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    min-height: 32px;
    padding: 4px;
    box-sizing: border-box;
    border: 1px dashed var(--divider-color);
    border-radius: 12px;
  }

  .member-lane {
    display: grid;
    gap: 6px;
  }

  .member-lane-label {
    font-weight: 500;
    font-size: 0.93rem;
  }

  .member-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    border: 1px solid var(--divider-color);
    border-radius: 999px;
    background: var(--secondary-background-color);
    font-size: 0.93rem;
  }

  /* The whole chip is the drag surface; like the sortable handle, it takes
     touch-action: none so on touch a drag wins over page scrolling. */
  .member-chip.draggable {
    cursor: grab;
    padding-left: 4px;
    touch-action: none;
  }

  .member-chip.fixed {
    border-style: dashed;
    background: none;
    color: var(--secondary-text-color);
  }

  .member-chip.lacking {
    border-style: dashed;
  }

  .member-chip[role="button"]:hover,
  .member-chip[role="button"]:focus-visible {
    border-color: var(--primary-color);
  }

  .member-chip .room-circuit {
    display: inline-flex;
    --mdc-icon-size: 16px;
    color: var(--warning-color, #ffa600);
  }

  /* A box, set in under the one that feeds it. */
  .distribution-box,
  .distribution-boxes > .member-lane {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 10px;
    padding: 12px;
    border: 1px solid var(--divider-color);
    border-radius: 12px;
  }

  .distribution-box {
    margin-left: calc(var(--box-depth) * 28px);
  }

  .distribution-box-head {
    display: grid;
    grid-template-columns: 20px minmax(0, 1.4fr) minmax(0, 1fr) minmax(0, 1.4fr) 36px;
    gap: 8px;
    align-items: center;
  }

  .distribution-box-head .field input,
  .distribution-box-head .field select {
    min-height: 40px;
    padding: 8px 12px;
  }

  /* An unnamed box is shown everywhere by its area, so that reads as a name here too. */
  .box-name-input,
  .box-name-input::placeholder {
    font-weight: 500;
    color: var(--primary-text-color);
    opacity: 1;
  }

  .distribution-box-icon {
    width: 20px;
    height: 20px;
    fill: var(--secondary-text-color);
  }

  .distribution-boxes-actions {
    flex-wrap: wrap;
    gap: 8px;
  }

  .member-chip-glyph {
    width: 16px;
    height: 16px;
    fill: var(--secondary-text-color);
  }

  .member-parent {
    color: var(--secondary-text-color);
  }

  .member-parent::before {
    content: "· ";
  }

  .device-filter {
    justify-self: start;
  }

  /* A phone keeps the group's name on its line and puts id and short name under it. */
  @media (max-width: 600px) {
    .group-row {
      grid-template-columns: 18px minmax(0, 1fr) minmax(0, 1fr) 36px;
    }

    .group-row > .group-name-cell {
      grid-column: 2 / 4;
    }

    .group-row > .group-id-cell {
      grid-column: 2;
      grid-row: 2;
    }

    .group-row > .group-short-name-cell {
      grid-column: 3;
      grid-row: 2;
    }

    .group-row > .list-actions {
      grid-column: 4;
      grid-row: 1;
    }

    .group-row > ha-sortable {
      grid-column: 2 / -1;
    }

    .group-row-head {
      display: none;
    }

    .distribution-box {
      margin-left: calc(var(--box-depth) * 12px);
    }

    .distribution-box-head {
      grid-template-columns: 20px minmax(0, 1fr) 36px;
    }

    .distribution-box-head > .list-actions {
      grid-column: 3;
      grid-row: 1;
    }

    .distribution-box-head > .field:has(select) {
      grid-column: 1 / -1;
    }
  }
`;

/**
 * All styles composed for the HelmanConfigEditorPanel element.
 */
export const configEditorStyles = [
  configFormStyles,
  optimizerCardStyles,
  deviceEditorStyles,
  deviceEnergyStyles,
  hardwareProfileStyles,
  editorShellStyles,
  automationStyles,
  entitiesOnlyStyles,
  houseModesStyles,
  trainingTabStyles,
  devicesTabStyles,
];
