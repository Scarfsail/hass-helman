import { html, nothing, type ReactiveController, type TemplateResult } from "lit";
import { mdiAlertOutline } from "@mdi/js";
import { LatestRequest } from "../../cards/shared/data/latest-request";
import { callHelman } from "../../cards/shared/data/helman-commands";
import { SECTION_SCOPE_IDS, TRAINING_JOB_ICONS } from "../config-editor-scopes";
import {
  countSummary,
  formatError,
  joinSummary,
  renderAddLeaf,
  renderHelpIcon,
  renderLabelRow,
  renderMoreRow,
  renderMoreSettings,
  renderOptionalNumberField,
  renderOptionalTextField,
  renderSelectFieldWithDefault,
  renderSimpleSection,
  renderSvgIcon,
  renderToggleRow,
  stringValue,
} from "../../cards/shared/config/form-fields";
import { configDefaultValue } from "../../cards/shared/config/config-defaults";
import { formatAge, formatSeconds } from "../../cards/shared/format";
import { entityGroupKey, type EntityFact } from "../../cards/shared/config/entity-group";
import { asJsonArray, asJsonObject } from "../../cards/shared/config/config-document";
import { renderRemoveButton } from "../../cards/shared/config/sortable-list";
import type { HouseModeDTO, HouseModesPayload } from "../../cards/helman-api";
import {
  NORMAL_HOUSE_MODE,
  VACATION_HOUSE_MODE,
  houseModeColor,
  houseModeName,
  learnedDays,
} from "../../cards/shared/house-modes";
import {
  deviceEnergyEntity,
  deviceKind,
  isSchedulable,
  iterDevices,
  ownMeter,
  slugId,
} from "../../cards/shared/config/devices";
import { vendorProvision } from "../../cards/shared/devices/hardware-profile";
import { resolvedDraft } from "../../cards/shared/config/resolved-draft";
import {
  renderDeviceEnergyValue,
  type DeviceEnergyInput,
} from "../../cards/shared/devices/device-energy";
import { trainingDepthCell } from "../../cards/shared/devices/helman-device-editor";
import {
  asTrainingStatus,
  type TrainingJobStatus,
  type TrainingStatus,
  type TrainingStatusChangedDetail,
} from "../training-status";
import {
  INSPECTOR_CARD_TAG,
  INSPECTOR_EMBED_CONFIGS,
  inspectorCardLoader,
  nodeDetailDialogLoader,
  type InspectorEmbed,
  type SolarInspectorCardElement,
} from "../solar-inspector-embed";
import { hassLocale } from "../../cards/node-detail/section-resource";
import { getSharedHelmanStore } from "../../cards/shared/data/store";
import type { TreeItem } from "../../cards/shared/data/tree-item";
import { hydrateItem } from "../../cards/shared/data/tree-item-hydrator";
import type { JsonObject, PathSegment } from "../../cards/shared/config/types";
import type { HelmanConfigEditorPanel } from "../helman-config-editor";

/**
 * How often the editor re-asks `helman/training/status` while a run is in
 * progress, so the Training tab shows it advancing.
 */
export const TRAINING_RUN_POLL_MS = 15_000;

/** A model the Data and learning tab shows. */
type TrainingJobId = keyof typeof TRAINING_JOB_ICONS;

/** One row of a training tab depth table -- see `renderTrainingDepthTable`. */
export interface TrainingDepthRow {
  /** Already localized, or (for a controllable) the reader's own name. */
  label: string;
  /** Where the entity id lives -- also the key the entity readings are read by. */
  path: PathSegment[];
  /** i18n key for what the trainer takes from this entity; the appliance table has no role column. */
  roleKey?: string;
  /** Override shared inspection severity with this consumer's own minimum. */
  requiredDays?: number;
  /**
   * True for an entity Helman publishes rather than one the config points at.
   */
  ownEntity?: boolean;
}

/** One device of the appliance-energy table -- see `renderApplianceEnergyTable`. */
export interface ApplianceEnergyDepthDevice {
  index: number;
  id: string;
  name: string;
  device: JsonObject;
  /** The device it draws from, for a meterless child; else `null`. */
  parent: JsonObject | null;
  learns: boolean;
  lookbackDays: number;
  /** Its energy entity, power sensor and activity entity. */
  entities: TrainingDepthRow[];
}

/**
 * State controller for the Training tab.
 *
 * Exposes inspection targets to the panel-level EntityInspectionController (`extraTargets`),
 * coordinates training run polling, and manages inspectors and device detail dialog state.
 */
export class TrainingTabController implements ReactiveController {
  private _status: TrainingStatus | null = null;
  get status(): TrainingStatus | null {
    return this._status;
  }
  set status(value: TrainingStatus | null) {
    if (this._status === value) return;
    this._status = value;
    this.host.requestUpdate();
  }

  public inspectorCardLoad?: () => Promise<void>;
  public inspectorRequested: Record<InspectorEmbed, boolean> = { solar: false, house: false };
  /** Which of the Diagnostics rows that embed an inspector are open. */
  public diagnosticsOpen: Record<InspectorEmbed, boolean> = { solar: false, house: false };
  public inspectorCard: Partial<Record<InspectorEmbed, SolarInspectorCardElement>> = {};

  private _inspectorCardError: string | null = null;
  get inspectorCardError(): string | null {
    return this._inspectorCardError;
  }
  set inspectorCardError(value: string | null) {
    if (this._inspectorCardError === value) return;
    this._inspectorCardError = value;
    this.host.requestUpdate();
  }

  private _deviceTreeItems: Map<string, TreeItem> | null = null;
  get deviceTreeItems(): Map<string, TreeItem> | null {
    return this._deviceTreeItems;
  }
  set deviceTreeItems(value: Map<string, TreeItem> | null) {
    if (this._deviceTreeItems === value) return;
    this._deviceTreeItems = value;
    this.host.requestUpdate();
  }

  /** What each house mode has learned and the periods, as stored; the list's names come from the draft. */
  public houseModes: HouseModesPayload | null = null;
  private readonly houseModesRequest = new LatestRequest<object>();
  /** Whether the list of house modes ends in an empty field for a new one's name. */
  public addingHouseMode = false;

  public deviceTreeRequested = false;
  public readonly deviceTreeRequest = new LatestRequest<object>();
  public deviceDetailLoad?: () => Promise<void>;

  private _deviceDetail: TreeItem | null = null;
  get deviceDetail(): TreeItem | null {
    return this._deviceDetail;
  }
  set deviceDetail(value: TreeItem | null) {
    if (this._deviceDetail === value) return;
    this._deviceDetail = value;
    this.host.requestUpdate();
  }

  public trainingRunPoll?: ReturnType<typeof setInterval>;
  public trainingStatusSequence = 0;
  public trainingStatusApplied = 0;

  constructor(public readonly host: HelmanConfigEditorPanel) {
    this.host.addController(this);
  }

