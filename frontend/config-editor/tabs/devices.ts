import {
  DeviceListController,
  renderDeviceList,
  renderAddDevice,
} from "../../cards/shared/devices/device-list";
import { html, nothing, type ReactiveController, type TemplateResult } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { keyed } from "lit/directives/keyed.js";
import { mdiDragVertical } from "@mdi/js";
import { LatestRequest } from "../../cards/shared/data/latest-request";
import { callHelman } from "../../cards/shared/data/helman-commands";
import { SECTION_SCOPE_IDS } from "../config-editor-scopes";
import {
  countSummary,
  formatError,
  renderAddLeaf,
  renderBooleanField,
  renderLabelRow,
  renderMoreRow,
  renderOptionalTextField,
  renderSvgIcon,
  stringValue,
} from "../../cards/shared/config/form-fields";
import {
  renderDragHandle,
  renderRemoveButton,
  renderSortableList,
} from "../../cards/shared/config/sortable-list";
import {
  appendListItem,
  asJsonArray,
  asJsonObject,
  cloneJson,
  getValueAtPath,
  removeListItem,
  setValueAtPath,
} from "../../cards/shared/config/config-document";
import {
  assignGroup,
  assignPhase,
  consumerGroups,
  consumerPhases,
  DEVICE_FILTERS,
  DEVICE_PHASES,
  isDevicePhase,
  deviceChildren,
  isSchedulable,
  iterDevices,
  renameGroupReferences,
  slugId,
  stripGroupReferences,
  type DeviceEntry,
  type DeviceFilter,
  type GroupedDeviceEntry,
} from "../../cards/shared/config/devices";
import {
  deviceIdentityTargets,
  deviceName,
} from "../../cards/shared/devices/helman-device-editor";
import type { EnergyDeviceRow, EnergyExportPreview, EnergyImportPreview } from "../../cards/helman-api";
import { configDefaultValue } from "../../cards/shared/config/config-defaults";
import type {
  JsonObject,
  PathSegment,
} from "../../cards/shared/config/types";
import type { HelmanConfigEditorPanel } from "../helman-config-editor";

/** A group's device chips move between lists but never sort within one. */
const MEMBER_SORTABLE_OPTIONS = { sort: false };

const stopEvent = (event: Event): void => event.stopPropagation();

/**
 * Controller for the Devices tab.
 *
 * Exposes inspection targets to the panel (`extraTargets`) and owns filter state,
 * energy import preview, and groupings / phase board mutations. Device lists
 * and their YAML modes are shared with the device edit dialog.
 */
export class DevicesTabController implements ReactiveController {
  /** Which devices the Devices tab lists; the rest stay rendered but hidden. */
  private _deviceFilter: DeviceFilter = "all";
  get deviceFilter(): DeviceFilter {
    return this._deviceFilter;
  }
  set deviceFilter(value: DeviceFilter) {
    if (this._deviceFilter === value) return;
    this._deviceFilter = value;
    this.host.requestUpdate();
  }

  private _energyImport: { preview: EnergyImportPreview; draft: JsonObject } | null = null;
  get energyImport(): { preview: EnergyImportPreview; draft: JsonObject } | null {
    return this._energyImport;
  }
  set energyImport(value: { preview: EnergyImportPreview; draft: JsonObject } | null) {
    if (this._energyImport === value) return;
    this._energyImport = value;
    this.host.requestUpdate();
  }

  private _deviceActionMessage = "";
  get deviceActionMessage(): string {
    return this._deviceActionMessage;
  }
  set deviceActionMessage(value: string) {
    if (this._deviceActionMessage === value) return;
    this._deviceActionMessage = value;
    this.host.requestUpdate();
  }

  private _importLoading = false;
  get importLoading(): boolean {
    return this._importLoading;
  }
  set importLoading(value: boolean) {
    if (this._importLoading === value) return;
    this._importLoading = value;
    this.host.requestUpdate();
  }

  public readonly energyImportRequest = new LatestRequest<object>();

  /** The Energy export preview, for the saved config, valid while the draft is the one it opened on. */
  private _energyExport: { preview: EnergyExportPreview; draft: JsonObject } | null = null;
  get energyExport(): { preview: EnergyExportPreview; draft: JsonObject } | null {
    return this._energyExport;
  }
  set energyExport(value: { preview: EnergyExportPreview; draft: JsonObject } | null) {
    if (this._energyExport === value) return;
    this._energyExport = value;
    this.host.requestUpdate();
  }

