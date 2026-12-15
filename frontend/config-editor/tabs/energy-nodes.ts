import { html, nothing, type ReactiveController, type TemplateResult } from "lit";
import {
  appendListItem,
  asJsonArray,
  asJsonObject,
  createDailyEnergyEntityDraft,
  createImportPriceWindowDraft,
} from "../../cards/shared/config/config-document";
import { configDefaultValue } from "../../cards/shared/config/config-defaults";
import {
  CONTROLLABLE_ID_INVERTER,
  INVERTER_PATH,
  validationPath,
} from "../../cards/shared/config/devices";
import {
  countSummary,
  renderAddLeaf,
  renderLabelRow,
  renderMoreRow,
  renderMoreSettings,
  renderOptionalNumberField,
  renderOptionalTextField,
  renderSelectFieldWithDefault,
  setRequiredNumber,
  stringValue,
} from "../../cards/shared/config/form-fields";
import {
  renderDragHandle,
  renderRemoveButton,
  renderSortableList,
} from "../../cards/shared/config/sortable-list";
import {
  deviceProfile,
  profileMappings,
  profileMappingSummary,
  renderHardwareProfileFields,
  renderProfileMappingList,
  renderProvidedField,
  vendorProvision,
} from "../../cards/shared/devices/hardware-profile";
import {
  deviceIssues,
  newIssueSections,
  renderDeviceIssues,
  renderIssueCountBadge,
} from "../../cards/shared/devices/helman-device-editor";
import { formatPower } from "../../cards/shared/format";
import { entityName } from "../../cards/node-detail/node-detail-readings";
import type { PathSegment } from "../../cards/shared/config/types";
import { SECTION_SCOPE_IDS } from "../config-editor-scopes";
import type { HelmanConfigEditorPanel } from "../helman-config-editor";

/**
 * Which sign a power sensor uses to carry its quantity, per power device.
 *
 * Mirrors ``POWER_POLARITY_OPTIONS`` in ``custom_components/helman/power_polarity.py``.
 */
export const POWER_POLARITY_OPTIONS = {
  solar: ["positive_is_production", "negative_is_production"],
  house: ["positive_is_consumption", "negative_is_consumption"],
  battery: ["positive_is_charging", "positive_is_discharging"],
  grid: ["positive_is_export", "positive_is_import"],
} as const satisfies Record<string, readonly [string, string]>;

export type PowerPolarityDevice = keyof typeof POWER_POLARITY_OPTIONS;

/** The inverter's folded rows an issue can open; its other fields are always open. */
export type InverterRowKey = "action_options";

/** The inverter row that holds the field an issue points at, or `null` for an open field. */
export function inverterRowOfIssue(path: readonly PathSegment[], issuePath: string): InverterRowKey | null {
  const rest = issuePath.slice(validationPath(path).length).replace(/^\./, "");
  return rest.startsWith("controls.mode.options") ? "action_options" : null;
}

/**
 * The schedule actions an inverter's `controls.mode.options` maps, in the order
 * the card lays them out. Mirrors `CONTROLLABLE_SPECS["inverter"]` in Python:
 * the backend owns the list, this is the editor's copy of it.
 */
export const INVERTER_ACTION_OPTIONS = [
  { key: "normal", labelKey: "editor.fields.normal_option" },
  { key: "charge_to_target_soc", labelKey: "editor.fields.charge_to_target_soc_option" },
  {
    key: "discharge_to_target_soc",
    labelKey: "editor.fields.discharge_to_target_soc_option",
  },
  { key: "stop_charging", labelKey: "editor.fields.stop_charging_option" },
  { key: "stop_discharging", labelKey: "editor.fields.stop_discharging_option" },
  { key: "stop_export", labelKey: "editor.fields.stop_export_option" },
] as const;

const DAILY_ENERGY_ENTITIES_PATH: PathSegment[] = ["energy_nodes", "solar", "forecast", "daily_energy_entity_ids"];
const IMPORT_PRICE_WINDOWS_PATH: PathSegment[] = ["energy_nodes", "grid", "forecast", "import_price_windows"];

/**
 * Controller for the Energy Nodes tab. Holds the inverter's open rows and responds to validation updates.
 */