  hostConnected(): void {
    this.syncTrainingRunPoll();
  }

  hostDisconnected(): void {
    if (this.trainingRunPoll) {
      clearInterval(this.trainingRunPoll);
      this.trainingRunPoll = undefined;
    }
  }

  hostUpdated(): void {
    this.syncTrainingRunPoll();
  }

  /**
   * Every target the training tab's depth tables need, for the shared poll.
   * Empty when this tab is not active.
   */
  extraTargets(): { key: string; path: PathSegment[]; always: boolean }[] {
    if (this.host.activeTab !== "data_and_learning") return [];
    const rows = [
      ...this.houseConsumptionDepthRows(),
      ...this.solarBiasDepthRows(),
      ...this.applianceEnergyDepthDevices().flatMap((device) => device.entities),
    ];
    return rows.map((row) => ({
      key: entityGroupKey(row.path),
      path: row.path,
      always: row.ownEntity === true || vendorProvision(this.host.vendors, row.path) !== null,
    }));
  }

  syncTrainingRunPoll(): void {
    const isRunning = this.host.isConnected && this.status?.isRunning === true;
    if (isRunning && !this.trainingRunPoll) {
      this.trainingRunPoll = setInterval(
        () => void this.loadTrainingStatus(),
        TRAINING_RUN_POLL_MS,
      );
    } else if (!isRunning && this.trainingRunPoll) {
      clearInterval(this.trainingRunPoll);
      this.trainingRunPoll = undefined;
    }
  }

  async loadTrainingStatus(): Promise<void> {
    if (!this.host.hass) return;
    const sequence = ++this.trainingStatusSequence;
    try {
      const status = asTrainingStatus(
        await callHelman(this.host.hass, "helman/training/status", {}),
      );
      if (sequence < this.trainingStatusApplied) return;
      this.trainingStatusApplied = sequence;
      if (status) this.status = status;
      this.syncTrainingRunPoll();
      this.host.requestUpdate();
    } catch {
      // A dropped answer keeps the last status on screen.
    }
  }

  async loadHouseModes(): Promise<void> {
    if (!this.host.hass) return;
    const token = this.houseModesRequest.begin({})!;
    try {
      const payload = await callHelman(this.host.hass, "helman/get_house_modes", {});
      if (!this.houseModesRequest.isCurrent(token)) return;
      this.houseModes = payload;
      this.host.requestUpdate();
    } catch {
      // A dropped answer keeps what was last learned on screen.
    }
  }

  startAddingHouseMode = (): void => {
    this.addingHouseMode = true;
    this.host.requestUpdate();
    void this.host.updateComplete.then(() =>
      this.host.renderRoot.querySelector<HTMLInputElement>(".new-house-mode")?.focus(),
    );
  };

  /** The field was left: a name typed in it becomes a mode, whose id then outlives every rename. */
  finishAddingHouseMode(typed: string): void {
    if (!this.addingHouseMode) return;
    this.addingHouseMode = false;
    this.host.requestUpdate();
    const name = typed.trim();
    if (!name) return;
    const modes = draftHouseModes(this.host);
    const id = slugId(name, [NORMAL_HOUSE_MODE, ...modes.map((mode) => stringValue(mode.id))], "mode");
    this.host.setValue(HOUSE_MODES_PATH, [...modes, { id, name }]);
  }

  handleTrainingStatusChanged = (
    event: CustomEvent<TrainingStatusChangedDetail>,
  ): void => {
    const { status, started } = event.detail;
    if (started) {
      if (!this.status) return;
      this.trainingStatusApplied = ++this.trainingStatusSequence;
      this.status = { ...this.status, isRunning: true };
      this.host.requestUpdate();
    } else if (status) {
      this.trainingStatusApplied = ++this.trainingStatusSequence;
      this.status = status;
      this.host.requestUpdate();
    } else {
      void this.loadTrainingStatus();
    }
  };

  handleInspectorDiagnosticsToggle(embed: InspectorEmbed, open: boolean): void {
    this.diagnosticsOpen[embed] = open;
    this.host.requestUpdate();
    if (!open) return;
    this.inspectorRequested[embed] = true;
    if (this.inspectorCardLoad) return;
    const url = this.host.panel?.config?.card_module_url;
    if (!url) {
      this.inspectorCardError = this.host._t("editor.messages.card_module_url_missing");
      return;
    }
    this.inspectorCardLoad = inspectorCardLoader(url);
    void this.inspectorCardLoad()
      .then(() => {
        this.inspectorCardError = null;
        this.host.requestUpdate();
      })
      .catch((error) => {
        this.inspectorCardError = [
          this.host._t("editor.messages.load_inspector_card_failed"),
          formatError(error, ""),
        ]
          .filter(Boolean)
          .join(" ");
      });
  }

  trainingJob(id: string): TrainingJobStatus | null {
    return this.status?.jobs.find((job) => job.id === id) ?? null;
  }

  houseConsumptionDepthRows(): TrainingDepthRow[] {
    return [
      {
        label: this.host._t("editor.training_depth.house_meter"),
        path: ["energy_nodes", "house", "forecast", "total_energy_entity_id"],
        roleKey: "editor.training_depth.role_house_meter",
      },
      ...iterDevices(this.resolvedConfig()).flatMap(({ device, parent, path }, index): TrainingDepthRow[] => {
        if (!isSchedulable(device)) return [];
        const name =
          stringValue(device.name) ||
          stringValue(device.id) ||
          `${this.host._t("editor.training_depth.controllable_fallback_name")} ${index + 1}`;
        return [
          {
            label: name,
            path: ownMeter(device)
              ? [...path, "consumption", "energy_entity_id"]
              : ["helman", "share_energy", stringValue(device.id)],
            roleKey: "editor.training_depth.role_controllable",
            ownEntity: !ownMeter(device),
          },
        ];
      }),
    ];
  }

  solarBiasDepthRows(): TrainingDepthRow[] {
    return [
      {
        label: this.host._t("editor.training_depth.bias_meter"),
        path: ["data_and_learning", "solar_bias", "total_energy_entity_id"],
        roleKey: "editor.training_depth.role_bias_meter",
      },
      {
        label: this.host._t("editor.training_depth.forecast_source"),
        path: ["energy_nodes", "solar", "forecast", "daily_energy_entity_ids", 0],
        roleKey: "editor.training_depth.role_forecast_source",
      },
      {
        label: this.host._t("editor.training_depth.forecast_recorded"),
        path: ["helman", "solar_forecast_current"],
        roleKey: "editor.training_depth.role_forecast_recorded",
        ownEntity: true,
      },
      {
        label: this.host._t("editor.training_depth.grid_power"),
        path: ["energy_nodes", "grid", "entities", "power"],
        roleKey: "editor.training_depth.role_grid_power",
      },
      {
        label: this.host._t("editor.training_depth.battery_soc"),
        path: ["energy_nodes", "battery", "entities", "capacity"],
        roleKey: "editor.training_depth.role_battery_soc",
      },
    ];
  }