  /** A preview or an Apply of the Energy export is in flight. */
  private _exportBusy = false;
  get exportBusy(): boolean {
    return this._exportBusy;
  }
  set exportBusy(value: boolean) {
    if (this._exportBusy === value) return;
    this._exportBusy = value;
    this.host.requestUpdate();
  }

  public readonly energyExportRequest = new LatestRequest<object>();

  readonly list: DeviceListController;

  constructor(public readonly host: HelmanConfigEditorPanel) {
    this.host.addController(this);
    this.list = new DeviceListController(host, {
      config: () => host.config,
      savedConfig: () => host.savedConfig,
      resolvedConfig: () => host.resolvedConfig(),
      hass: () => host.hass,
      vendors: () => host.vendors,
      validation: () => host.validation,
      inspections: () => host.inspections.results,
      t: (key, values) => host._t(key, values),
      narrow: () => host.narrow ?? false,
      mutate: (mutator) => host._applyMutation(mutator),
      reportError: (text) => host.setMessage(text ? { kind: "error", text } : null),
      deviceVisible: (device) => this.deviceMatchesFilter(device),
      energyEstimate: (device, path) => {
        const config = host.resolvedConfig() ?? {};
        return host.trainingTab.deviceEnergyEstimate(
          asJsonObject(getValueAtPath(config, path)) ?? device,
          path.length > 3 ? asJsonObject(getValueAtPath(config, path.slice(0, -2))) ?? null : null,
        );
      },
    });
  }

  hostConnected(): void {}

  /** Every device's name and icon path, for the shared poll, while a tab that lists devices is open. */
  extraTargets(): { key: string; path: PathSegment[]; always: boolean }[] {
    if (this.host.activeTab !== "devices" && this.host.activeTab !== "energy_nodes") return [];
    return iterDevices(this.host.config).flatMap(({ path }) => deviceIdentityTargets(path));
  }

  deviceMatchesFilter(device: JsonObject): boolean {
    if (this.deviceFilter === "all") return true;
    return (
      isSchedulable(device) === (this.deviceFilter === "schedulable") ||
      deviceChildren(device).some((child) => this.deviceMatchesFilter(child))
    );
  }

  async previewEnergyImport(): Promise<void> {
    if (!this.host.hass || !this.host.config) return;
    const draft = this.host.config;
    const hass = this.host.hass;
    const request = this.energyImportRequest.begin({ draft, hass });
    if (request === null) return;
    this.energyImport = null;
    this.deviceActionMessage = "";
    if (draft.devices != null && !asJsonObject(draft.devices)) {
      this.deviceActionMessage = this.host._t("editor.messages.import_energy_invalid_devices");
      return;
    }
    this.importLoading = true;
    this.host.requestUpdate();
    try {
      const preview = await callHelman(hass, "helman/preview_energy_import", { config: draft });
      if (this.host.config === draft && this.energyImportRequest.isCurrent(request))
        this.energyImport = { preview, draft };
    } catch (error) {
      if (this.host.config === draft && this.energyImportRequest.isCurrent(request))
        this.deviceActionMessage = formatError(error, this.host._t("editor.messages.import_energy_failed"));
    } finally {
      if (this.energyImportRequest.isCurrent(request)) {
        this.importLoading = false;
        this.host.requestUpdate();
      }
    }
  }

  /** Preview what exporting the saved devices would change in the Energy dashboard. */
  async previewEnergyExport(): Promise<void> {
    const hass = this.host.hass;
    const draft = this.host.config;
    if (!hass || !draft || this.host.devicesUnsaved) return;
    const request = this.energyExportRequest.begin({ draft, hass });
    if (request === null) return;
    this.energyExport = null;
    this.deviceActionMessage = "";
    this.exportBusy = true;
    try {
      const preview = await callHelman(hass, "helman/preview_energy_export", {});
      if (this.host.config === draft && this.energyExportRequest.isCurrent(request))
        this.energyExport = { preview, draft };
    } catch (error) {
      if (this.host.config === draft && this.energyExportRequest.isCurrent(request))
        this.deviceActionMessage = formatError(error, this.host._t("editor.messages.export_energy_failed"));
    } finally {
      if (this.energyExportRequest.isCurrent(request)) this.exportBusy = false;
    }
  }

