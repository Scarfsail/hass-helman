import { html, nothing, type TemplateResult } from "lit";

import { CHEVRON_PATH, renderSvgIcon } from "../config/form-fields";
import { stopSummaryToggle } from "../config/sortable-list";
import {
    optimizerPathOf,
    renderConditionGroups,
    type ConditionGroupsOptions,
} from "./optimizer-condition-groups";
import { renderSchemaFields } from "./optimizer-field-renderer";
import { fieldPlacement, optimizerChips, optimizerValues, selectFields } from "./optimizer-layout";

/**
 * One card renderer for every optimizer kind.
 *
 * The five per-kind renderers it replaces were ~90 lines each and diverged in
 * the small ways hand-written duplicates always do. Editing any optimizer feels
 * the same now because the fields are *derived* from the served schema and only
 * their place comes from `optimizer-layout.ts` — a sixth kind needs no new
 * TypeScript at all.
 */

/** A card's header line, the same whatever its body is. */
export interface OptimizerSummaryOptions {
    title: string;
    subtitle: string;
    /** Short facts about the settings. */
    chips?: string[];
    /**
     * A validation warning against this optimizer, shown as a badge beside the
     * title. `required_appliance_planned_later` is the one case today: the
     * card itself is where reordering fixes it.
     */
    warning?: { label: string; message: string } | null;
    /** The mounter's controls and the Visual / YAML switch. */
    actions: TemplateResult;
}

export function renderOptimizerSummary(options: OptimizerSummaryOptions): TemplateResult {
    const { title, subtitle, chips = [], warning, actions } = options;
    return html`
        <summary>
            <div class="appliance-summary-row">
                <div class="appliance-summary-left">
                    ${renderSvgIcon(CHEVRON_PATH, "appliance-chevron")}
                    <div class="card-title">
                        <strong>${title}</strong>
                        <span class="card-subtitle">${subtitle}</span>
                    </div>
                    ${warning
                        ? html`<span class="optimizer-warning-badge" title=${warning.message}
                              >${warning.label}</span
                          >`
                        : nothing}
                </div>
                <div class="summary-chips">
                    ${chips.map((chip) => html`<span class="summary-chip">${chip}</span>`)}
                </div>
                <div class="summary-actions" @click=${stopSummaryToggle}>${actions}</div>
            </div>
        </summary>
    `;
}

/** The chips of an optimizer's card. */
export function optimizerCardChips(options: ConditionGroupsOptions): string[] {
    const { host, schema } = options;
    const path = optimizerPathOf(options);
    const groups = host.getValue([...path, "conditions"]);
    const groupCount = Array.isArray(groups) ? groups.length : 0;
    // What a lone group overrides is what the optimizer runs with.
    return optimizerChips(optimizerValues(host, schema, path, 0, groupCount === 1), schema, groupCount);
}

/** Everything below the summary in visual mode. */
export function renderOptimizerBody(options: ConditionGroupsOptions): TemplateResult {
    const { host, schema, optimizerIndex } = options;
    const targets = host.renderControllableTargetFields(optimizerIndex, schema.kind);
    const params = renderSchemaFields(
        host,
        selectFields(schema.params, fieldPlacement(schema, "params").open),
        { basePath: [...optimizerPathOf(options), "params"], kind: schema.kind },
    );
    return html`
        ${targets === nothing && params.length === 0
            ? nothing
            : html`<div class="field-grid field-grid--two">${targets} ${params}</div>`}
        ${renderConditionGroups(options)}
    `;
}