  applianceEnergyDepthDevices(): ApplianceEnergyDepthDevice[] {
    const items = iterDevices(this.resolvedConfig()).map(({ device, parent, path }, index) => {
      const consumption = asJsonObject(device.consumption) ?? {};
      const controls = asJsonObject(device.controls) ?? {};
      const projection = asJsonObject(consumption.projection) ?? {};
      const kind = deviceKind(device);
      const lookback = projection.lookback_days;
      const drawsFromParent = parent !== null && !ownMeter(device);
      return {
        index,
        id: stringValue(device.id),
        name:
          stringValue(device.name) ||
          stringValue(device.id) ||
          `${this.host._t("editor.training_depth.controllable_fallback_name")} ${index + 1}`,
        path,
        parent: drawsFromParent ? parent : null,
        hasMeter: Boolean(drawsFromParent ? stringValue(device.id) : ownMeter(device)),
        meterPath: drawsFromParent
          ? ["helman", "share_energy", stringValue(device.id)]
          : [...path, "consumption", "energy_entity_id"],
        device,
        powerPath:
          !drawsFromParent && stringValue(consumption.power_entity_id)
            ? [...path, "consumption", "power_entity_id"]
            : null,
        activity:
          (kind === "ev_charger" ? ["switch", "charge", "climate"] : ["switch", "climate"]).find(
            (key) => stringValue(asJsonObject(controls[key])?.entity_id),
          ) ?? null,
        learns: isSchedulable(device) && projection.strategy === "history_average",
        lookback: typeof lookback === "number" ? lookback : 30,
      };
    });
    return items.flatMap((item): ApplianceEnergyDepthDevice[] => {
      if (!item.hasMeter || (item.parent && (!item.id || !item.activity))) return [];
      const days = item.learns ? item.lookback : 30;
      const entity = (label: string, path: PathSegment[], ownEntity = false): TrainingDepthRow => ({
        label: this.host._t(`editor.training_depth.appliance_entity_${label}`),
        path,
        requiredDays: days,
        ownEntity,
      });
      const activity = item.activity
        ? [entity(item.activity, [...item.path, "controls", item.activity, "entity_id"])]
        : [];
      return [
        {
          index: item.index,
          id: item.id,
          name: item.name,
          device: item.device,
          parent: item.parent,
          learns: item.learns,
          lookbackDays: days,
          entities: [
            entity("meter", item.meterPath, item.parent !== null),
            ...(item.powerPath ? [entity("power", item.powerPath)] : []),
            ...activity,
          ],
        },
      ];
    });
  }

  deviceEnergyEstimate(device: JsonObject, parent: JsonObject | null): DeviceEnergyInput {
    const job = this.trainingJob("appliance_energy");
    const id = stringValue(device.id);
    const recordKey = this.deviceKey(device, parent);
    const projection = asJsonObject(asJsonObject(device.consumption)?.projection);
    const hourly = projection?.hourly_energy_kwh;
    const projects = isSchedulable(device) && deviceKind(device) !== "ev_charger";
    const estimate = job?.estimates?.[id];
    const adopted = projection?.strategy === "history_average" && typeof estimate === "number";
    const stored = job?.devices?.[recordKey];
    const record = adopted ? { ...stored, on_kwh_per_hour: estimate } : stored;
    const issue = job?.issues.find(
      (candidate) => candidate.subject === id || candidate.subject === recordKey,
    );
    return {
      record,
      schedulable: projects,
      configured:
        projects && !adopted && typeof hourly === "number" && Number.isFinite(hourly)
          ? hourly
          : undefined,
      note: issue
        ? this.host._t("device_energy.failed", { reason: issue.reason })
        : stored || adopted
          ? undefined
          : this.host._t("device_energy.not_trained"),
    };
  }

  trainingDepthInspection(row: TrainingDepthRow) {
    const draft = this.host.inspections.results[entityGroupKey(row.path)]?.draft ?? null;
    const historyFact: EntityFact | undefined = draft?.facts?.find(
      (fact) => fact.id === "history",
    );
    return { draft, historyFact };
  }

  isTrainingDepthRowShort(row: TrainingDepthRow): boolean {
    const { historyFact } = this.trainingDepthInspection(row);
    const available = historyFact?.params?.["available"];
    if (row.requiredDays !== undefined) {
      return typeof available === "number" && available < row.requiredDays;
    }
    return historyFact?.severity === "warn";
  }

  resolvedConfig(): JsonObject | null {
    return resolvedDraft(this.host.config, this.host.vendors);
  }

  /** Where a device's record and tree row are keyed: its energy entity. */
  deviceKey(device: JsonObject, parent: JsonObject | null): string {
    return deviceEnergyEntity(device, parent);
  }

  savedDeviceUnchanged(device: JsonObject, parent: JsonObject | null): boolean {
    const key = this.deviceKey(device, parent);
    const id = stringValue(device.id);
    const name = stringValue(device.name);
    return iterDevices(resolvedDraft(this.host.savedConfig, this.host.vendors)).some(
      ({ device: saved, parent: savedParent }) =>
        this.deviceKey(saved, savedParent) === key &&
        stringValue(saved.id) === id &&
        stringValue(saved.name) === name,
    );
  }

  async loadDeviceTree(): Promise<void> {
    if (!this.host.hass || !this.host.localizeFunction || !this.host.panel?.config?.card_module_url) {
      this.deviceTreeRequested = false;
      return;
    }
    const request = this.deviceTreeRequest.begin({ hass: this.host.hass });
    if (request === null) return;
    try {
      const payload = await getSharedHelmanStore(this.host.hass).getDeviceTree();
      if (!this.deviceTreeRequest.isCurrent(request)) return;
      const items = new Map<string, TreeItem>();
      const walk = (item: TreeItem): void => {
        if (item.deviceKey) items.set(item.deviceKey, item);
        item.children.forEach(walk);
      };
      for (const dto of [...payload.sources, ...payload.consumers]) {
        walk(hydrateItem(dto, payload.uiConfig.history_buckets, this.host.localizeFunction));
      }
      this.deviceTreeItems = items;
      if (this.deviceDetail) {
        this.deviceDetail = items.get(this.deviceDetail.deviceKey ?? "") ?? null;
      }
    } catch (error) {
      console.error("Helman: failed to load the device tree", error);
      if (!this.deviceTreeRequest.isCurrent(request)) return;
      this.deviceTreeItems = null;
      this.deviceTreeRequested = false;
    }
  }

