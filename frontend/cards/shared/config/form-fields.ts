import { html, nothing, type TemplateResult } from "lit";
import { repeat } from "lit/directives/repeat.js";

import type { RenameObjectKeyResult } from "./config-document";
import type { JsonValue, PathSegment } from "./types";

/**
 * The form primitives every Helman config surface draws with.
 *
 * These were methods on `HelmanConfigEditorPanel` until the optimizer card
 * became an element of its own. Plain functions over a small host interface
 * rather than a base class, for the same reason the schema-driven renderers in
 * `../optimizer/` are: the two consumers are unrelated elements -- a full-page
 * panel and a dialog body -- and neither wants the other's lifecycle.
 *
 * The markup here is paired with `configFormStyles`; a host that renders these
 * without adopting that stylesheet gets unstyled boxes.
 */

export interface FormFieldHost {
    /** Translate a key. */
    t(key: string, values?: Record<string, string | number>): string;
    getValue(path: PathSegment[]): unknown;
    /** `undefined` removes the path rather than writing a blank. */
    setValue(path: PathSegment[], value: JsonValue | undefined): void;
    /** Open the host's help dialog: `labelKey` as its title, a paragraph per content key. */
    openHelp(labelKey: string, contentKeys: readonly string[]): void;
    /**
     * The backend's default for a path, as placeholder text, or `""`.
     *
     * Optional: a host with no defaults to serve -- the optimizer dialog,
     * whose fields carry their own schema defaults -- simply omits it.
     */
    configDefaultHint?(path: PathSegment[]): string;
}

/** The placeholder a field shows while it is unset, or `""`. */
function defaultHint(host: FormFieldHost, path: PathSegment[]): string {
    return host.configDefaultHint?.(path) ?? "";
}

/** The day classes an optimizer can be restricted to, in reading order. */
export const DAY_CLASSIFICATIONS = ["surplus", "tight", "deficit"] as const;

export function stringValue(value: unknown): string {
    if (typeof value === "string") {
        return value;
    }
    if (typeof value === "number") {
        return String(value);
    }
    return "";
}

export function booleanValue(value: unknown, fallback: boolean): boolean {
    return typeof value === "boolean" ? value : fallback;
}

/** A field the reader must fill: blank is written through as blank, not removed. */
export function setRequiredString(
    host: FormFieldHost,
    path: PathSegment[],
    rawValue: string,
): void {
    host.setValue(path, rawValue.trim());
}

export function setOptionalString(
    host: FormFieldHost,
    path: PathSegment[],
    rawValue: string,
): void {
    const nextValue = rawValue.trim();
    host.setValue(path, nextValue ? nextValue : undefined);
}

export function setOptionalNumber(
    host: FormFieldHost,
    path: PathSegment[],
    rawValue: string,
): void {
    const normalized = rawValue.trim();
    if (!normalized) {
        host.setValue(path, undefined);
        return;
    }
    const numericValue = Number(normalized);
    host.setValue(path, Number.isFinite(numericValue) ? numericValue : normalized);
}

/**
 * A required number, cleared to `null` rather than removed.
 *
 * The difference matters: an absent key reads as "not configured" and a `null`
 * reads as "configured wrong", and only the second is something validation can
 * complain about.
 */
export function setRequiredNumber(
    host: FormFieldHost,
    path: PathSegment[],
    rawValue: string,
): void {
    const normalized = rawValue.trim();
    if (!normalized) {
        host.setValue(path, null);
        return;
    }
    const numericValue = Number(normalized);
    host.setValue(path, Number.isFinite(numericValue) ? numericValue : normalized);
}

export function renderSvgIcon(path: string, className: string): TemplateResult {
    return html`<svg class=${className} viewBox="0 0 24 24" aria-hidden="true"><path d=${path}/></svg>`;
}

/** What a host's help dialog shows: a title and a paragraph per content key. */
export interface HelpDialogState {
    labelKey: string;
    contentKeys: readonly string[];
}