  /** Write the previewed rows; the backend refuses them if Energy or Helman moved since. */
  async applyEnergyExport(): Promise<void> {
    const hass = this.host.hass;
    const current = this.energyExport;
    if (!hass || !current || this.exportBusy || current.draft !== this.host.config || this.host.devicesUnsaved)
      return;
    this.energyExportRequest.reset();
    this.exportBusy = true;
    this.deviceActionMessage = "";
    try {
      await callHelman(hass, "helman/apply_energy_export", { fingerprint: current.preview.fingerprint });
      this.host.setMessage({ kind: "success", text: this.host._t("editor.messages.export_energy_done") });
    } catch (error) {
      this.deviceActionMessage = formatError(error, this.host._t("editor.messages.export_energy_failed"));
    } finally {
      this.energyExport = null;
      this.exportBusy = false;
    }
  }

  handleAddGrouping = (): void => {
    const groupings = asJsonArray(this.host._getValue(["devices", "groupings"])) ?? [];
    const name = this.host._t("editor.dynamic.new_grouping", { index: groupings.length + 1 });
    const id = slugId(name, groupings.map((grouping) => stringValue(asJsonObject(grouping)?.id)), "grouping");
    this.host._applyMutation((draft) => {
      appendListItem(draft, ["devices", "groupings"], { id, name, groups: [] });
    });
  };

  handleAddGroup(groupingIndex: number): void {
    const groupsPath: PathSegment[] = ["devices", "groupings", groupingIndex, "groups"];
    const groups = asJsonArray(this.host._getValue(groupsPath)) ?? [];
    const number = groups.length + 1;
    const name = this.host._t("editor.dynamic.new_group", { index: number });
    const id = slugId(name, groups.map((group) => stringValue(asJsonObject(group)?.id)), "group");
    this.host._applyMutation((draft) => {
      appendListItem(draft, groupsPath, { id, name, short_name: String(number) });
    });
  }

  handleRemoveGrouping(index: number): void {
    const groupingId = stringValue(this.host._getValue(["devices", "groupings", index, "id"]));
    this.host._applyMutation((draft) => {
      removeListItem(draft, ["devices", "groupings"], index);
      stripGroupReferences(draft, groupingId);
    });
  }

  async handleRenameGrouping(index: number, input: HTMLInputElement): Promise<void> {
    const newId = this.commitId(["devices", "groupings"], index, input, "grouping", (draft, oldId, id) =>
      renameGroupReferences(draft, oldId, id),
    );
    if (newId === null) return;
    await this.host.updateComplete;
    const card = this.host.renderRoot?.querySelector<HTMLDetailsElement>(
      `details.more-row[data-row="grouping:${newId}"]`,
    );
    if (card) card.open = true;
  }

  handleRenameGroup(groupingIndex: number, groupIndex: number, input: HTMLInputElement): void {
    const groupingPath: PathSegment[] = ["devices", "groupings", groupingIndex];
    const groupingId = stringValue(this.host._getValue([...groupingPath, "id"]));
    this.commitId([...groupingPath, "groups"], groupIndex, input, "group", (draft, oldId, id) =>
      renameGroupReferences(draft, groupingId, id, oldId),
    );
  }

  commitId(
    listPath: PathSegment[],
    index: number,
    input: HTMLInputElement,
    fallback: string,
    rewrite: (draft: JsonObject, oldId: string, newId: string) => void,
  ): string | null {
    const entries = asJsonArray(this.host._getValue(listPath)) ?? [];
    const oldId = stringValue(asJsonObject(entries[index])?.id);
    const siblings = entries
      .filter((_, otherIndex) => otherIndex !== index)
      .map((entry) => stringValue(asJsonObject(entry)?.id));
    const raw = input.value;
    const newId = raw.trim() ? slugId(raw, siblings, fallback) : oldId;
    if (newId === oldId) {
      input.value = oldId;
      return null;
    }
    this.list.resetDeviceModes();
    this.host._omitScopeIdsFromYaml([SECTION_SCOPE_IDS.devices.consumers]);
    this.host._applyMutation((draft) => {
      setValueAtPath(draft, [...listPath, index, "id"], newId);
      rewrite(draft, oldId, newId);
    });
    return newId;
  }