  async showDeviceDetail(item: TreeItem): Promise<void> {
    const url = this.host.panel?.config?.card_module_url;
    if (!url) return;
    try {
      this.deviceDetailLoad ??= nodeDetailDialogLoader(url);
      await this.deviceDetailLoad();
    } catch (error) {
      this.host.setMessage({
        kind: "error",
        text: [this.host._t("editor.messages.load_device_detail_failed"), formatError(error, "")]
          .filter(Boolean)
          .join(" "),
      });
      return;
    }
    this.deviceDetail = item;
    this.host.requestUpdate();
  }

  closeDeviceDetail(): void {
    this.deviceDetail = null;
    this.host.requestUpdate();
  }
}

export function renderTrainingBadge(
  host: HelmanConfigEditorPanel,
  controller: TrainingTabController,
): TemplateResult | typeof nothing {
  if (!controller.status?.anyFailed) return nothing;
  const failed = controller.status.jobs.filter((job) => job.health === "failed").length;
  return html`<span
    class="tab-warning-dot"
    role="img"
    aria-label=${host._t("training.badge_failed", { count: failed })}
  ></span>`;
}

export function renderInspectorCard(
  host: HelmanConfigEditorPanel,
  controller: TrainingTabController,
  embed: InspectorEmbed,
): TemplateResult | typeof nothing {
  if (!controller.inspectorRequested[embed]) return nothing;
  if (controller.inspectorCardError) {
    return html`<div class="message error">${controller.inspectorCardError}</div>`;
  }
  if (!customElements.get(INSPECTOR_CARD_TAG)) return nothing;
  let card = controller.inspectorCard[embed];
  if (!card) {
    card = document.createElement(INSPECTOR_CARD_TAG) as SolarInspectorCardElement;
    card.setConfig(INSPECTOR_EMBED_CONFIGS[embed]);
    controller.inspectorCard[embed] = card;
  }
  card.hass = host.hass;
  return html`${card}`;
}

export function renderTrainingJobStatus(
  host: HelmanConfigEditorPanel,
  controller: TrainingTabController,
  id: string,
): TemplateResult {
  return html`
    <helman-training-job-status
      data-job=${id}
      .hass=${host.hass}
      .job=${controller.trainingJob(id)}
      .running=${controller.status?.isRunning === true}
      .disabled=${host.dirty}
      @helman-training-status-changed=${controller.handleTrainingStatusChanged}
    ></helman-training-job-status>
  `;
}

/** What a model's section header shows of its last training: when the result in use was trained, and the health chip. */
function trainingJobHeader(
  host: HelmanConfigEditorPanel,
  controller: TrainingTabController,
  id: TrainingJobId,
): { summary: string; badge: TemplateResult | typeof nothing } {
  const job = controller.trainingJob(id);
  if (!job) return { summary: "", badge: nothing };
  const age = job.trainedAt ? formatAge(job.trainedAt, Date.now(), host.localizeFunction) : null;
  return {
    summary: !job.artifactInUse
      ? host._t("editor.summaries.no_result_in_use")
      : age
        ? host._t("editor.summaries.trained", { age })
        : "",
    badge: html`<helman-training-health-badge
      .hass=${host.hass}
      .job=${job}
    ></helman-training-health-badge>`,
  };
}

/** A model's folded Diagnostics row: its issues, `extra` and the depth table. */
function renderDiagnosticsRow(
  host: HelmanConfigEditorPanel,
  controller: TrainingTabController,
  id: TrainingJobId,
  options: {
    summary: string;
    depthRows: TrainingDepthRow[];
    table: TemplateResult | typeof nothing;
    extra?: TemplateResult;
    embed?: InspectorEmbed;
  },
): TemplateResult {
  const { summary, depthRows, table, extra = nothing, embed } = options;
  const job = controller.trainingJob(id);
  const needsAttention =
    (job?.issues.length ?? 0) > 0 || depthRows.some((row) => controller.isTrainingDepthRowShort(row));
  const attentionLabel = host._t("editor.training_depth.attention");
  return renderMoreRow(
    host,
    {
      labelKey: "editor.sections.diagnostics",
      summary,
      row: "diagnostics",
      badge: needsAttention
        ? html`<span
            class="training-attention"
            role="img"
            title=${attentionLabel}
            aria-label=${attentionLabel}
          >${renderSvgIcon(mdiAlertOutline, "training-attention-icon")}</span>`
        : nothing,
      ...(embed
        ? {
            open: controller.diagnosticsOpen[embed],
            onToggle: (open: boolean) => controller.handleInspectorDiagnosticsToggle(embed, open),
          }
        : {}),
    },
    html`
      <helman-training-issues .hass=${host.hass} .job=${job}></helman-training-issues>
      ${extra}
      ${table}
    `,
  );
}

/** How many entities the house model reads, and how deep the shallowest one's history goes. */
function houseDiagnosticsSummary(
  host: HelmanConfigEditorPanel,
  controller: TrainingTabController,
  rows: TrainingDepthRow[],
): string {
  const shallowest = (param: string): number | null => {
    const depths = rows
      .map((row) => controller.trainingDepthInspection(row).historyFact?.params?.[param])
      .filter((depth): depth is number => typeof depth === "number");
    return depths.length ? Math.min(...depths) : null;
  };
  const detailed = shallowest("raw_states");
  const statistics = shallowest("statistics");
  return joinSummary([
    countSummary(host, "editor.summaries.entities", rows.length),
    detailed === null ? "" : host._t("editor.summaries.days_detailed", { days: detailed }),
    statistics === null ? "" : host._t("editor.summaries.days_statistics", { days: statistics }),
  ]);
}

function solarDiagnosticsSummary(host: HelmanConfigEditorPanel, controller: TrainingTabController): string {
  const details = controller.trainingJob("solar_bias")?.details;
  if (!details) return "";
  return joinSummary([
    host._t("editor.summaries.days_used", { used: details.usableDays, required: details.minHistoryDays }),
    countSummary(host, "editor.summaries.omitted_slots", details.omittedSlotCount),
  ]);
}

function showMoreInfo(host: HelmanConfigEditorPanel, entityId: string): void {
  host.dispatchEvent(
    new CustomEvent("hass-more-info", {
      detail: { entityId },
      bubbles: true,
      composed: true,
    }),
  );
}

function moreInfoLabel(host: HelmanConfigEditorPanel, entityId: string): string {
  const template = host._t("editor.entity_group.more_info_aria");
  return template.includes("{entity}")
    ? host._t("editor.entity_group.more_info_aria", { entity: entityId })
    : `${template} ${entityId}`;
}

export function renderTrainingDepthEntity(
  host: HelmanConfigEditorPanel,
  controller: TrainingTabController,
  row: TrainingDepthRow,
  heading: TemplateResult | typeof nothing,
): TemplateResult {
  const entityId =
    stringValue(host._getValue(row.path)) ||
    stringValue(controller.trainingDepthInspection(row).draft?.entityId);
  return entityId
    ? html`<button
        type="button"
        class="training-depth-entity-button"
        aria-label=${moreInfoLabel(host, entityId)}
        title=${entityId}
        @click=${() => showMoreInfo(host, entityId)}
      >
        ${heading}
        <div class="training-depth-entity-id">${entityId}</div>
      </button>`
    : html`${heading}
        <div class="training-depth-entity-id training-depth-unset">
          ${host._t("editor.training_depth.no_entity")}
        </div>`;
}