/**
 * Cancels a click inside a `<summary>`, so a control there does its own job
 * without folding the `details` it sits in.
 */
export const preventSummaryToggle = (event: Event): void => {
    event.preventDefault();
    event.stopPropagation();
};

/** The keys a help ? shows, in order; a blank one -- an absent optional key -- is skipped. */
function presentKeys(keys: readonly (string | undefined)[]): string[] {
    return keys.filter((key): key is string => !!key);
}

/**
 * The ? that opens help on `labelKey`: a paragraph per content key, so a
 * field's help and a note moved behind it both show. Nothing when every key
 * is blank.
 */
export function renderHelpIcon(
    host: FormFieldHost,
    labelKey: string,
    ...contentKeys: (string | undefined)[]
): TemplateResult | typeof nothing {
    const keys = presentKeys(contentKeys);
    if (keys.length === 0) return nothing;
    return html`
        <button
            type="button"
            class="help-btn"
            aria-label=${host.t("editor.help.aria_label")}
            @click=${(event: Event) => {
                // Cancelled too, so a ? inside a <summary> opens help without
                // folding the card it sits in.
                preventSummaryToggle(event);
                host.openHelp(labelKey, keys);
            }}
        >?</button>
    `;
}

/** The help text itself, over whatever the host is drawing. */
export function renderHelpDialog(
    host: FormFieldHost,
    help: HelpDialogState | null,
    close: () => void,
): TemplateResult | typeof nothing {
    if (!help) {
        return nothing;
    }
    return html`
        <div class="help-overlay" @click=${close}>
            <div class="help-dialog" @click=${(event: Event) => event.stopPropagation()}>
                <div class="help-dialog-header">
                    <strong>${host.t(help.labelKey)}</strong>
                    <button
                        type="button"
                        class="help-dialog-close"
                        aria-label=${host.t("editor.help.close")}
                        @click=${close}
                    >✕</button>
                </div>
                ${help.contentKeys.map((key) => html`<p class="help-dialog-body">${host.t(key)}</p>`)}
            </div>
        </div>
    `;
}

/** A field's label and its ?, which shows each of `helpKeys` in turn. */
export function renderLabelRow(
    host: FormFieldHost,
    labelKey: string,
    ...helpKeys: (string | undefined)[]
): TemplateResult {
    return html`
        <div class="field-label-row">
            <label>${host.t(labelKey)}</label>
            ${renderHelpIcon(host, labelKey, ...helpKeys)}
        </div>
    `;
}

export interface ChoiceFieldOptions {
    helpKey?: string;
    /** A second paragraph behind the ?, after `helpKey`. */
    extraKey?: string;
    disabled?: boolean;
    /** Extra classes on the field, for its place in a grid and for tests. */
    className?: string;
}

/**
 * A choice among a few values, as a row of buttons in the field's box.
 *
 * The pressed button is the current value. Pressing it again does nothing:
 * `onSelect` hears only a change, so a handler that resets what belongs to
 * the old value never runs on a click that keeps it.
 */
export function renderChoiceField(
    host: FormFieldHost,
    labelKey: string,
    choices: readonly { value: string; label: string }[],
    value: string,
    onSelect: (value: string) => void,
    options: ChoiceFieldOptions = {},
): TemplateResult {
    const { helpKey, extraKey, disabled = false, className = "" } = options;
    return html`
        <div class="field choice-field ${className}">
            ${renderLabelRow(host, labelKey, helpKey, extraKey)}
            <div class="choice-buttons" role="group" aria-label=${host.t(labelKey)}>
                ${choices.map(
                    (choice) => html`
                        <button
                            type="button"
                            data-value=${choice.value}
                            aria-pressed=${choice.value === value ? "true" : "false"}
                            ?disabled=${disabled}
                            @click=${() => {
                                if (choice.value !== value) onSelect(choice.value);
                            }}
                        >${choice.label}</button>
                    `,
                )}
            </div>
        </div>
    `;
}