  handleRemoveGroup(groupingIndex: number, groupIndex: number): void {
    const groupingPath: PathSegment[] = ["devices", "groupings", groupingIndex];
    const groupingId = stringValue(this.host._getValue([...groupingPath, "id"]));
    const groupId = stringValue(this.host._getValue([...groupingPath, "groups", groupIndex, "id"]));
    this.host._applyMutation((draft) => {
      removeListItem(draft, [...groupingPath, "groups"], groupIndex);
      stripGroupReferences(draft, groupingId, groupId);
    });
  }
}

export function renderEnergyImport(
  host: HelmanConfigEditorPanel,
  controller: DevicesTabController,
): TemplateResult | typeof nothing {
  if (!controller.energyImport || controller.energyImport.draft !== host.config)
    return nothing;
  const { preview } = controller.energyImport;
  const hasChanges =
    preview.additions.length +
    preview.powerEntities.length +
    preview.nestingChanges.length > 0;
  return html`<div class="list-card energy-import-preview">
    <strong>${host._t("editor.import.preview")}</strong>
    <p>${host._t("editor.import.draft_only")}</p>
    <ul>
      ${preview.additions.map((item) => html`<li>${host._t("editor.import.add")}: ${item.deviceId} — ${item.energyEntityId}${item.powerEntityId ? html`, ${item.powerEntityId}` : nothing}${item.parentId ? html` → ${item.parentId}` : nothing}</li>`)}
      ${preview.powerEntities.map((item) => html`<li>${host._t("editor.import.power")}: ${item.deviceId} → ${item.entityId}</li>`)}
      ${preview.nestingChanges.map((item) => html`<li>${host._t("editor.import.move")}: ${item.deviceId} → ${item.parentId}</li>`)}
      ${preview.skippedRows.map((item) => html`<li>${host._t("editor.import.skipped")}: ${item.energy_entity_id} — ${host._t(`editor.import.skip_reasons.${item.reason}`, { device: item.device_id ?? "" })}</li>`)}
      ${preview.warnings.map((item) => html`<li class="message info">${host._t(`editor.import.warnings.${item.reason}`, { meter: item.energy_entity_id, device: item.device_id ?? "" })}</li>`)}
      ${preview.validation.errors.length ? html`<li>${host._t("editor.import.blocked")}</li>` : nothing}
      ${preview.validation.errors.map((item) => html`<li class="message error">${item.path}: ${item.message}</li>`)}
    </ul>
    ${!hasChanges ? html`<p>${host._t("editor.import.no_changes")}</p>` : nothing}
    <div class="inline-actions">
    <button
      class="add-button primary apply-energy-import"
      type="button"
      ?disabled=${!preview.validation.valid || !hasChanges}
      @click=${() => {
        if (
          !controller.energyImport ||
          controller.energyImport.draft !== host.config ||
          !preview.validation.valid ||
          !hasChanges
        )
          return;
        controller.list.resetDeviceModes();
        host._applyMutation((draft) => {
          draft.devices = { ...(asJsonObject(draft.devices) ?? {}), consumers: cloneJson(preview.devices) };
        });
        controller.energyImport = null;
        host.requestUpdate();
      }}
    >
      ${host._t("editor.actions.apply")}
    </button>
    <button
      class="add-button cancel-energy-import"
      type="button"
      @click=${() => {
        controller.energyImport = null;
        host.requestUpdate();
      }}
    >
      ${host._t("editor.actions.cancel")}
    </button>
    </div>
  </div>`;
}

/** An Energy row as the preview lists it: its name, meter, power and parent meter. */
function describeEnergyRow(row: Partial<EnergyDeviceRow>): string {
  const parts = [row.stat_consumption, row.stat_rate].filter(Boolean).join(", ");
  const parent = row.included_in_stat ? ` → ${row.included_in_stat}` : "";
  return row.name ? `${row.name} — ${parts}${parent}` : `${parts}${parent}`;
}

const ENERGY_ROW_FIELDS = ["name", "stat_rate", "included_in_stat"] as const;