export function renderTrainingDepthRow(
  host: HelmanConfigEditorPanel,
  controller: TrainingTabController,
  row: TrainingDepthRow,
): TemplateResult {
  const { historyFact } = controller.trainingDepthInspection(row);
  const rawStates = historyFact?.params?.["raw_states"];
  const statistics = historyFact?.params?.["statistics"];
  return html`
    <tr class=${controller.isTrainingDepthRowShort(row) ? "training-depth-warn" : ""}>
      <td>
        ${renderTrainingDepthEntity(
          host,
          controller,
          row,
          html`<div class="training-depth-label">${row.label}</div>`,
        )}
      </td>
      <td class="training-depth-role">${row.roleKey ? host._t(row.roleKey) : nothing}</td>
      <td class="training-depth-number">${trainingDepthCell(rawStates)}</td>
      <td class="training-depth-number">${trainingDepthCell(statistics)}</td>
    </tr>
  `;
}

export function renderTrainingDepthTable(
  host: HelmanConfigEditorPanel,
  controller: TrainingTabController,
  rows: TrainingDepthRow[],
): TemplateResult | typeof nothing {
  if (rows.length === 0) return nothing;
  return html`
    <div class="training-depth-table-wrap">
      <table class="training-depth-table">
        <thead>
          <tr>
            <th>${host._t("editor.training_depth.column_entity")}</th>
            <th>${host._t("editor.training_depth.column_role")}</th>
            <th class="training-depth-number">
              ${host._t("editor.training_depth.column_raw_states")}
            </th>
            <th class="training-depth-number">
              ${host._t("editor.training_depth.column_statistics")}
            </th>
          </tr>
        </thead>
        <tbody>
          ${rows.map((row) => renderTrainingDepthRow(host, controller, row))}
        </tbody>
      </table>
    </div>
  `;
}

function trainingDepthDays(host: HelmanConfigEditorPanel, value: unknown): string {
  return typeof value === "number" && Number.isFinite(value)
    ? host._t("editor.training_depth.days", { days: value })
    : "—";
}

export function renderApplianceEnergyRow(
  host: HelmanConfigEditorPanel,
  controller: TrainingTabController,
  device: ApplianceEnergyDepthDevice,
): TemplateResult {
  const depths = device.entities.map(
    (row) => controller.trainingDepthInspection(row).historyFact?.params?.["available"],
  );
  const known = depths.every((depth) => typeof depth === "number");
  const short = device.entities.some((row) => controller.isTrainingDepthRowShort(row));
  const label = html`<div class="training-depth-label">${device.name}</div>`;
  const item = controller.savedDeviceUnchanged(device.device, device.parent)
    ? controller.deviceTreeItems?.get(controller.deviceKey(device.device, device.parent))
    : undefined;
  return html`
    <tr class=${short ? "training-depth-warn" : ""}>
      <td>
        ${item
          ? html`<button
              type="button"
              class="training-depth-entity-button"
              aria-label=${host._t("editor.training_depth.device_detail_aria", {
                device: device.name,
              })}
              @click=${() => void controller.showDeviceDetail(item)}
            >
              ${label}
            </button>`
          : label}
        ${device.entities.map((row) => renderTrainingDepthEntity(host, controller, row, nothing))}
      </td>
      <td class="training-depth-role">
        ${renderDeviceEnergyValue(
          (key) => host._t(`device_energy.${key}`),
          controller.deviceEnergyEstimate(device.device, device.parent),
        )}
      </td>
      <td class="training-depth-number">
        ${host._t("editor.training_depth.days", { days: device.lookbackDays })}
      </td>
      <td class="training-depth-number">
        <div>${known ? trainingDepthDays(host, Math.min(...(depths as number[]))) : "—"}</div>
        ${device.entities.map(
          (row, index) => html`<div class="training-depth-entity-id">
            ${row.label} ${trainingDepthDays(host, depths[index])}
          </div>`,
        )}
      </td>
    </tr>
  `;
}

export function renderApplianceEnergyTable(
  host: HelmanConfigEditorPanel,
  controller: TrainingTabController,
  devices: ApplianceEnergyDepthDevice[],
): TemplateResult | typeof nothing {
  if (devices.length === 0) return nothing;
  if (!controller.deviceTreeRequested) {
    controller.deviceTreeRequested = true;
    void controller.loadDeviceTree();
  }
  return html`
    <div class="training-depth-table-wrap">
      <table class="training-depth-table">
        <thead>
          <tr>
            <th>${host._t("editor.training_depth.column_device")}</th>
            <th>${host._t("device_energy.label")}</th>
            <th class="training-depth-number">
              ${host._t("editor.training_depth.column_lookback")}
            </th>
            <th class="training-depth-number">
              ${host._t("editor.training_depth.column_history_depth")}
            </th>
          </tr>
        </thead>
        <tbody>
          ${devices.map((device) => renderApplianceEnergyRow(host, controller, device))}
        </tbody>
      </table>
    </div>
    <p class="inline-note">${host._t("editor.training_depth.appliance_table_note")}</p>
  `;
}

export function renderDeviceDetailDialog(
  host: HelmanConfigEditorPanel,
  controller: TrainingTabController,
): TemplateResult | typeof nothing {
  if (!controller.deviceDetail) return nothing;
  return html`
    <node-detail-dialog
      .hass=${host.hass}
      .localize=${host.localizeFunction}
      .open=${true}
      .params=${{ nodeType: "device", item: controller.deviceDetail }}
      @closed=${() => {
        controller.closeDeviceDetail();
      }}
    ></node-detail-dialog>
  `;
}

const HOUSE_CONSUMPTION_PATH: PathSegment[] = ["data_and_learning", "house_consumption"];
const HOUSE_MODES_PATH: PathSegment[] = [...HOUSE_CONSUMPTION_PATH, "modes"];
const SOLAR_BIAS_PATH: PathSegment[] = ["data_and_learning", "solar_bias"];
const RECENT_POWER_HISTORY_PATH: PathSegment[] = ["data_and_learning", "recent_power_history"];

const AGGREGATION_METHODS = ["ratio_of_sums", "trimmed_mean"] as const;

function aggregationLabel(host: HelmanConfigEditorPanel, method: string): string {
  return host._t(`editor.fields.bias_correction_aggregation_method_${method}`);
}