export function renderRequiredTextField(
    host: FormFieldHost,
    path: PathSegment[],
    labelKey: string,
    explicitValue?: unknown,
    helpKey?: string,
): TemplateResult {
    const value = explicitValue === undefined ? host.getValue(path) : explicitValue;
    return html`
        <div class="field">
            ${renderLabelRow(host, labelKey, helpKey)}
            <input
                .value=${stringValue(value)}
                @change=${(event: Event) =>
                    setRequiredString(host, path, (event.currentTarget as HTMLInputElement).value)}
            />
        </div>
    `;
}

export function renderRequiredNumberField(
    host: FormFieldHost,
    path: PathSegment[],
    labelKey: string,
    explicitValue?: unknown,
    step = "any",
    helpKey?: string,
    suffix?: string,
): TemplateResult {
    const value = explicitValue === undefined ? host.getValue(path) : explicitValue;
    return html`
        <div class="field">
            ${renderLabelRow(host, labelKey, helpKey)}
            <div class="number-input-wrap">
                <input
                    type="number"
                    .step=${step}
                    .value=${stringValue(value)}
                    @change=${(event: Event) =>
                        setRequiredNumber(host, path, (event.currentTarget as HTMLInputElement).value)}
                />
                ${renderSuffix(suffix)}
            </div>
        </div>
    `;
}

/** The unit at the end of a number's box. */
function renderSuffix(suffix: string | undefined): TemplateResult | typeof nothing {
    return suffix ? html`<span class="number-input-suffix">${suffix}</span>` : nothing;
}

export function renderOptionalNumberField(
    host: FormFieldHost,
    path: PathSegment[],
    labelKey: string,
    helperKey?: string,
    helpKey?: string,
    options: {
        min?: number;
        max?: number;
        step?: string;
        suffix?: string;
        explicitValue?: unknown;
        /** A further paragraph behind the ?, after `helpKey` and `helperKey`. */
        extraKey?: string;
    } = {},
): TemplateResult {
    return html`
        <div class="field">
            ${renderLabelRow(host, labelKey, helpKey, helperKey, options.extraKey)}
            <div class="number-input-wrap">
                <input
                    type="number"
                    step=${options.step ?? "any"}
                    min=${options.min ?? nothing}
                    max=${options.max ?? nothing}
                    placeholder=${defaultHint(host, path)}
                    .value=${stringValue(options.explicitValue === undefined ? host.getValue(path) : options.explicitValue)}
                    @change=${(event: Event) =>
                        setOptionalNumber(host, path, (event.currentTarget as HTMLInputElement).value)}
                />
                ${renderSuffix(options.suffix)}
            </div>
        </div>
    `;
}

export interface RenderBooleanFieldOptions {
    helpKey?: string;
    explicitValue?: boolean;
    switchClass?: string;
    variant?: "field" | "formfield" | "summary-toggle";
    onToggleClick?: (event: Event) => void;
    onChange?(checked: boolean): void;
}