export class EnergyNodesTabController implements ReactiveController {
  /**
   * The inverter's open folded rows. All start closed; a row that gains a
   * validation issue is opened, and only the reader closes one.
   */
  private _inverterOpenRows = new Set<InverterRowKey>();
  get inverterOpenRows(): Set<InverterRowKey> {
    return this._inverterOpenRows;
  }
  set inverterOpenRows(value: Set<InverterRowKey>) {
    if (this._inverterOpenRows === value) return;
    this._inverterOpenRows = value;
    this.host.requestUpdate();
  }

  /** The inverter issues the last validation report raised, so only new ones open. */
  private _inverterFlaggedIssues = new Set<string>();

  constructor(public readonly host: HelmanConfigEditorPanel) {
    this.host.addController(this);
  }

  hostUpdate(): void {
    const path = [...INVERTER_PATH];
    const { flagged, fresh } = newIssueSections(
      this.host.validation,
      path,
      this._inverterFlaggedIssues,
      (issuePath) => inverterRowOfIssue(path, issuePath),
    );
    if (fresh.length) {
      this._inverterOpenRows = new Set([...this._inverterOpenRows, ...fresh]);
    }
    this._inverterFlaggedIssues = flagged;
  }

  toggleInverterRow(key: InverterRowKey, open: boolean): void {
    const next = new Set(this._inverterOpenRows);
    if (open) next.add(key);
    else next.delete(key);
    this.inverterOpenRows = next;
  }

  handleAddDailyEnergyEntity = (): void => {
    this.host._applyMutation((draft) => {
      appendListItem(draft, DAILY_ENERGY_ENTITIES_PATH, createDailyEnergyEntityDraft());
    });
  };

  handleAddImportPriceWindow = (): void => {
    this.host._applyMutation((draft) => {
      appendListItem(draft, IMPORT_PRICE_WINDOWS_PATH, createImportPriceWindowDraft());
    });
  };
}

export function renderPolarityField(
  host: HelmanConfigEditorPanel,
  device: PowerPolarityDevice,
): TemplateResult {
  const path: PathSegment[] = ["energy_nodes", device, "entities", "power_polarity"];
  const label = (value: string) =>
    host._t(`editor.fields.power_polarity_${value}`);
  const provision = vendorProvision(host.vendors, path);
  if (provision) {
    const value = provision.value;
    return renderProvidedField(
      host,
      path,
      "editor.fields.power_polarity",
      provision,
      nothing,
      typeof value === "string" ? label(value) : null,
      `editor.help.power_polarity_${device}`,
    );
  }
  const options = POWER_POLARITY_OPTIONS[device].map((value) => ({ value, label: label(value) }));
  return renderSelectFieldWithDefault(
    host,
    path,
    "editor.fields.power_polarity",
    options,
    POWER_POLARITY_OPTIONS[device][0],
    `editor.help.power_polarity_${device}`,
  );
}

/** One entity field of a node: where it writes, how it draws, and its short name in a summary. */
interface NodeField {
  path: PathSegment[];
  render: () => TemplateResult;
  /** The key under `editor.summaries.provided`. */
  short: string;
}

function powerEntityField(
  host: HelmanConfigEditorPanel,
  device: PowerPolarityDevice,
  labelKey: string,
  helpKey: string,
  required = false,
): NodeField {
  const path: PathSegment[] = ["energy_nodes", device, "entities", "power"];
  return {
    path,
    short: "power",
    render: () =>
      host._renderEntityGroup(
        path,
        labelKey,
        { includeDomains: ["sensor"], sensorKind: "power", helpKey, required },
        renderPolarityField(host, device),
      ),
  };
}

function entityField(
  host: HelmanConfigEditorPanel,
  path: PathSegment[],
  labelKey: string,
  short: string,
  options: Parameters<HelmanConfigEditorPanel["_renderEntityGroup"]>[2],
): NodeField {
  return { path, short, render: () => host._renderEntityGroup(path, labelKey, options) };
}

/**
 * What a node's "Entities from the profile" row says: how many entities the
 * profile binds, what they are, and how many it left unmapped.
 */