/** The aggregation in force: the backend reads an unknown method as its default, as the select shows it. */
function shownAggregation(host: HelmanConfigEditorPanel): string {
  const path = [...SOLAR_BIAS_PATH, "aggregation_method"];
  const stored = stringValue(host.getValue(path));
  return AGGREGATION_METHODS.some((method) => method === stored)
    ? stored
    : String(configDefaultValue(host.configDefaults, path) ?? AGGREGATION_METHODS[0]);
}

/** What a field is worth now: its draft value, else the backend's default. */
function effectiveValue(host: HelmanConfigEditorPanel, path: PathSegment[]): unknown {
  return host.getValue(path) ?? configDefaultValue(host.configDefaults, path);
}

/** Two settings as a range, "14–56". */
function rangeSummary(host: HelmanConfigEditorPanel, from: PathSegment[], to: PathSegment[]): string {
  return `${effectiveValue(host, from) ?? "?"}–${effectiveValue(host, to) ?? "?"}`;
}

function onOff(host: HelmanConfigEditorPanel, on: boolean): string {
  return host._t(on ? "editor.summaries.on" : "editor.summaries.off");
}

export function renderTrainingTab(
  host: HelmanConfigEditorPanel,
  controller: TrainingTabController,
): TemplateResult {
  return html`
    ${renderTrainingScheduleSection(host, controller)}
    ${renderHouseConsumptionSection(host, controller)}
    ${renderSolarBiasSection(host, controller)}
    ${renderDeviceEnergySection(host, controller)}
    ${renderRecentPowerHistorySection(host)}
  `;
}

function renderTrainingScheduleSection(
  host: HelmanConfigEditorPanel,
  controller: TrainingTabController,
): TemplateResult {
  const timePath: PathSegment[] = ["data_and_learning", "training_time"];
  const time = stringValue(effectiveValue(host, timePath));
  return host._renderSectionScope(
    SECTION_SCOPE_IDS.data_and_learning.training_settings,
    html`
      <div class="field-grid field-grid--two">
        ${renderOptionalTextField(
          host,
          timePath,
          "editor.fields.training_time",
          "editor.helpers.training_time",
          "editor.help.training_time",
        )}
      </div>
    `,
    {
      initialOpen: false,
      summary: time ? host._t("editor.summaries.daily_at", { time }) : "",
      helpKey: "editor.notes.training_settings_what",
      before: html`<helman-training-status
        .hass=${host.hass}
        .status=${controller.status}
        .disabled=${host.dirty}
        @helman-training-status-changed=${controller.handleTrainingStatusChanged}
      ></helman-training-status>`,
    },
  );
}

/** The house modes besides Normal as the draft has them: Vacation alone while the list was never edited. */
function draftHouseModes(host: HelmanConfigEditorPanel): JsonObject[] {
  const stored = asJsonArray(host.getValue(HOUSE_MODES_PATH));
  return stored
    ? stored.map((mode) => asJsonObject(mode) ?? {})
    : [{ id: VACATION_HOUSE_MODE, name: host._t(`house_mode.names.${VACATION_HOUSE_MODE}`) }];
}

/** What a mode has learned; blank until it is read. */
function learnedSummary(host: HelmanConfigEditorPanel, controller: TrainingTabController, id: string): string {
  const payload = controller.houseModes;
  if (!payload) return "";
  const mode: HouseModeDTO | undefined = payload.modes.find((candidate) => candidate.id === id);
  const days = learnedDays(mode?.learnedHours ?? 0, hassLocale(host.hass!));
  if (id === NORMAL_HOUSE_MODE) {
    return joinSummary([
      host._t("editor.house_modes.built_in"),
      mode?.learnedHours == null ? "" : host._t("editor.house_modes.learned", { days }),
    ]);
  }
  if (!mode?.inUse) return host._t("editor.house_modes.uses_normal");
  const now = Date.now();
  const past = payload.periods.filter((period) => period.mode === id && Date.parse(period.start) < now);
  return joinSummary([
    host._t("editor.house_modes.learned", { days }),
    countSummary(host, "editor.house_modes.periods", past.length),
  ]);
}

/**
 * The list of house modes. Any edit writes the whole list out, Vacation with
 * its translated name included, and an empty one as `[]`: an absent list
 * means Vacation alone.
 */
function renderHouseModes(host: HelmanConfigEditorPanel, controller: TrainingTabController): TemplateResult {
  const modes = draftHouseModes(host);
  const ids = modes.map((mode) => ({ id: stringValue(mode.id) }));
  const nameLabel = host._t("editor.house_modes.name");
  const row = (id: string, name: TemplateResult, actions: TemplateResult | typeof nothing) => html`
    <div class="slim-row house-mode-row" data-house-mode=${id}>
      <span class="house-mode-swatch" style="background: ${houseModeColor(ids, id)}"></span>
      ${name}
      <span class="house-mode-learned">${learnedSummary(host, controller, id)}</span>
      <div class="list-actions">${actions}</div>
    </div>
  `;
  const normal = houseModeName([{ id: NORMAL_HOUSE_MODE, name: null, learnedHours: null, inUse: true }], NORMAL_HOUSE_MODE, host.localizeFunction);
  return html`
    <div class="field slim-list">
      ${renderLabelRow(host, "editor.house_modes.title", "editor.house_modes.help")}
      <div class="house-modes">
        ${row(NORMAL_HOUSE_MODE, html`<span class="house-mode-name">${normal}</span>`, nothing)}
        ${modes.map((mode, index) => {
          const id = ids[index].id;
          const used = controller.houseModes?.periods.some((period) => period.mode === id) ?? false;
          return row(
            id,
            html`<input
              class="house-mode-name"
              aria-label=${nameLabel}
              .value=${stringValue(mode.name)}
              @change=${(event: Event) => {
                const name = (event.currentTarget as HTMLInputElement).value.trim();
                host.setValue(HOUSE_MODES_PATH, modes.map((other, at) => (at === index ? { ...other, name } : other)));
              }}
            />`,
            renderRemoveButton(host, {
              className: "remove-house-mode",
              disabled: used,
              disabledReason: host._t("editor.house_modes.remove_used"),
              onRemove: () => host.setValue(HOUSE_MODES_PATH, modes.filter((_, at) => at !== index)),
            }),
          );
        })}
        <div class="house-mode-row">
          ${controller.addingHouseMode
            ? html`<input
                class="house-mode-name new-house-mode"
                aria-label=${nameLabel}
                placeholder=${nameLabel}
                @change=${(event: Event) => controller.finishAddingHouseMode((event.currentTarget as HTMLInputElement).value)}
                @blur=${() => controller.finishAddingHouseMode("")}
              />`
            : renderAddLeaf(host._t("editor.house_modes.add"), controller.startAddingHouseMode, "add-house-mode")}
        </div>
      </div>
    </div>
  `;
}