export function renderEnergyExport(
  host: HelmanConfigEditorPanel,
  controller: DevicesTabController,
): TemplateResult | typeof nothing {
  if (!controller.energyExport || controller.energyExport.draft !== host.config || host.devicesUnsaved)
    return nothing;
  const { preview } = controller.energyExport;
  const hasChanges =
    preview.added.length + preview.removed.length + preview.changed.length > 0 || preview.orderChanged;
  return html`<div class="list-card energy-export-preview">
    <strong>${host._t("editor.export.preview")}</strong>
    <p>${host._t("editor.export.overwrite_note")}</p>
    <ul>
      ${preview.added.map((row) => html`<li>${host._t("editor.export.add")}: ${describeEnergyRow(row)}</li>`)}
      ${preview.removed.map((row) => html`<li>${host._t("editor.export.remove")}: ${describeEnergyRow(row)}</li>`)}
      ${preview.changed.map(
        ({ before, after }) => html`<li>
          ${host._t("editor.export.change")}: ${after.name ?? after.stat_consumption} —
          ${ENERGY_ROW_FIELDS.filter((field) => before[field] !== after[field])
            .map((field) => `${field}: ${before[field] ?? "—"} → ${after[field] ?? "—"}`)
            .join("; ")}
        </li>`,
      )}
      ${preview.orderChanged ? html`<li>${host._t("editor.export.order_changed")}</li>` : nothing}
      ${preview.skipped.map(
        (item) => html`<li>${host._t("editor.export.skipped")}: ${item.name || item.deviceId} — ${host._t(`editor.export.skip_reasons.${item.reason}`)}</li>`,
      )}
    </ul>
    ${!hasChanges ? html`<p>${host._t("editor.export.no_changes")}</p>` : nothing}
    <div class="inline-actions">
      <button
        class="add-button primary apply-energy-export"
        type="button"
        ?disabled=${!hasChanges || controller.exportBusy}
        @click=${() => controller.applyEnergyExport()}
      >
        ${host._t("editor.actions.apply")}
      </button>
      <button
        class="add-button cancel-energy-export"
        type="button"
        @click=${() => {
          controller.energyExportRequest.reset();
          controller.energyExport = null;
        }}
      >
        ${host._t("editor.actions.cancel")}
      </button>
    </div>
  </div>`;
}

export function renderDeviceFilter(
  host: HelmanConfigEditorPanel,
  controller: DevicesTabController,
): TemplateResult {
  return html`
    <div
      class="mode-toggle device-filter"
      role="group"
      aria-label=${host._t("editor.device_filter.label")}
    >
      ${DEVICE_FILTERS.map(
        (filter) => html`
          <button
            type="button"
            class=${controller.deviceFilter === filter ? "active" : ""}
            aria-pressed=${controller.deviceFilter === filter}
            @click=${() => {
              controller.deviceFilter = filter;
              host.requestUpdate();
            }}
          >
            ${host._t(`editor.device_filter.${filter}`)}
          </button>
        `,
      )}
    </div>
  `;
}

type MemberDrag = { path: PathSegment[]; source: string | null };
type MemberDetails = (entry: DeviceEntry, name: string) => TemplateResult;
/** Why a member cannot be dragged out of this list; its chip is dashed. */
type FixedMember = (entry: DeviceEntry) => string | undefined;

function renderMemberChip(
  host: HelmanConfigEditorPanel,
  entry: DeviceEntry,
  source: string | null,
  details?: MemberDetails,
  fixed?: FixedMember,
): TemplateResult {
  const { device, parent, path } = entry;
  const name = deviceName(host, host.inspections.results, device, path);
  const reason = fixed?.(entry);
  return html`
    <div class="member-chip ${reason ? "fixed" : "draggable"}" title=${reason ?? nothing}
      data-device-id=${stringValue(device.id)} .sortableData=${{ path, source }}>
      ${reason ? nothing : renderSvgIcon(mdiDragVertical, "member-chip-glyph")}
      <span class="member-name">${name}</span>
      ${details ? details(entry, name) : parent
        ? html`<span class="member-parent">${deviceName(host, host.inspections.results, parent, path.slice(0, -2))}</span>`
        : nothing}
    </div>
  `;
}

