import { html, nothing, type ReactiveController, type TemplateResult } from "lit";

import type { HouseModesPayload } from "../../cards/helman-api";
import { hassLocale } from "../../cards/node-detail/section-resource";
import { asJsonArray, asJsonObject } from "../../cards/shared/config/config-document";
import { slugId } from "../../cards/shared/config/devices";
import {
  countSummary,
  joinSummary,
  renderAddLeaf,
  renderMoreRow,
  stringValue,
} from "../../cards/shared/config/form-fields";
import {
  renderDragHandle,
  renderRemoveButton,
  renderSortableList,
} from "../../cards/shared/config/sortable-list";
import type { JsonObject, PathSegment } from "../../cards/shared/config/types";
import { callHelman } from "../../cards/shared/data/helman-commands";
import { LatestRequest } from "../../cards/shared/data/latest-request";
import {
  IMPLICIT_VACATION,
  NORMAL_HOUSE_MODE,
  VACATION_HOUSE_MODE,
  houseModeColor,
  houseModeIcon,
  houseModeName,
  learnedDays,
  nextHouseModeColor,
} from "../../cards/shared/house-modes";
import type { HelmanConfigEditorPanel } from "../helman-config-editor";

const HOUSE_MODES_PATH: PathSegment[] = ["energy_nodes", "house", "modes"];

/** A mode as the draft has it, its colour always filled in. */
type DraftMode = JsonObject & { id: string; name: string; color: string };

/**
 * The house modes list of the Energy nodes tab: what each mode has learned,
 * the field for a new one, and the deletions confirmed for the next save.
 */
export class HouseModesController implements ReactiveController {
  /** What each mode has learned and the periods, as stored; the list itself comes from the draft. */
  public payload: HouseModesPayload | null = null;
  private readonly _request = new LatestRequest<object>();
  /** Whether the list ends in an empty field for a new mode's name. */
  public adding = false;
  /** The mode whose deletion is being asked about. */
  public deleting: DraftMode | null = null;
  /** All deleted ids stay reserved until the draft is saved or discarded. */
  public removedIds: string[] = [];
  /** Stored modes whose periods go with them when the draft is saved. */
  public confirmedRemovals: string[] = [];

  constructor(public readonly host: HelmanConfigEditorPanel) {
    this.host.addController(this);
  }

  hostConnected(): void {}

  async load(): Promise<void> {
    if (!this.host.hass) return;
    const token = this._request.begin({})!;
    try {
      const payload = await callHelman(this.host.hass, "helman/get_house_modes", {});
      if (!this._request.isCurrent(token)) return;
      this.payload = payload;
      this.host.requestUpdate();
    } catch {
      // A dropped answer keeps what was last learned on screen.
    }
  }

  /** The modes besides Normal: Vacation alone while the list was never edited. */
  get modes(): DraftMode[] {
    const stored = asJsonArray(this.host.getValue(HOUSE_MODES_PATH));
    const modes = stored
      ? stored.map((mode) => asJsonObject(mode) ?? {})
      : [{ id: VACATION_HOUSE_MODE, name: this.host._t(`house_mode.names.${VACATION_HOUSE_MODE}`), ...IMPLICIT_VACATION }];
    const shown = modes.map((mode) => ({ id: stringValue(mode.id), color: stringValue(mode.color) }));
    return modes.map((mode, index) => ({
      ...mode,
      id: shown[index].id,
      name: stringValue(mode.name),
      color: houseModeColor(shown, shown[index].id),
    }));
  }

  /**
   * Any edit writes the whole list out, an untouched Vacation and every
   * colour included, so nothing else about a mode changes with its place. An
   * empty list is written as `[]`: an absent one means Vacation alone.
   */
  set modes(modes: DraftMode[]) {
    this.host.setValue(HOUSE_MODES_PATH, modes);
  }

  change(id: string, changes: JsonObject): void {
    this.modes = this.modes.map((mode) => (mode.id === id ? { ...mode, ...changes } : mode));
  }

  move(from: number, to: number): void {
    const modes = this.modes;
    modes.splice(to, 0, ...modes.splice(from, 1));
    this.modes = modes;
  }

  startAdding = (): void => {
    this.adding = true;
    this._updateAndFocus(".new-house-mode");
  };