function renderHouseConsumptionSection(
  host: HelmanConfigEditorPanel,
  controller: TrainingTabController,
): TemplateResult {
  const depthRows = controller.houseConsumptionDepthRows();
  const trainingWindow = renderMoreRow(
    host,
    {
      labelKey: "editor.more_settings.training_window",
      summary: host._t("editor.summaries.days", {
        days: rangeSummary(
          host,
          [...HOUSE_CONSUMPTION_PATH, "min_history_days"],
          [...HOUSE_CONSUMPTION_PATH, "training_window_days"],
        ),
      }),
      row: "training_window",
    },
    html`<div class="field-grid field-grid--two">
      ${(["min_history_days", "training_window_days"] as const).map((key) =>
        renderOptionalNumberField(
          host,
          [...HOUSE_CONSUMPTION_PATH, key],
          `editor.fields.house_consumption_${key}`,
          `editor.helpers.house_consumption_${key}`,
          `editor.help.house_consumption_${key}`,
        ),
      )}
    </div>`,
  );
  return host._renderSectionScope(
    SECTION_SCOPE_IDS.data_and_learning.house_consumption,
    html`
      ${renderHouseModes(host, controller)}
      ${renderMoreSettings(host, [trainingWindow])}
    `,
    {
      initialOpen: false,
      ...trainingJobHeader(host, controller, "house_consumption"),
      helpKey: ["editor.notes.training_house_consumption_what", "editor.notes.training_house_consumption"],
      before: renderTrainingJobStatus(host, controller, "house_consumption"),
      after: renderDiagnosticsRow(host, controller, "house_consumption", {
        summary: houseDiagnosticsSummary(host, controller, depthRows),
        depthRows,
        table: renderTrainingDepthTable(host, controller, depthRows),
        extra: html`${renderInspectorCard(host, controller, "house")}`,
        embed: "house",
      }),
    },
  );
}

/** One of the solar correction's switches, standing on the backend's default while unset. */
function renderSolarBiasSwitch(host: HelmanConfigEditorPanel, keys: string[], name: string): TemplateResult {
  const path: PathSegment[] = [...SOLAR_BIAS_PATH, ...keys];
  return renderToggleRow(host, `editor.fields.${name}`, {
    checked: effectiveValue(host, path) === true,
    onChange: (checked) => host.setValue(path, checked),
    helpKey: `editor.help.${name}`,
  });
}

/** The solar correction's folded settings, each row saying what it is set to. */
function solarBiasRows(host: HelmanConfigEditorPanel): (TemplateResult | typeof nothing)[] {
  const effective = (...keys: string[]): unknown => effectiveValue(host, [...SOLAR_BIAS_PATH, ...keys]);
  const numberField = (
    keys: string[],
    name: string,
    options: Parameters<typeof renderOptionalNumberField>[5] = {},
  ): TemplateResult =>
    renderOptionalNumberField(
      host,
      [...SOLAR_BIAS_PATH, ...keys],
      `editor.fields.${name}`,
      `editor.helpers.${name}`,
      `editor.help.${name}`,
      options,
    );
  // A group's fields are named after it: `bias_correction_<group>_<key>`.
  const groupFields = (
    group: string,
    fields: readonly [key: string, options?: Parameters<typeof renderOptionalNumberField>[5]][],
  ): TemplateResult[] =>
    fields.map(([key, options]) => numberField([group, key], `bias_correction_${group}_${key}`, options));
  const groupSwitch = (group: string): TemplateResult =>
    renderSolarBiasSwitch(host, [group, "enabled"], `bias_correction_${group}_enabled`);
  const range = (group: string[], from: string, to: string): string =>
    rangeSummary(host, [...SOLAR_BIAS_PATH, ...group, from], [...SOLAR_BIAS_PATH, ...group, to]);

  const liveOn = effective("live_day_ratio", "enabled") === true;
  // Curtailment needs its SoC threshold; a glitch cap is its own field, where 0 is off, or else
  // comes from the solar maximum power, as stored -- the served power default does not switch it on.
  const glitchCap =
    effective("slot_invalidation", "data_glitch_max_slot_wh") ??
    host.getValue(["energy_nodes", "solar", "max_power"]);
  const invalidationOn =
    effective("slot_invalidation", "max_battery_soc_percent") != null ||
    Number(effective("slot_invalidation", "data_glitch_min_neighbour_forecast_wh")) > 0 ||
    Number(glitchCap ?? 0) > 0;

  return [
    renderMoreRow(
      host,
      {
        labelKey: "editor.more_settings.training_window",
        summary: joinSummary([
          host._t("editor.summaries.days", { days: range([], "min_history_days", "max_training_window_days") }),
          host._t("editor.summaries.per_slot", { count: String(effective("min_valid_slot_days") ?? "?") }),
        ]),
        row: "training_window",
      },
      html`<div class="field-grid field-grid--two">
        ${numberField(["min_history_days"], "solar_bias_min_history_days")}
        ${numberField(["max_training_window_days"], "solar_bias_max_training_window_days")}
        ${numberField(["min_valid_slot_days"], "solar_bias_min_valid_slot_days", {
          extraKey: "editor.notes.training_solar_bias_min_valid_slot_days",
        })}
      </div>`,
    ),
    renderMoreRow(
      host,
      {
        labelKey: "editor.more_settings.clamp_and_aggregation",
        summary: joinSummary([
          range([], "clamp_min", "clamp_max"),
          aggregationLabel(host, shownAggregation(host)).toLocaleLowerCase(),
          countSummary(host, "editor.summaries.slots", Number(effective("max_interpolated_consecutive_slots") ?? 0)),
        ]),
        row: "clamp_and_aggregation",
      },
      html`<div class="field-grid field-grid--two">
        ${(["clamp_min", "clamp_max"] as const).map((key) =>
          renderOptionalNumberField(
            host,
            [...SOLAR_BIAS_PATH, key],
            `editor.fields.bias_correction_${key}`,
            undefined,
            `editor.help.bias_correction_${key}`,
          ),
        )}
        ${renderSelectFieldWithDefault(
          host,
          [...SOLAR_BIAS_PATH, "aggregation_method"],
          "editor.fields.bias_correction_aggregation_method",
          AGGREGATION_METHODS.map((value) => ({ value, label: aggregationLabel(host, value) })),
          shownAggregation(host),
          "editor.help.bias_correction_aggregation_method",
        )}
        ${numberField(
          ["max_interpolated_consecutive_slots"],
          "bias_correction_max_interpolated_consecutive_slots",
        )}
      </div>`,
    ),
    renderMoreRow(
      host,
      {
        labelKey: "editor.sections.bias_correction_live_day_ratio",
        summary: liveOn
          ? joinSummary([
              onOff(host, true),
              host._t("editor.summaries.full_trust", {
                share: String(effective("live_day_ratio", "full_confidence_share") ?? "?"),
              }),
              range(["live_day_ratio"], "min_ratio", "max_ratio"),
            ])
          : onOff(host, false),
        row: "live_day_ratio",
        helpKey: "editor.notes.training_solar_bias_live_day_ratio",
      },
      html`${groupSwitch("live_day_ratio")}
      <div class="field-grid field-grid--two">
        ${groupFields("live_day_ratio", [
          ["full_confidence_share", { min: 0.05, max: 1 }],
          ["min_ratio", { min: 0.05, max: 1 }],
          ["max_ratio", { min: 1, max: 5 }],
        ])}
      </div>`,
    ),
    host._getValue(["energy_nodes", "solar", "forecast", "weather_entity_id"])
      ? renderMoreRow(
          host,
          {
            labelKey: "editor.sections.bias_correction_snow_cover",
            summary: onOff(host, effective("snow_cover", "enabled") === true),
            row: "snow_cover",
            helpKey: "editor.notes.training_solar_bias_snow_cover",
          },
          html`${groupSwitch("snow_cover")}
          <div class="field-grid field-grid--two">
            ${groupFields("snow_cover", [
              ["snow_temperature_c", { min: -10, max: 5, suffix: "°C" }],
              ["full_cover_snowfall_mm", { min: 0.1, max: 50, suffix: "mm" }],
              ["melt_per_degree_hour", { min: 0, max: 1 }],
              ["clearing_per_sun_hour", { min: 0, max: 5 }],
            ])}
          </div>`,
        )
      : nothing,
    renderMoreRow(
      host,
      {
        labelKey: "editor.sections.bias_correction_slot_invalidation",
        summary: onOff(host, invalidationOn),
        row: "slot_invalidation",
        helpKey: "editor.notes.training_solar_bias_slot_invalidation",
      },
      html`<div class="field-grid field-grid--two">
        ${groupFields("slot_invalidation", [
          ["max_battery_soc_percent", { min: 0, max: 100, suffix: "%" }],
          ["curtailment_max_export_w", { min: 0, suffix: "W" }],
          ["curtailment_max_actual_forecast_ratio", { min: 0, max: 1 }],
          ["data_glitch_max_slot_wh", { min: 0, suffix: "Wh" }],
          ["data_glitch_min_neighbour_forecast_wh", { min: 0, suffix: "Wh" }],
          ["data_glitch_backfill_max_minutes", { min: 0, suffix: "min" }],
        ])}
      </div>`,
    ),
  ];
}