/** Without an assignment handler the lane only supplies chips. HA rolls the original chip back after a drop. */
export function renderGroupMembers(
  host: HelmanConfigEditorPanel,
  dragGroup: string,
  bucketId: string | null,
  members: DeviceEntry[],
  assign: ((draft: JsonObject, path: PathSegment[], target: string | null, source: string | null) => boolean) | null,
  details?: MemberDetails,
  fixed?: FixedMember,
): TemplateResult {
  return html`
    <ha-sortable
      group=${assign ? dragGroup : nothing}
      draggable-selector=".member-chip.draggable"
      .options=${assign ? MEMBER_SORTABLE_OPTIONS : { ...MEMBER_SORTABLE_OPTIONS, group: { name: dragGroup, put: false } }}
      @item-added=${(event: Event) => {
        event.stopPropagation();
        const data = (event as CustomEvent<{ data?: MemberDrag }>).detail?.data;
        if (!assign || !data) return;
        host._applyMutation((draft) => assign(draft, data.path, bucketId, data.source));
      }}
      @item-moved=${stopEvent}
      @item-removed=${stopEvent}
    >
      <div class="group-members" data-group-id=${bucketId ?? ""}>
        ${repeat(
          members,
          (entry) => entry.path.join("."),
          (entry) => renderMemberChip(host, entry, bucketId, details, fixed),
        )}
      </div>
    </ha-sortable>
  `;
}

/** A lane of member chips under its label: a phase, a group's Unassigned. */
function renderLane(label: string, lane: TemplateResult): TemplateResult {
  return html`
    <div class="member-lane">
      <span class="member-lane-label">${label}</span>
      ${lane}
    </div>
  `;
}

export function renderGroupRow(
  host: HelmanConfigEditorPanel,
  controller: DevicesTabController,
  group: JsonObject,
  groupingIndex: number,
  groupIndex: number,
  groupingId: string,
  members: GroupedDeviceEntry[],
): TemplateResult {
  const path: PathSegment[] = ["devices", "groupings", groupingIndex, "groups", groupIndex];
  const groupId = stringValue(group.id);
  const nameLabel = host._t("editor.fields.group_name");
  const idLabel = host._t("editor.fields.group_id");
  const shortNameLabel = host._t("editor.fields.group_short_name");
  return html`
    <div class="group-row">
      ${renderDragHandle(host)}
      <div class="field field-compact group-name-cell">
        <input
          class="group-name-input"
          .value=${stringValue(group.name)}
          aria-label=${nameLabel}
          @change=${(event: Event) =>
            host._setRequiredString([...path, "name"], (event.currentTarget as HTMLInputElement).value)}
        />
      </div>
      <div class="field field-compact group-id-cell">
        <input
          class="group-id-input"
          .value=${groupId}
          aria-label=${idLabel}
          @change=${(event: Event) =>
            controller.handleRenameGroup(groupingIndex, groupIndex, event.currentTarget as HTMLInputElement)}
        />
      </div>
      <div class="field field-compact group-short-name-cell">
        <input
          class="group-short-name-input"
          .value=${stringValue(group.short_name)}
          aria-label=${shortNameLabel}
          @change=${(event: Event) =>
            host._setRequiredString([...path, "short_name"], (event.currentTarget as HTMLInputElement).value)}
        />
      </div>
      <div class="list-actions">
        ${renderRemoveButton(host, {
          className: "remove-group",
          onRemove: () => controller.handleRemoveGroup(groupingIndex, groupIndex),
        })}
      </div>
      ${renderGroupMembers(
        host,
        "helman-grouping-" + groupingId,
        groupId,
        members.filter((entry) => entry.group === groupId),
        (draft, devicePath, bucketId) => assignGroup(draft, devicePath, groupingId, bucketId),
      )}
    </div>
  `;
}

/**
 * One grouping as a folded row: its name, and how many groups and assigned
 * devices it has. Open, its name and id, a line per group with its members
 * under it, and Unassigned as the last lane.
 */
