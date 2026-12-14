import { html, nothing, type TemplateResult } from "lit";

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
    /** Open the host's help dialog; `extraKey` is a second paragraph after `contentKey`. */
    openHelp(labelKey: string, contentKey: string, extraKey?: string): void;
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

/** What a host's help dialog shows: a title and one or two paragraphs. */
export interface HelpDialogState {
    labelKey: string;
    contentKey: string;
    extraKey?: string;
}

export function renderHelpIcon(
    host: FormFieldHost,
    labelKey: string,
    contentKey: string,
    extraKey?: string,
): TemplateResult {
    return html`
        <button
            type="button"
            class="help-btn"
            aria-label=${host.t("editor.help.aria_label")}
            @click=${(event: Event) => {
                // Cancelled too, so a ? inside a <summary> opens help without
                // folding the card it sits in.
                event.preventDefault();
                event.stopPropagation();
                host.openHelp(labelKey, contentKey, extraKey);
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
                <p class="help-dialog-body">${host.t(help.contentKey)}</p>
                ${help.extraKey
                    ? html`<p class="help-dialog-body">${host.t(help.extraKey)}</p>`
                    : nothing}
            </div>
        </div>
    `;
}

/** A field's label and its ?, which shows `helpKey` and then `extraKey`. */
export function renderLabelRow(
    host: FormFieldHost,
    labelKey: string,
    helpKey?: string,
    extraKey?: string,
): TemplateResult {
    return html`
        <div class="field-label-row">
            <label>${host.t(labelKey)}</label>
            ${helpKey ? renderHelpIcon(host, labelKey, helpKey, extraKey) : nothing}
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
): TemplateResult {
    const value = explicitValue === undefined ? host.getValue(path) : explicitValue;
    return html`
        <div class="field">
            ${renderLabelRow(host, labelKey, helpKey)}
            <input
                type="number"
                .step=${step}
                .value=${stringValue(value)}
                @change=${(event: Event) =>
                    setRequiredNumber(host, path, (event.currentTarget as HTMLInputElement).value)}
            />
        </div>
    `;
}

export function renderOptionalNumberField(
    host: FormFieldHost,
    path: PathSegment[],
    labelKey: string,
    helperKey?: string,
    helpKey?: string,
    options: { min?: number; max?: number; step?: string; suffix?: string; explicitValue?: unknown } = {},
): TemplateResult {
    return html`
        <div class="field">
            ${renderLabelRow(host, labelKey, helpKey)}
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
                ${options.suffix
                    ? html`<span class="number-input-suffix">${options.suffix}</span>`
                    : nothing}
            </div>
            ${helperKey ? html`<div class="helper">${host.t(helperKey)}</div>` : nothing}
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
            <div class="summary-toggle" @click=${opts.onToggleClick}>
                <span>${host.t(labelKey)}</span>
                <ha-switch
                    class=${opts.switchClass ?? nothing}
                    .checked=${checked}
                    @change=${handleChange}
                ></ha-switch>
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
    const [helpKey, extraKey] = [options.helpKey, options.helperKey].filter((key): key is string => !!key);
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
                    ${helpKey && host.openHelp ? renderHelpIcon(host as FormFieldHost, labelKey, helpKey, extraKey) : nothing}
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
    const value = stringValue(host.getValue(path));
    return html`
        <div class="field">
            ${renderLabelRow(host, labelKey, helpKey)}
            <select
                .value=${value}
                @change=${(event: Event) =>
                    setOptionalString(host, path, (event.currentTarget as HTMLSelectElement).value)}
            >
                <option value=""></option>
                ${options.map(
                    (option) => html`
                        <option value=${option.value} ?selected=${option.value === value}>${option.label}</option>
                    `,
                )}
            </select>
        </div>
    `;
}

/**
 * The day-class picker: a checkbox per class, written back in schema order.
 *
 * Order is normalised rather than preserved from the clicks, so two configs
 * that restrict to the same days compare equal in YAML.
 */
export function renderDayClassificationField(
    host: FormFieldHost,
    path: PathSegment[],
    labelKey: string,
    helpKey: string,
): TemplateResult {
    const raw = host.getValue(path);
    const selected = (Array.isArray(raw) ? raw : []).map((value) => stringValue(value));
    const toggle = (classification: string, checked: boolean): void => {
        const next = checked
            ? [...selected, classification]
            : selected.filter((item) => item !== classification);
        host.setValue(
            path,
            DAY_CLASSIFICATIONS.filter((candidate) => next.includes(candidate)),
        );
    };

    return html`
        <div class="field">
            ${renderLabelRow(host, labelKey, helpKey)}
            <div class="checkbox-group">
                ${DAY_CLASSIFICATIONS.map(
                    (classification) => html`
                        <label class="checkbox-option">
                            <input
                                type="checkbox"
                                .checked=${selected.includes(classification)}
                                @change=${(event: Event) =>
                                    toggle(
                                        classification,
                                        (event.currentTarget as HTMLInputElement).checked,
                                    )}
                            />
                            ${host.t(`editor.values.classification_${classification}`)}
                        </label>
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
            ${renderLabelRow(host, labelKey, helpKey)}
            <input
                placeholder=${placeholder || defaultHint(host, path)}
                .value=${stringValue(host.getValue(path))}
                @change=${(event: Event) =>
                    setOptionalString(host, path, (event.currentTarget as HTMLInputElement).value)}
            />
            ${helperKey ? html`<div class="helper">${host.t(helperKey)}</div>` : nothing}
        </div>
    `;
}

const SECTION_CHEVRON = "M8.59,16.58L13.17,12L8.59,7.41L10,6L16,12L10,18L8.59,16.58Z";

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
    options: {
        open?: boolean;
        icon?: string;
        badge?: TemplateResult;
        onToggle?: (open: boolean) => void;
    } = {},
): TemplateResult {
    const { open = true, icon, badge, onToggle } = options;
    return html`
        <details
            class="section-card"
            ?open=${open}
            @toggle=${onToggle
                ? (event: Event) => onToggle((event.target as HTMLDetailsElement).open)
                : nothing}
        >
            <summary>
                <div class="section-summary-row">
                    <div class="section-summary-left">
                        ${icon ? renderSvgIcon(icon, "section-icon") : nothing}
                        <span class="section-summary-label">${label}</span>
                    </div>
                    ${badge ? html`<div class="section-summary-badge">${badge}</div>` : nothing}
                    ${renderSvgIcon(SECTION_CHEVRON, "section-chevron")}
                </div>
            </summary>
            <div class="section-content">${content}</div>
        </details>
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