function providedSummary(host: HelmanConfigEditorPanel, shorts: string[], unmapped: number): string {
  const merged = shorts.includes("min_soc") && shorts.includes("max_soc")
    ? shorts.map((short) => (short === "min_soc" ? "min_max_soc" : short)).filter((short) => short !== "max_soc")
    : shorts;
  const names = [...new Set(merged)];
  return joinSummary([
    `${shorts.length} · ${names.map((short) => host._t(`editor.summaries.provided.${short}`)).join(", ")}`,
    unmapped ? host._t("editor.summaries.profile_unmapped", { count: unmapped }) : "",
  ]);
}

/**
 * A node's entity fields, split by who sets them: the ones the inverter's
 * hardware profile provides fold into one "Entities from the profile" row,
 * whose summary counts them and the ones it left unmapped and which starts
 * open while any is unmapped; the rest stay open fields.
 */
function splitByProfile(
  host: HelmanConfigEditorPanel,
  fields: NodeField[],
): { open: TemplateResult[]; profileRow: TemplateResult | typeof nothing; provided: string[]; resolved: string[]; profile: string | null } {
  const open: TemplateResult[] = [];
  const provided: TemplateResult[] = [];
  const shorts: string[] = [];
  const resolved: string[] = [];
  const entityIds: (string | null)[] = [];
  let profile: string | null = null;
  for (const field of fields) {
    const provision = vendorProvision(host.vendors, field.path);
    if (provision) {
      provided.push(field.render());
      shorts.push(field.short);
      if (provision.entityId !== null) resolved.push(field.short);
      entityIds.push(provision.entityId);
      profile = provision.label;
    } else {
      open.push(field.render());
    }
  }
  const profileRow = provided.length
    ? renderMoreRow(
        host,
        {
          labelKey: "editor.more_settings.profile_entities",
          summary: providedSummary(host, shorts, entityIds.filter((entityId) => entityId === null).length),
          row: "profile_entities",
          open: entityIds.includes(null),
        },
        html`<div class="field-grid field-grid--two">${provided}</div>`,
      )
    : nothing;
  return { open, profileRow, provided: shorts, resolved, profile };
}

/** A power in watts as a summary shows it, its served default standing in for an unset one. */
function powerSummary(host: HelmanConfigEditorPanel, path: PathSegment[]): string | null {
  const value = host._getValue(path) ?? configDefaultValue(host.configDefaults, path);
  // "12 kW", not "12.0 kW": a summary reads as prose.
  return typeof value === "number" ? formatPower(value).display.replace(/\.0(?=\s)/, "") : null;
}

/** A 0..1 efficiency as a percentage, its served default standing in for an unset one. */
function percentSummary(host: HelmanConfigEditorPanel, path: PathSegment[]): string {
  const value = host._getValue(path) ?? configDefaultValue(host.configDefaults, path);
  return typeof value === "number" ? `${Math.round(value * 100)} %` : host._t("editor.summaries.not_set");
}

function notSet(host: HelmanConfigEditorPanel, value: string | null): string {
  return value ?? host._t("editor.summaries.not_set");
}

function joinSummary(parts: string[]): string {
  return parts.filter(Boolean).join(" · ");
}

function inverterSummary(host: HelmanConfigEditorPanel): string {
  const inverter = asJsonObject(host._getValue([...INVERTER_PATH])) ?? {};
  const profile = deviceProfile(host.vendors, inverter, CONTROLLABLE_ID_INVERTER);
  if (!profile) {
    const profileId = stringValue(asJsonObject(inverter.profile)?.id);
    return profileId || host._t("editor.values.profile_custom");
  }
  const entryId = stringValue(asJsonObject(inverter.profile)?.entry_id);
  return joinSummary([profile.label, profile.entries?.find((entry) => entry.entryId === entryId)?.title ?? ""]);
}