export function renderGrouping(
  host: HelmanConfigEditorPanel,
  controller: DevicesTabController,
  grouping: JsonObject,
  index: number,
): TemplateResult {
  const path: PathSegment[] = ["devices", "groupings", index];
  const groups = asJsonArray(grouping.groups) ?? [];
  const groupingId = stringValue(grouping.id);
  const members = consumerGroups(host.config, groupingId);
  const groupIds = new Set(groups.map((group) => stringValue(asJsonObject(group)?.id)));
  const assigned = members.filter((entry) => entry.group !== null && groupIds.has(entry.group)).length;
  return renderMoreRow(
    host,
    {
      labelKey: "editor.card.grouping",
      title: stringValue(grouping.name) || groupingId,
      summary: [
        countSummary(host, "editor.summaries.groups", groups.length),
        countSummary(host, "editor.summaries.devices_assigned", assigned),
      ].join(" · "),
      row: `grouping:${groupingId}`,
      actions: renderRemoveButton(host, {
        className: "remove-grouping",
        onRemove: () => controller.handleRemoveGrouping(index),
        label: host._t("editor.actions.remove_grouping"),
      }),
    },
    html`
      <div class="field-grid grouping-name">
        <div class="field">
          ${renderLabelRow(host, "editor.fields.grouping_name")}
          <input
            class="grouping-name-input"
            .value=${stringValue(grouping.name)}
            @change=${(event: Event) =>
              host._setRequiredString([...path, "name"], (event.currentTarget as HTMLInputElement).value)}
          />
        </div>
        <div class="field">
          ${renderLabelRow(host, "editor.fields.grouping_id")}
          <input
            class="grouping-id-input"
            .value=${groupingId}
            @change=${(event: Event) =>
              controller.handleRenameGrouping(index, event.currentTarget as HTMLInputElement)}
          />
        </div>
      </div>
      ${groups.length > 0
        ? html`
            <div class="group-rows">
              <div class="group-row group-row-head">
                <span></span>
                <span class="group-name-cell">${host._t("editor.fields.group_name")}</span>
                <span class="group-id-cell">${host._t("editor.fields.group_id")}</span>
                <span class="group-short-name-cell">${host._t("editor.fields.group_short_name")}</span>
                <span></span>
              </div>
              ${renderSortableList({
                items: groups,
                containerClass: "group-rows-list",
                renderItem: (group, groupIndex) =>
                  renderGroupRow(host, controller, asJsonObject(group) ?? {}, index, groupIndex, groupingId, members),
                onMove: (oldIndex, newIndex) => host._moveListItem([...path, "groups"], oldIndex, newIndex),
              })}
            </div>
          `
        : nothing}
      ${renderAddLeaf(host._t("editor.actions.add_group"), () => controller.handleAddGroup(index), "add-group")}
      ${renderLane(
        host._t("editor.device_groups.unassigned"),
        renderGroupMembers(
          host,
          "helman-grouping-" + groupingId,
          null,
          members.filter((entry) => entry.group === null || !groupIds.has(entry.group)),
          (draft, devicePath, groupId) => assignGroup(draft, devicePath, groupingId, groupId),
        ),
      )}
    `,
  );
}

export function renderGroupings(
  host: HelmanConfigEditorPanel,
  controller: DevicesTabController,
): TemplateResult {
  const groupings = asJsonArray(host._getValue(["devices", "groupings"])) ?? [];
  if (groupings.length === 0) {
    return html`<div class="message info">${host._t("editor.empty.no_device_groupings")}</div>`;
  }
  return html`
    ${groupings.map((value, index) => {
      const grouping = asJsonObject(value) ?? {};
      return keyed(stringValue(grouping.id), renderGrouping(host, controller, grouping, index));
    })}
  `;
}

/**
 * House phases as a folded row counting each phase's devices and the
 * unassigned ones; open, a lane per phase and Unassigned last.
 */
export function renderPhaseBoard(
  host: HelmanConfigEditorPanel,
  _controller: DevicesTabController,
): TemplateResult {
  const members = consumerPhases(host.config);
  const unassigned = members.filter((entry) => !isDevicePhase(entry.group));
  return renderMoreRow(
    host,
    {
      labelKey: "editor.card.house_phases",
      summary: [
        ...DEVICE_PHASES.map(
          (phase) =>
            host._t("editor.summaries.phase_count", {
              phase: host._t(`editor.device_phases.${phase}`),
              count: members.filter((entry) => entry.group === phase).length,
            }),
        ),
        host._t("editor.summaries.unassigned", { count: unassigned.length }),
      ].join(" · "),
      row: "phases",
    },
    html`
      ${DEVICE_PHASES.map((phase) =>
        renderLane(
          host._t(`editor.device_phases.${phase}`),
          renderGroupMembers(
            host,
            "helman-phases",
            phase,
            members.filter((entry) => entry.group === phase),
            assignPhase,
          ),
        ),
      )}
      ${renderLane(
        host._t("editor.device_phases.unassigned"),
        renderGroupMembers(host, "helman-phases", null, unassigned, assignPhase),
      )}
    `,
  );
}