  /** The field was left: a name typed in it becomes a mode, whose id then outlives every rename. */
  finishAdding(typed: string): void {
    if (!this.adding) return;
    this.adding = false;
    this.host.requestUpdate();
    const name = typed.trim();
    if (!name) return;
    const modes = this.modes;
    // A deleted mode keeps its id until the save, or the new one would inherit its periods.
    const taken = [NORMAL_HOUSE_MODE, ...this.removedIds, ...modes.map((mode) => mode.id)];
    this.modes = [
      ...modes,
      { id: slugId(name, taken, "mode"), name, color: nextHouseModeColor(modes.map((mode) => mode.color)) },
    ];
  }

  askToDelete(mode: DraftMode): void {
    this.deleting = mode;
    this._updateAndFocus(".delete-house-mode-dialog .cancel");
  }

  cancelDelete = (): void => {
    this.deleting = null;
    this.host.requestUpdate();
  };

  confirmDelete(withHistory: boolean): void {
    const { id } = this.deleting!;
    this.deleting = null;
    this.removedIds = [...this.removedIds, id];
    if (withHistory) this.confirmedRemovals = [...this.confirmedRemovals, id];
    this.modes = this.modes.filter((mode) => mode.id !== id);
  }

  resetDraft(): void {
    this.deleting = null;
    this.adding = false;
    this.forgetRemovals(this.removedIds);
  }

  /** The draft went, or these went with a save. */
  forgetRemovals(ids: readonly string[]): void {
    this.removedIds = this.removedIds.filter((id) => !ids.includes(id));
    this.confirmedRemovals = this.confirmedRemovals.filter((id) => !ids.includes(id));
  }

  /** What a mode has learned so far; 0 while it counts as Normal. */
  learnedHours(id: string): number {
    return this.payload?.modes.find((mode) => mode.id === id)?.learnedHours ?? 0;
  }

  days(hours: number): string {
    return learnedDays(hours, hassLocale(this.host.hass!));
  }

  private _updateAndFocus(selector: string): void {
    this.host.requestUpdate();
    void this.host.updateComplete.then(() => this.host.renderRoot.querySelector<HTMLElement>(selector)?.focus());
  }
}

/** What a mode with or without its own forecast has learned; blank until it is read. */
function forecastStatus(host: HelmanConfigEditorPanel, controller: HouseModesController, mode: DraftMode): string {
  if (mode.own_forecast !== true) return host._t("editor.house_modes.counts_as_normal");
  if (!controller.payload) return "";
  return controller.payload.modes.some((stored) => stored.id === mode.id && stored.inUse)
    ? host._t("editor.house_modes.learned", { days: controller.days(controller.learnedHours(mode.id)) })
    : host._t("editor.house_modes.uses_normal");
}

function renderMode(host: HelmanConfigEditorPanel, controller: HouseModesController, mode: DraftMode): TemplateResult {
  const iconLabel = host._t("editor.house_modes.icon");
  const forecastLabel = host._t("editor.house_modes.own_forecast");
  return html`
    <div class="house-mode" data-house-mode=${mode.id} style="--mode-color: ${mode.color}">
      ${renderDragHandle(host)}
      <span class="house-mode-look">
        <ha-icon .icon=${houseModeIcon(mode)}></ha-icon>
        <ha-selector
          .hass=${host.hass}
          .selector=${{ icon: {} }}
          .label=${iconLabel}
          .required=${false}
          .value=${stringValue(mode.icon)}
          @value-changed=${(event: CustomEvent<{ value?: string }>) => {
            event.stopPropagation();
            const { icon: _icon, ...rest } = mode;
            const icon = event.detail.value;
            controller.modes = controller.modes.map((other) =>
              other.id === mode.id ? { ...rest, ...(icon ? { icon } : {}) } as DraftMode : other,
            );
          }}
        ></ha-selector>
      </span>
      <span class="house-mode-look">
        <input
          type="color"
          aria-label=${host._t("editor.house_modes.color")}
          title=${host._t("editor.house_modes.color")}
          .value=${mode.color}
          @change=${(event: Event) => controller.change(mode.id, { color: (event.currentTarget as HTMLInputElement).value })}
        />
      </span>
      <input
        class="house-mode-name"
        aria-label=${host._t("editor.house_modes.name")}
        .value=${mode.name}
        @change=${(event: Event) =>
          controller.change(mode.id, { name: (event.currentTarget as HTMLInputElement).value.trim() })}
      />
      <div class="list-actions">
        ${renderRemoveButton(host, {
          className: "remove-house-mode",
          asksItself: true,
          // Until the periods are read, the question could not say what goes.
          disabled: controller.payload === null,
          onRemove: () => controller.askToDelete(mode),
        })}
      </div>
      <label class="house-mode-forecast">
        <ha-switch
          .checked=${mode.own_forecast === true}
          @change=${(event: Event) =>
            controller.change(mode.id, { own_forecast: (event.currentTarget as HTMLElement & { checked: boolean }).checked })}
        ><span class="visually-hidden">${forecastLabel}</span></ha-switch>
        <span class="house-mode-forecast-text">
          <span>${forecastLabel}</span>
          <span class="house-mode-status">${forecastStatus(host, controller, mode)}</span>
        </span>
      </label>
    </div>
  `;
}