export function renderInverterSection(
  host: HelmanConfigEditorPanel,
  controller: EnergyNodesTabController,
): TemplateResult {
  const path: PathSegment[] = [...INVERTER_PATH];
  const inverter = asJsonObject(host._getValue(path)) ?? {};
  const modePath: PathSegment[] = [...path, "controls", "mode"];
  const options = asJsonObject(asJsonObject(asJsonObject(inverter.controls)?.mode)?.options) ?? {};
  const optionCount = INVERTER_ACTION_OPTIONS.filter(
    (option) => stringValue(options[option.key]) !== "",
  ).length;
  // A profile that owns the mode control maps every action onto its own select.
  const optionsProvided = vendorProvision(host.vendors, [...modePath, "options"]) !== null;
  const mappings = profileMappings(host, host.vendors, path, CONTROLLABLE_ID_INVERTER);
  const mappedIds = mappings?.entities.map(([, entityId]) => entityId) ?? [];

  return html`
    <div class="inverter-section list-stack">
      ${renderDeviceIssues(host.validation, deviceIssues(host.validation, path))}
      <div class="field-grid field-grid--two">
        ${renderHardwareProfileFields(host, host.vendors, path, CONTROLLABLE_ID_INVERTER)}
      </div>
      ${host._renderEntityGroup([...modePath, "entity_id"], "editor.fields.mode_entity", {
        includeDomains: ["input_select", "select"],
        helperKey: "editor.helpers.mode_entity",
        helpKey: "editor.help.inverter_mode_entity",
      })}
      ${renderMoreSettings(host, [
        mappings
          ? renderMoreRow(
              host,
              {
                labelKey: "editor.more_settings.profile_entities",
                summary: profileMappingSummary(host, mappedIds),
                row: "profile_entities",
                open: mappedIds.includes(null),
              },
              renderProfileMappingList(host, mappings),
            )
          : nothing,
        optionsProvided
          ? nothing
          : renderMoreRow(
              host,
              {
                labelKey: "editor.sections.action_options",
                summary: host._t("editor.summaries.options_set", {
                  count: optionCount,
                  total: INVERTER_ACTION_OPTIONS.length,
                }),
                row: "action_options",
                helpKey: "editor.help.inverter_action_option",
                open: controller.inverterOpenRows.has("action_options"),
                onToggle: (open) => controller.toggleInverterRow("action_options", open),
              },
              html`<div class="field-grid field-grid--two">
                ${INVERTER_ACTION_OPTIONS.map((option) =>
                  renderOptionalTextField(host, [...modePath, "options", option.key], option.labelKey),
                )}
              </div>`,
            ),
      ])}
    </div>
  `;
}

/** One daily energy forecast, as a slim row: drag, its picker, remove. */
export function renderDailyEnergyEntity(host: HelmanConfigEditorPanel, index: number): TemplateResult {
  return html`
    <div class="slim-row daily-energy-row">
      ${renderDragHandle(host)}
      ${host._renderEntityGroup([...DAILY_ENERGY_ENTITIES_PATH, index], "editor.fields.daily_energy_entity", {
        includeDomains: ["sensor"],
        sensorKind: "energy",
        hideLabel: true,
        required: true,
      })}
      <div class="list-actions">
        ${renderRemoveButton(host, { onRemove: () => host._removeListItem(DAILY_ENERGY_ENTITIES_PATH, index) })}
      </div>
    </div>
  `;
}

/** One import price window, as a slim row under the list's column heads: drag, start, end, price, remove. */
export function renderImportPriceWindow(
  host: HelmanConfigEditorPanel,
  windowConfig: unknown,
  index: number,
  unit: string,
): TemplateResult {
  const windowObject = asJsonObject(windowConfig) ?? {};
  const basePath: PathSegment[] = [...IMPORT_PRICE_WINDOWS_PATH, index];
  const time = (key: "start" | "end") => html`
    <div class="field">
      <input
        type="time"
        aria-label=${host._t(`editor.fields.${key}`)}
        .value=${stringValue(windowObject[key])}
        @change=${(event: Event) =>
          host._setRequiredString([...basePath, key], (event.currentTarget as HTMLInputElement).value)}
      />
    </div>
  `;
  return html`
    <div class="slim-row import-window-row">
      ${renderDragHandle(host)}
      ${time("start")}
      ${time("end")}
      <div class="field">
        <div class="number-input-wrap">
          <input
            type="number"
            step="any"
            aria-label=${host._t("editor.fields.price")}
            .value=${stringValue(windowObject.price)}
            @change=${(event: Event) =>
              setRequiredNumber(host, [...basePath, "price"], (event.currentTarget as HTMLInputElement).value)}
          />
          ${unit ? html`<span class="number-input-suffix">${unit}</span>` : nothing}
        </div>
      </div>
      <div class="list-actions">
        ${renderRemoveButton(host, { onRemove: () => host._removeListItem(IMPORT_PRICE_WINDOWS_PATH, index) })}
      </div>
    </div>
  `;
}