export function renderBooleanField(
    host: Pick<FormFieldHost, "t"> & Partial<Pick<FormFieldHost, "getValue" | "setValue" | "openHelp">>,
    path: PathSegment[],
    labelKey: string,
    defaultValue = false,
    options?: string | RenderBooleanFieldOptions,
): TemplateResult {
    const opts: RenderBooleanFieldOptions =
        typeof options === "string" ? { helpKey: options } : options ?? {};
    const checked =
        opts.explicitValue !== undefined
            ? opts.explicitValue
            : booleanValue(host.getValue?.(path), defaultValue);

    const handleChange = (event: Event) => {
        const nextChecked = (event.currentTarget as HTMLElement & { checked: boolean }).checked;
        if (opts.onChange) {
            opts.onChange(nextChecked);
        } else {
            host.setValue?.(path, nextChecked);
        }
    };

    if (opts.variant === "summary-toggle") {
        return html`
            <div class="summary-toggle" title=${host.t(labelKey)} @click=${opts.onToggleClick}>
                <ha-switch
                    class=${opts.switchClass ?? nothing}
                    .checked=${checked}
                    @change=${handleChange}
                ><span class="visually-hidden">${host.t(labelKey)}</span></ha-switch>
            </div>
        `;
    }

    // The label is ha-switch's own slotted text, not a form-field wrapper: HA no
    // longer registers that element, so its label never drew. The switch
    // wraps the text in its own <label>, which names it and toggles on click.
    const toggle = html`
        <div class="toggle-label">
            <ha-switch
                class=${opts.switchClass ?? nothing}
                .checked=${checked}
                @change=${handleChange}
            >${host.t(labelKey)}</ha-switch>
        </div>
    `;

    if (opts.variant === "formfield") {
        return toggle;
    }

    return html`
        <div class="field toggle-field">
            ${opts.helpKey && host.openHelp
                ? html`<div class="field-label-row">${toggle}${renderHelpIcon(host as FormFieldHost, labelKey, opts.helpKey)}</div>`
                : toggle}
        </div>
    `;
}

export interface ToggleRowOptions {
    checked: boolean;
    onChange(checked: boolean): void;
    /** One line under the title. */
    description?: string;
    helpKey?: string;
    /** A note the ? shows after `helpKey`, or alone without one. */
    helperKey?: string;
    disabled?: boolean;
}

/**
 * A labelled switch: title (and its ?) with a description on the left, the
 * switch on the right, and the whole row toggles it.
 *
 * The title is also slotted into the switch, visually hidden, which is what
 * names the switch for a screen reader -- as in `renderBooleanField`. A click
 * on the switch itself is the switch's own; the ? stops its click, so it opens
 * help without toggling.
 */
export function renderToggleRow(
    host: Pick<FormFieldHost, "t"> & Partial<Pick<FormFieldHost, "openHelp">>,
    labelKey: string,
    options: ToggleRowOptions,
): TemplateResult {
    const { checked, onChange, description, disabled = false } = options;
    const title = host.t(labelKey);
    return html`
        <div
            class="toggle-row ${disabled ? "disabled" : ""}"
            @click=${(event: Event) => {
                if (disabled || (event.target as Element).closest("ha-switch")) return;
                onChange(!checked);
            }}
        >
            <div class="toggle-row-text">
                <div class="toggle-row-title">
                    <span>${title}</span>
                    ${host.openHelp ? renderHelpIcon(host as FormFieldHost, labelKey, options.helpKey, options.helperKey) : nothing}
                </div>
                ${description ? html`<div class="toggle-row-description">${description}</div>` : nothing}
            </div>
            <ha-switch
                .checked=${checked}
                ?disabled=${disabled}
                @change=${(event: Event) =>
                    onChange((event.currentTarget as HTMLElement & { checked: boolean }).checked)}
            ><span class="visually-hidden">${title}</span></ha-switch>
        </div>
    `;
}

/**
 * A select whose blank state *shows* the default rather than showing nothing.
 *
 * For a setting that always has an effective value, an empty select is a lie:
 * the config is unset, but something is still in force, and the reader cannot
 * see what. So an absent value renders as the default option selected, and
 * there is no blank option to pick -- the field can be changed, never emptied.
 *
 * The config itself stays untouched until the user actually chooses, which is
 * what keeps "unset" and "set to the default" the same document.
 *
 * A stored value outside ``options`` falls back to the default too, and not as
 * a cosmetic patch: the backend resolves an unrecognised value to the default,
 * so that *is* what is in force. Left verbatim it would match no option, and
 * the browser would either silently show option 0 or -- on a re-render, e.g.
 * after pasting through the YAML tab -- blank the select, which is the empty
 * state this function exists to prevent. Validation still reports the bad value
 * on save; the display simply stops disagreeing with the runtime.
 */