/** The folded House modes row of the House section. */
export function renderHouseModes(host: HelmanConfigEditorPanel, controller: HouseModesController): TemplateResult {
  const modes = controller.modes;
  const normal = houseModeName([{ id: NORMAL_HOUSE_MODE, name: null }], NORMAL_HOUSE_MODE, host.localizeFunction);
  const normalHours = controller.learnedHours(NORMAL_HOUSE_MODE);
  const nameLabel = host._t("editor.house_modes.name");
  return renderMoreRow(
    host,
    {
      labelKey: "editor.house_modes.title",
      helpKey: "editor.house_modes.help",
      summary: joinSummary([normal, countSummary(host, "editor.house_modes.count", modes.length)]),
      row: "house_modes",
    },
    html`
      <div class="house-modes">
        <div class="house-mode house-mode--normal" data-house-mode=${NORMAL_HOUSE_MODE}
          style="--mode-color: ${houseModeColor([], NORMAL_HOUSE_MODE)}">
          <ha-icon .icon=${houseModeIcon({ id: NORMAL_HOUSE_MODE })}></ha-icon>
          <span>${normal}</span>
          <span class="house-mode-status">${joinSummary([
            host._t("editor.house_modes.built_in"),
            normalHours ? host._t("editor.house_modes.learned", { days: controller.days(normalHours) }) : "",
          ])}</span>
        </div>
        ${renderSortableList({
          items: modes,
          containerClass: "house-modes",
          renderItem: (mode) => renderMode(host, controller, mode),
          onMove: (from, to) => controller.move(from, to),
        })}
        ${controller.adding
          ? html`<input
              class="new-house-mode"
              aria-label=${nameLabel}
              placeholder=${nameLabel}
              @change=${(event: Event) => controller.finishAdding((event.currentTarget as HTMLInputElement).value)}
              @blur=${() => controller.finishAdding("")}
            />`
          : renderAddLeaf(host._t("editor.house_modes.add"), controller.startAdding, "add-house-mode")}
      </div>
    `,
  );
}

/** Asks before a mode goes, saying what goes with it. */
export function renderDeleteHouseModeDialog(
  host: HelmanConfigEditorPanel,
  controller: HouseModesController,
): TemplateResult | typeof nothing {
  const mode = controller.deleting;
  if (!mode) return nothing;
  const t = (key: string, values?: Record<string, string | number>) => host._t(`editor.house_modes.delete.${key}`, values);
  const periods = controller.payload?.periods.filter((period) => period.mode === mode.id).length ?? 0;
  const own = controller.payload?.modes.find((stored) => stored.id === mode.id)?.ownForecast ?? false;
  const values = {
    periods: countSummary(host, "editor.house_modes.periods", periods),
    days: controller.days(controller.learnedHours(mode.id)),
  };
  const lost = !periods ? t("no_periods") : own ? t("with_forecast", values) : t("without_forecast", values);
  return html`
    <div class="help-overlay" @click=${controller.cancelDelete}
      @keydown=${(event: KeyboardEvent) => { if (event.key === "Escape") controller.cancelDelete(); }}>
      <div class="help-dialog delete-house-mode-dialog" role="alertdialog" aria-modal="true"
        aria-labelledby="delete-house-mode-title" aria-describedby="delete-house-mode-text"
        @click=${(event: Event) => event.stopPropagation()}>
        <div class="help-dialog-header"><strong id="delete-house-mode-title">${t("title", { name: mode.name })}</strong></div>
        <p id="delete-house-mode-text">${lost}</p>
        <p class="help-dialog-body">${t("on_save")}</p>
        <div class="actions">
          <button type="button" class="cancel" @click=${controller.cancelDelete}>${host._t("editor.actions.cancel")}</button>
          <button type="button" class="danger" @click=${() => controller.confirmDelete(periods > 0)}>${t(periods ? "confirm" : "confirm_empty")}</button>
        </div>
      </div>
    </div>
  `;
}