/** The grid's import windows: a label and its ?, column heads, a slim row per window and the add leaf. */
function renderImportPriceWindows(host: HelmanConfigEditorPanel, controller: EnergyNodesTabController): TemplateResult {
  const windows = asJsonArray(host._getValue(IMPORT_PRICE_WINDOWS_PATH)) ?? [];
  const unit = stringValue(host._getValue(["energy_nodes", "grid", "forecast", "import_price_unit"]));
  const head = (labelKey: string) => html`<span class="slim-head-cell">${host._t(labelKey)}</span>`;
  return html`
    <div class="field slim-list import-windows">
      ${renderLabelRow(
        host,
        "editor.fields.import_price_windows",
        "editor.notes.grid_import_windows",
        "editor.help.import_window_start",
        "editor.help.import_window_end",
        "editor.help.import_window_price",
      )}
      ${windows.length
        ? html`<div class="slim-row slim-head import-window-row">
            <span></span>
            ${head("editor.fields.start")}
            ${head("editor.fields.end")}
            ${head("editor.fields.price")}
            <span></span>
          </div>`
        : nothing}
      ${renderSortableList({
        items: windows,
        containerClass: "slim-rows",
        renderItem: (windowConfig, index) => renderImportPriceWindow(host, windowConfig, index, unit),
        onMove: (oldIndex, newIndex) => host._moveListItem(IMPORT_PRICE_WINDOWS_PATH, oldIndex, newIndex),
      })}
      ${renderAddLeaf(host._t("editor.actions.add_window"), controller.handleAddImportPriceWindow, "add-import-window")}
    </div>
  `;
}