export function renderSelectFieldWithDefault(
    host: FormFieldHost,
    path: PathSegment[],
    labelKey: string,
    options: { value: string; label: string }[],
    defaultValue: string,
    helpKey?: string,
): TemplateResult {
    const stored = stringValue(host.getValue(path));
    const shown = options.some((option) => option.value === stored) ? stored : defaultValue;
    return html`
        <div class="field">
            ${renderLabelRow(host, labelKey, helpKey)}
            <select
                .value=${shown}
                @change=${(event: Event) =>
                    setOptionalString(host, path, (event.currentTarget as HTMLSelectElement).value)}
            >
                ${options.map(
                    (option) => html`
                        <option value=${option.value} ?selected=${option.value === shown}>${option.label}</option>
                    `,
                )}
            </select>
        </div>
    `;
}

export function renderOptionalSelectField(
    host: FormFieldHost,
    path: PathSegment[],
    labelKey: string,
    options: { value: string; label: string }[],
    helpKey?: string,
): TemplateResult {
    return html`
        <div class="field">
            ${renderLabelRow(host, labelKey, helpKey)}
            ${renderOptionalSelect(host, path, labelKey, options)}
        </div>
    `;
}

/** The select of {@link renderOptionalSelectField} alone, for a row whose list carries the label. */
export function renderOptionalSelect(
    host: FormFieldHost,
    path: PathSegment[],
    labelKey: string,
    options: { value: string; label: string }[],
    blankLabel = "",
): TemplateResult {
    const value = stringValue(host.getValue(path));
    // Keyed, as the options may change while the select is open to edits: one
    // reused for another value would keep the choice the user made on it.
    return html`
        <select
            aria-label=${host.t(labelKey)}
            .value=${value}
            @change=${(event: Event) =>
                setOptionalString(host, path, (event.currentTarget as HTMLSelectElement).value)}
        >
            <option value="">${blankLabel}</option>
            ${repeat(
                options,
                (option) => option.value,
                (option) => html`
                    <option value=${option.value} ?selected=${option.value === value}>${option.label}</option>
                `,
            )}
        </select>
    `;
}

/**
 * The day-class picker: a button per class, each on or off by itself, written
 * back in schema order.
 *
 * Unset, it shows the classes it runs with, `defaultValue`.
 *
 * Order is normalised rather than preserved from the clicks, so two configs
 * that restrict to the same days compare equal in YAML.
 */
export function renderDayClassificationField(
    host: FormFieldHost,
    path: PathSegment[],
    labelKey: string,
    helpKey: string,
    defaultValue?: unknown,
): TemplateResult {
    const raw = host.getValue(path) ?? defaultValue;
    const selected = (Array.isArray(raw) ? raw : []).map((value) => stringValue(value));
    const toggle = (classification: string): void => {
        host.setValue(
            path,
            DAY_CLASSIFICATIONS.filter(
                (candidate) => selected.includes(candidate) !== (candidate === classification),
            ),
        );
    };

    return html`
        <div class="field day-classes">
            ${renderLabelRow(host, labelKey, helpKey)}
            <div class="choice-buttons" role="group" aria-label=${host.t(labelKey)}>
                ${DAY_CLASSIFICATIONS.map(
                    (classification) => html`
                        <button
                            type="button"
                            data-value=${classification}
                            aria-pressed=${selected.includes(classification) ? "true" : "false"}
                            @click=${() => toggle(classification)}
                        >${host.t(`editor.values.classification_${classification}`)}</button>
                    `,
                )}
            </div>
        </div>
    `;
}

/**
 * A free-text field that may be left blank, which removes the key.
 *
 * The placeholder is the caller's when it has one to show -- a device's
 * resolved name -- else the backend's default for the path.
 */