function renderSolarBiasSection(
  host: HelmanConfigEditorPanel,
  controller: TrainingTabController,
): TemplateResult {
  const depthRows = controller.solarBiasDepthRows();
  return host._renderSectionScope(
    SECTION_SCOPE_IDS.data_and_learning.solar_bias,
    html`
      ${renderSolarBiasSwitch(host, ["enabled"], "bias_correction_enabled")}
      ${host._renderEntityGroup(
        [...SOLAR_BIAS_PATH, "total_energy_entity_id"],
        "editor.fields.bias_correction_total_energy_entity",
        {
          includeDomains: ["sensor"],
          sensorKind: "energy",
          helpKey: "editor.help.bias_correction_total_energy_entity",
        },
      )}
      ${renderMoreSettings(host, solarBiasRows(host))}
    `,
    {
      initialOpen: false,
      ...trainingJobHeader(host, controller, "solar_bias"),
      helpKey: ["editor.notes.training_solar_bias_what", "editor.notes.training_solar_bias"],
      before: renderTrainingJobStatus(host, controller, "solar_bias"),
      after: renderDiagnosticsRow(host, controller, "solar_bias", {
        summary: solarDiagnosticsSummary(host, controller),
        depthRows,
        table: renderTrainingDepthTable(host, controller, depthRows),
        extra: html`
          <helman-solar-bias-diagnostics
            .hass=${host.hass}
            .job=${controller.trainingJob("solar_bias")}
          ></helman-solar-bias-diagnostics>
          ${renderInspectorCard(host, controller, "solar")}
        `,
        embed: "solar",
      }),
    },
  );
}

/** Device energy: status and diagnostics only -- its settings are on each device. */
function renderDeviceEnergySection(
  host: HelmanConfigEditorPanel,
  controller: TrainingTabController,
): TemplateResult {
  const devices = controller.applianceEnergyDepthDevices();
  const depthRows = devices.flatMap((device) => device.entities);
  const hasIssues = (controller.trainingJob("appliance_energy")?.issues.length ?? 0) > 0;
  const labelKey = "editor.sections.appliance_energy";
  return renderSimpleSection(
    host._t(labelKey),
    html`
      ${renderTrainingJobStatus(host, controller, "appliance_energy")}
      ${renderMoreSettings(host, [
        devices.length || hasIssues
          ? renderDiagnosticsRow(host, controller, "appliance_energy", {
              summary: countSummary(host, "editor.summaries.devices", devices.length),
              depthRows,
              table: renderApplianceEnergyTable(host, controller, devices),
            })
          : nothing,
      ])}
    `,
    {
      open: false,
      icon: TRAINING_JOB_ICONS.appliance_energy,
      help: renderHelpIcon(host, labelKey, "editor.notes.training_appliance_energy"),
      ...trainingJobHeader(host, controller, "appliance_energy"),
    },
  );
}

/**
 * The live power sampling settings. The summary says how often it samples and
 * how much history that keeps, and nothing while either draft value is not a
 * positive integer.
 */
function renderRecentPowerHistorySection(host: HelmanConfigEditorPanel): TemplateResult {
  const interval = effectiveValue(host, [...RECENT_POWER_HISTORY_PATH, "sampling_interval_seconds"]);
  const samples = effectiveValue(host, [...RECENT_POWER_HISTORY_PATH, "samples"]);
  const valid = (value: unknown): value is number =>
    typeof value === "number" && Number.isInteger(value) && value > 0;
  return host._renderSectionScope(
    SECTION_SCOPE_IDS.data_and_learning.recent_power_history,
    html`
      <div class="field-grid field-grid--two">
        ${renderOptionalNumberField(
          host,
          [...RECENT_POWER_HISTORY_PATH, "sampling_interval_seconds"],
          "editor.fields.recent_power_history_sampling_interval_seconds",
          "editor.helpers.recent_power_history_sampling_interval_seconds",
          "editor.help.recent_power_history_sampling_interval_seconds",
          { min: 1, suffix: "s" },
        )}
        ${renderOptionalNumberField(
          host,
          [...RECENT_POWER_HISTORY_PATH, "samples"],
          "editor.fields.recent_power_history_samples",
          "editor.helpers.recent_power_history_samples",
          "editor.help.recent_power_history_samples",
          { min: 1 },
        )}
      </div>
    `,
    {
      initialOpen: false,
      summary:
        valid(interval) && valid(samples)
          ? host._t("editor.summaries.recent_power_history", {
              interval,
              duration: formatSeconds(interval * samples, host.hass?.language),
            })
          : "",
      helpKey: "editor.notes.recent_power_history",
    },
  );
}