export function renderEnergyNodesTab(
  host: HelmanConfigEditorPanel,
  controller: EnergyNodesTabController,
): TemplateResult {
  const dailyEnergyEntityIds = asJsonArray(host._getValue(DAILY_ENERGY_ENTITIES_PATH)) ?? [];
  const importPriceWindows = asJsonArray(host._getValue(IMPORT_PRICE_WINDOWS_PATH)) ?? [];
  const resolvedEntity = (path: PathSegment[]): string | null => {
    const provision = vendorProvision(host.vendors, path);
    const entityId = provision ? provision.entityId : stringValue(host._getValue(path));
    return entityId && host.hass ? entityName(host.hass, entityId) : entityId || null;
  };
  const weather = resolvedEntity(["energy_nodes", "solar", "forecast", "weather_entity_id"]);
  const exportPower = powerSummary(host, ["energy_nodes", "grid", "max_allowed_export_power"]);

  const house = splitByProfile(host, [
    powerEntityField(host, "house", "editor.fields.house_power_entity", "editor.help.house_power_entity", true),
    entityField(host, ["energy_nodes", "house", "forecast", "total_energy_entity_id"], "editor.fields.forecast_total_energy_entity", "energy", {
      includeDomains: ["sensor"],
      sensorKind: "energy",
      helpKey: "editor.help.house_forecast_total_energy_entity",
    }),
  ]);
  const solar = splitByProfile(host, [
    powerEntityField(host, "solar", "editor.fields.power_entity", "editor.help.solar_power_entity"),
    entityField(host, ["energy_nodes", "solar", "entities", "today_energy"], "editor.fields.today_energy_entity", "energy", {
      includeDomains: ["sensor"],
      sensorKind: "energy",
      helpKey: "editor.help.solar_today_energy_entity",
    }),
    entityField(host, ["energy_nodes", "solar", "forecast", "total_energy_entity_id"], "editor.fields.forecast_total_energy_entity", "energy", {
      includeDomains: ["sensor"],
      sensorKind: "energy",
      helpKey: "editor.help.solar_forecast_total_energy_entity",
    }),
    entityField(host, ["energy_nodes", "solar", "forecast", "weather_entity_id"], "editor.fields.weather_entity", "weather", {
      includeDomains: ["weather"],
      helpKey: "editor.help.solar_forecast_weather_entity",
    }),
  ]);
  const battery = splitByProfile(host, [
    powerEntityField(host, "battery", "editor.fields.power_entity", "editor.help.battery_power_entity"),
    ...(
      [
        ["remaining_energy", "editor.fields.remaining_energy_entity", "energy", "editor.help.battery_remaining_energy_entity", "energy"],
        ["capacity", "editor.fields.capacity_entity", "energy", "editor.help.battery_capacity_entity", "capacity"],
        ["min_soc", "editor.fields.min_soc_entity", "soc", "editor.help.battery_min_soc_entity", "min_soc"],
        ["max_soc", "editor.fields.max_soc_entity", "soc", "editor.help.battery_max_soc_entity", "max_soc"],
      ] as const
    ).map(([key, labelKey, sensorKind, helpKey, short]) =>
      entityField(host, ["energy_nodes", "battery", "entities", key], labelKey, short, {
        includeDomains: ["sensor"],
        sensorKind,
        helpKey,
      }),
    ),
  ]);
  const grid = splitByProfile(host, [
    powerEntityField(host, "grid", "editor.fields.power_entity", "editor.help.grid_power_entity"),
    entityField(host, ["energy_nodes", "grid", "forecast", "sell_price_entity_id"], "editor.fields.sell_price_entity", "sell_price", {
      includeDomains: ["sensor"],
      helpKey: "editor.help.grid_sell_price_entity",
    }),
  ]);
  const batteryForecastPath: PathSegment[] = ["energy_nodes", "battery", "forecast"];

  return html`
    ${host._renderSectionScope(
      SECTION_SCOPE_IDS.energy_nodes.inverter,
      renderInverterSection(host, controller),
      {
        initialOpen: false,
        summary: inverterSummary(host),
        helpKey: "editor.notes.inverter",
        badge: renderIssueCountBadge(
          host,
          host.validation,
          deviceIssues(host.validation, [...INVERTER_PATH]),
        ),
      },
    )}

    ${host._renderSectionScope(
      SECTION_SCOPE_IDS.energy_nodes.house,
      html`
        ${house.open.length ? html`<div class="field-grid field-grid--two">${house.open}</div>` : nothing}
        ${renderMoreSettings(host, [house.profileRow])}
      `,
      {
        initialOpen: false,
        summary: house.profile && house.resolved.includes("power")
          ? host._t(
              house.resolved.includes("energy")
                ? "editor.summaries.power_energy_from_profile"
                : "editor.summaries.power_from_profile",
              { profile: house.profile },
            )
          : notSet(host, resolvedEntity(["energy_nodes", "house", "entities", "power"])),
        helpKey: "editor.help.house_section",
      },
    )}

    ${host._renderSectionScope(
      SECTION_SCOPE_IDS.energy_nodes.solar,
      html`
        <div class="field-grid field-grid--two">
          ${solar.open}
          ${renderOptionalNumberField(
            host,
            ["energy_nodes", "solar", "max_power"],
            "editor.fields.max_power",
            undefined,
            "editor.help.solar_max_power",
            { min: 0, suffix: "W" },
          )}
        </div>
        <div class="slim-list daily-energy-entities">
          <div class="daily-energy-label">
            ${renderLabelRow(host, "editor.fields.daily_energy_entities", "editor.help.solar_daily_energy_entity")}
          </div>
          ${renderSortableList({
            items: dailyEnergyEntityIds,
            containerClass: "slim-rows",
            renderItem: (_value, index) => renderDailyEnergyEntity(host, index),
            onMove: (oldIndex, newIndex) => host._moveListItem(DAILY_ENERGY_ENTITIES_PATH, oldIndex, newIndex),
          })}
          ${renderAddLeaf(
            host._t("editor.actions.add_daily_energy_entity"),
            controller.handleAddDailyEnergyEntity,
            "add-daily-energy-entity",
          )}
        </div>
        ${renderMoreSettings(host, [solar.profileRow])}
      `,
      {
        initialOpen: false,
        summary: joinSummary([
          notSet(host, powerSummary(host, ["energy_nodes", "solar", "max_power"])),
          countSummary(host, "editor.summaries.daily_forecasts", dailyEnergyEntityIds.length),
          host._t("editor.summaries.weather", { name: notSet(host, weather) }),
        ]),
        helpKey: "editor.notes.solar_forecast_bias_correction",
      },
    )}

    ${host._renderSectionScope(
      SECTION_SCOPE_IDS.energy_nodes.battery,
      html`
        <div class="field-grid field-grid--two">
          ${battery.open}
          ${renderOptionalNumberField(
            host,
            ["energy_nodes", "battery", "max_power"],
            "editor.fields.max_power",
            undefined,
            "editor.help.battery_max_power",
            { min: 0, suffix: "W" },
          )}
        </div>
        ${renderMoreSettings(host, [
          battery.profileRow,
          renderMoreRow(
            host,
            {
              labelKey: "editor.sections.forecast",
              summary: joinSummary([
                host._t("editor.summaries.efficiency", {
                  charge: percentSummary(host, [...batteryForecastPath, "charge_efficiency"]),
                  discharge: percentSummary(host, [...batteryForecastPath, "discharge_efficiency"]),
                }),
                `${notSet(host, powerSummary(host, [...batteryForecastPath, "max_charge_power_w"]))} / ${notSet(
                  host,
                  powerSummary(host, [...batteryForecastPath, "max_discharge_power_w"]),
                )}`,
              ]),
              row: "forecast",
            },
            html`<div class="field-grid field-grid--two">
              ${(
                [
                  ["charge_efficiency", "editor.fields.charge_efficiency", "editor.help.battery_charge_efficiency"],
                  ["discharge_efficiency", "editor.fields.discharge_efficiency", "editor.help.battery_discharge_efficiency"],
                  ["max_charge_power_w", "editor.fields.max_charge_power_w", "editor.help.battery_max_charge_power_w"],
                  ["max_discharge_power_w", "editor.fields.max_discharge_power_w", "editor.help.battery_max_discharge_power_w"],
                ] as const
              ).map(([key, labelKey, helpKey]) =>
                renderOptionalNumberField(host, [...batteryForecastPath, key], labelKey, undefined, helpKey),
              )}
            </div>`,
          ),
        ])}
      `,
      {
        initialOpen: false,
        summary: joinSummary([
          notSet(host, powerSummary(host, ["energy_nodes", "battery", "max_power"])),
          `${percentSummary(host, [...batteryForecastPath, "charge_efficiency"])} / ${percentSummary(
            host,
            [...batteryForecastPath, "discharge_efficiency"],
          )}`,
        ]),
        helpKey: "editor.notes.battery_entities",
      },
    )}

    ${host._renderSectionScope(
      SECTION_SCOPE_IDS.energy_nodes.grid,
      html`
        <div class="field-grid field-grid--two">
          ${renderOptionalNumberField(
            host,
            ["energy_nodes", "grid", "max_allowed_export_power"],
            "editor.fields.max_allowed_export_power",
            undefined,
            "editor.help.grid_max_allowed_export_power",
            { min: 0, suffix: "W" },
          )}
          ${renderOptionalNumberField(
            host,
            ["energy_nodes", "grid", "max_power"],
            "editor.fields.max_power",
            undefined,
            "editor.help.grid_max_power",
            { min: 0, suffix: "W" },
          )}
        </div>
        <div class="field-grid field-grid--two">
          ${grid.open}
          ${renderOptionalTextField(
            host,
            ["energy_nodes", "grid", "forecast", "import_price_unit"],
            "editor.fields.import_price_unit",
            "editor.helpers.import_price_unit",
            "editor.help.grid_import_price_unit",
          )}
        </div>
        ${renderImportPriceWindows(host, controller)}
        ${renderMoreSettings(host, [grid.profileRow])}
      `,
      {
        initialOpen: false,
        summary: joinSummary([
          host._t("editor.summaries.export_limit", { value: notSet(host, exportPower) }),
          countSummary(host, "editor.summaries.price_windows", importPriceWindows.length),
        ]),
        helpKey: "editor.help.grid_section",
      },
    )}
  `;
}