export function renderOptionalTextField(
    host: FormFieldHost,
    path: PathSegment[],
    labelKey: string,
    helperKey?: string,
    helpKey?: string,
    placeholder?: string,
): TemplateResult {
    return html`
        <div class="field">
            ${renderLabelRow(host, labelKey, helpKey, helperKey)}
            <input
                placeholder=${placeholder || defaultHint(host, path)}
                .value=${stringValue(host.getValue(path))}
                @change=${(event: Event) =>
                    setOptionalString(host, path, (event.currentTarget as HTMLInputElement).value)}
            />
        </div>
    `;
}

/** The chevron of a folding section or row: right when closed, turned down when open. */
export const CHEVRON_PATH = "M8.59,16.58L13.17,12L8.59,7.41L10,6L16,12L10,18L8.59,16.58Z";

/** What a section's header shows besides its title; see {@link renderSectionSummary}. */
export interface SectionHeaderOptions {
    icon?: string;
    /** The ? beside the title, from {@link renderHelpIcon}. */
    help?: TemplateResult | typeof nothing;
    /** What the section is set to, right-aligned, as on a "More settings" row. */
    summary?: string;
    badge?: TemplateResult | typeof nothing;
    /** Controls beside the chevron, such as the Visual/YAML switch; a click on them never folds the section. */
    controls?: TemplateResult | typeof nothing;
}

/**
 * A section's `<summary>`: icon, title and its ?, the value summary on the
 * right, then the badge, the controls and the chevron. One header for every
 * section of the config panel, scoped or not.
 */
export function renderSectionSummary(label: string, options: SectionHeaderOptions = {}): TemplateResult {
    const { icon, help = nothing, summary, badge, controls } = options;
    return html`
        <summary>
            <div class="section-summary-row">
                <div class="section-summary-left">
                    ${icon ? renderSvgIcon(icon, "section-icon") : nothing}
                    <span class="section-summary-label">${label}</span>
                    ${help}
                </div>
                <div class="section-summary-end">
                    <span class="section-summary-value">${summary ?? ""}</span>
                    ${badge && badge !== nothing ? html`<div class="section-summary-badge">${badge}</div>` : nothing}
                    ${controls && controls !== nothing
                        ? html`<div class="section-summary-controls" @click=${preventSummaryToggle}>${controls}</div>`
                        : nothing}
                    ${renderSvgIcon(CHEVRON_PATH, "section-chevron")}
                </div>
            </div>
        </summary>
    `;
}

/**
 * A collapsible section: a labelled `details.section-card`, open by default.
 *
 * `onToggle` reports the reader opening or closing it. A closed `details`
 * renders its content all the same, so anything that must not run until a
 * reader asks for it -- a fetch, a lazily loaded bundle -- has to hang off
 * this rather than off the template.
 */
export function renderSimpleSection(
    label: string,
    content: TemplateResult,
    options: SectionHeaderOptions & {
        open?: boolean;
        onToggle?: (open: boolean) => void;
    } = {},
): TemplateResult {
    const { open = true, onToggle, ...header } = options;
    return html`
        <details
            class="section-card"
            ?open=${open}
            @toggle=${onToggle
                ? (event: Event) => onToggle((event.target as HTMLDetailsElement).open)
                : nothing}
        >
            ${renderSectionSummary(label, header)}
            <div class="section-content">${content}</div>
        </details>
    `;
}

export interface MoreRowOptions {
    /** The row's title, and the title of its help. */
    labelKey: string;
    /** A title of the reader's own, such as a grouping's name, shown instead of `labelKey`'s. */
    title?: string | TemplateResult;
    /** What comes before the title, such as a drag handle. */
    lead?: TemplateResult;
    /** What the row is set to, on the right of its title. */
    summary?: string;
    /** A stable id for the row, as `data-row`. */
    row?: string;
    /** What its ? shows; no ? without one. */
    helpKey?: string | readonly string[];
    /**
     * Whether it is open. Without `onToggle` this is only where it starts,
     * and the reader opens and closes it as a plain `details`; with it, the
     * host keeps the state and hears every change.
     */
    open?: boolean;
    onToggle?: (open: boolean) => void;
    /** A mark after the summary text, such as a warning that something inside needs attention. */
    badge?: TemplateResult | typeof nothing;
    /** Controls in the summary, after the summary text, whose clicks never fold the row. */
    actions?: TemplateResult;
}