export function renderDevicesTab(
  host: HelmanConfigEditorPanel,
  controller: DevicesTabController,
): TemplateResult {
  const consumers = asJsonArray(host._getValue(["devices", "consumers"])) ?? [];
  const groupingCount = (asJsonArray(host._getValue(["devices", "groupings"])) ?? []).length;
  return html`
    ${host._renderSectionScope(
      SECTION_SCOPE_IDS.devices.settings,
      html`
        <div class="field-grid">
          ${renderOptionalTextField(
            host,
            ["devices", "name_cleaner_regex"],
            "editor.fields.power_sensor_name_cleaner_regex",
            "editor.helpers.power_sensor_name_cleaner_regex",
            "editor.help.power_sensor_name_cleaner_regex",
          )}
        </div>
      `,
      {
        initialOpen: false,
        helpKey: "editor.help.power_sensor_name_cleaner_regex",
        summary: host._t("editor.summaries.name_cleanup", {
          value: stringValue(host._getValue(["devices", "name_cleaner_regex"])) || host._t("editor.summaries.not_set"),
        }),
      },
    )}

    ${host._renderSectionScope(
      SECTION_SCOPE_IDS.devices.groupings,
      html`
        <div class="list-stack groupings">
          ${renderPhaseBoard(host, controller)}
          ${renderGroupings(host, controller)}
          ${renderAddLeaf(host._t("editor.actions.add_grouping"), controller.handleAddGrouping, "add-grouping")}
        </div>
      `,
      {
        initialOpen: false,
        summary: [
          host._t("editor.card.phases"),
          countSummary(host, "editor.summaries.groupings", groupingCount),
        ].join(" · "),
        helpKey: "editor.notes.device_groupings",
      },
    )}

    ${host._renderSectionScope(
      SECTION_SCOPE_IDS.devices.consumers,
      html`
        <p class="inline-note">${host._t("editor.notes.devices")}</p>
        ${consumers.length > 0
          ? html`${renderDeviceFilter(host, controller)}${renderDeviceList(controller.list, ["devices", "consumers"], null)}`
          : html`<div class="message info devices-empty">${host._t("editor.empty.no_devices")}</div>`}
        ${renderAddDevice(
          controller.list,
          ["devices", "consumers"],
          null,
          html`<button
              class="add-button import-energy"
              type="button"
              ?disabled=${controller.importLoading}
              @click=${() => controller.previewEnergyImport()}
            >
              ${host._t("editor.actions.import_energy")}
            </button>
            <button
              class="add-button export-energy"
              type="button"
              ?disabled=${controller.exportBusy || host.devicesUnsaved}
              title=${host.devicesUnsaved ? host._t("editor.export.save_first") : nothing}
              @click=${() => controller.previewEnergyExport()}
            >
              ${host._t("editor.actions.export_energy")}
            </button>`,
        )}
        ${host.devicesUnsaved
          ? html`<p class="inline-note export-energy-hint">${host._t("editor.export.save_first")}</p>`
          : nothing}
        ${renderBooleanField(
          host,
          ["devices", "energy_dashboard_sync"],
          "editor.fields.energy_dashboard_sync",
          configDefaultValue(host.configDefaults, ["devices", "energy_dashboard_sync"]) === true,
          { helpKey: "editor.help.energy_dashboard_sync", switchClass: "energy-dashboard-sync" },
        )}
        ${controller.deviceActionMessage
          ? html`<div class="message error">${controller.deviceActionMessage}</div>`
          : nothing}
        ${renderEnergyImport(host, controller)}
        ${renderEnergyExport(host, controller)}
      `,
      { initialOpen: false },
    )}
  `;
}