/**
 * A folded "More settings" row: its title, a line saying what it is set to,
 * and a chevron; its content opens in place.
 *
 * A native `details`, so the panel's Entities only view, which opens every
 * `details` on the tab, opens it too.
 */
export function renderMoreRow(
    host: FormFieldHost,
    options: MoreRowOptions,
    content: TemplateResult,
): TemplateResult {
    const { labelKey, title, lead = nothing, summary = "", row, helpKey = [], open = false, onToggle, badge = nothing, actions } = options;
    const helpKeys = typeof helpKey === "string" ? [helpKey] : helpKey;
    return html`
        <details
            class="more-row"
            data-row=${row ?? nothing}
            ?open=${open}
            @toggle=${onToggle
                ? (event: Event) => {
                      const isOpen = (event.currentTarget as HTMLDetailsElement).open;
                      if (isOpen !== open) onToggle(isOpen);
                  }
                : nothing}
        >
            <summary>
                ${lead}
                <span class="more-row-title">${title ?? host.t(labelKey)}</span>
                ${renderHelpIcon(host, labelKey, ...helpKeys)}
                <span class="more-row-summary">${summary}</span>
                ${badge}
                ${actions
                    ? html`<span class="more-row-actions list-actions" @click=${preventSummaryToggle}>${actions}</span>`
                    : nothing}
                ${renderSvgIcon(CHEVRON_PATH, "more-row-chevron")}
            </summary>
            <div class="more-row-body">${content}</div>
        </details>
    `;
}

/** A count in a summary: `key`, or `key_one` for a single one, given `{count}`. */
export function countSummary(host: Pick<FormFieldHost, "t">, key: string, count: number): string {
    return host.t(count === 1 ? `${key}_one` : key, { count });
}

/** A summary's parts on one line; a blank one is left out. */
export function joinSummary(parts: string[]): string {
    return parts.filter(Boolean).join(" · ");
}

/** The dashed "+ Add …" leaf that ends a list. */
export function renderAddLeaf(label: string, onClick: () => void, className = ""): TemplateResult {
    return html`<button type="button" class="add-leaf ${className}" @click=${onClick}>+ ${label}</button>`;
}

/** The "More settings" heading and the folded rows under it. Nothing without a row. */
export function renderMoreSettings(
    host: Pick<FormFieldHost, "t">,
    rows: readonly (TemplateResult | typeof nothing)[],
): TemplateResult | typeof nothing {
    if (rows.every((row) => row === nothing)) return nothing;
    return html`
        <div class="more-settings">
            <div class="more-settings-heading">${host.t("editor.more_settings.title")}</div>
            ${rows}
        </div>
    `;
}

/** A failure's own message when it carries one, else the caller's fallback. */
export function formatError(error: unknown, fallback: string): string {
    if (typeof error === "object" && error !== null && "message" in error) {
        const message = (error as { message?: unknown }).message;
        if (typeof message === "string" && message) {
            return message;
        }
    }
    return fallback;
}

/** Why `renameObjectKey` refused, in the reader's words. */
export function renameObjectKeyError(
    host: FormFieldHost,
    result: Exclude<RenameObjectKeyResult, { ok: true }>,
): string {
    const key = result.key ?? "";
    switch (result.reason) {
        case "target_not_available":
            return host.t("editor.rename.target_not_available");
        case "empty_key":
            return host.t("editor.rename.key_empty");
        case "duplicate_key":
            return host.t("editor.rename.key_exists", { key });
        case "missing_key":
            return host.t("editor.rename.key_missing", { key });
    }
}
