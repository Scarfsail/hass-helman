import {
  mdiChartTimelineVariant,
  mdiFilterRemoveOutline,
  mdiSineWave,
  mdiSnowflake,
  mdiStethoscope,
  mdiWeatherPartlyCloudy,
} from "@mdi/js";
import {
  createDocumentScopeAdapter,
  createPathScopeAdapter,
  createProjectionScopeAdapter,
  type ScopeProjectionMember,
  type ScopeYamlAdapter,
} from "./config-scope-adapters";
import type { JsonArray, JsonObject } from "../cards/shared/config/types";

export type EditorMode = "visual" | "yaml";
export type TabId =
  | "energy_nodes"
  | "data_and_learning"
  | "automation"
  | "devices";

export type ScopeId =
  | "document"
  | "tab:energy_nodes"
  | "tab:data_and_learning"
  | "tab:automation"
  | "tab:devices"
  | "section:energy_nodes.inverter"
  | "section:energy_nodes.house"
  | "section:energy_nodes.house.forecast"
  | "section:energy_nodes.solar"
  | "section:energy_nodes.solar.forecast"
  | "section:energy_nodes.battery"
  | "section:energy_nodes.battery.forecast"
  | "section:energy_nodes.grid"
  | "section:energy_nodes.grid.forecast"
  | "section:data_and_learning.training_settings"
  | "section:data_and_learning.house_consumption"
  | "section:data_and_learning.solar_bias"
  | "section:data_and_learning.solar_bias.live_day_ratio"
  | "section:data_and_learning.solar_bias.snow_cover"
  | "section:data_and_learning.solar_bias.slot_invalidation"
  | "section:data_and_learning.recent_power_history"
  | "section:automation.settings"
  | "section:automation.appliance_optimizer_pipeline"
  | "section:automation.system_optimizer_pipeline"
  | "section:devices.settings"
  | "section:devices.groupings"
  | "section:devices.consumers";

export interface EditorScope {
  id: ScopeId;
  kind: "document" | "tab" | "section";
  parentId?: ScopeId;
  tabId?: TabId;
  labelKey: string;
  adapter: ScopeYamlAdapter;
}

// MDI icon paths for tabs and sections
const CONFIGURATION_ICON = "M12,15.5A3.5,3.5 0 0,1 8.5,12A3.5,3.5 0 0,1 12,8.5A3.5,3.5 0 0,1 15.5,12A3.5,3.5 0 0,1 12,15.5M19.43,12.97C19.47,12.65 19.5,12.33 19.5,12C19.5,11.67 19.47,11.34 19.43,11L21.54,9.37C21.73,9.22 21.78,8.95 21.66,8.73L19.66,5.27C19.54,5.05 19.27,4.96 19.05,5.05L16.56,6.05C16.04,5.66 15.5,5.32 14.87,5.07L14.5,2.42C14.46,2.18 14.25,2 14,2H10C9.75,2 9.54,2.18 9.5,2.42L9.13,5.07C8.5,5.32 7.96,5.66 7.44,6.05L4.95,5.05C4.73,4.96 4.46,5.05 4.34,5.27L2.34,8.73C2.21,8.95 2.27,9.22 2.46,9.37L4.57,11C4.53,11.34 4.5,11.67 4.5,12C4.5,12.33 4.53,12.65 4.57,12.97L2.46,14.63C2.27,14.78 2.21,15.05 2.34,15.27L4.34,18.73C4.46,18.95 4.73,19.03 4.95,18.95L7.44,17.95C7.96,18.34 8.5,18.68 9.13,18.93L9.5,21.58C9.54,21.82 9.75,22 10,22H14C14.25,22 14.46,21.82 14.5,21.58L14.87,18.93C15.5,18.68 16.04,18.34 16.56,17.95L19.05,18.95C19.27,19.03 19.54,18.95 19.66,18.73L21.66,15.27C21.78,15.05 21.73,14.78 21.54,14.63L19.43,12.97Z";

/** The Diagnostics panels, which are plain panels rather than scopes. */
export const DIAGNOSTICS_ICON = mdiStethoscope;

/** The Data and learning tab's job panels; their Configuration scopes carry the cog. */
export const TRAINING_JOB_ICONS: Record<"solar_bias" | "house_consumption" | "appliance_energy", string> = {
  solar_bias: "M12,2A10,10 0 0,0 2,12A10,10 0 0,0 12,22A10,10 0 0,0 22,12A10,10 0 0,0 12,2M10,16.5H14V18H10V16.5M10,11H14V15H10V11M12,5.5A1.5,1.5 0 0,1 13.5,7A1.5,1.5 0 0,1 12,8.5A1.5,1.5 0 0,1 10.5,7A1.5,1.5 0 0,1 12,5.5Z",
  house_consumption: "M10,20V14H14V20H19V12H22L12,3L2,12H5V20H10Z",
  appliance_energy: "M5,3H19A2,2 0 0,1 21,5V19A2,2 0 0,1 19,21H5A2,2 0 0,1 3,19V5A2,2 0 0,1 5,3M7,7V9H17V7H7M7,11V13H12V11H7Z",
};

export const TAB_ICONS: Record<TabId, string> = {
  energy_nodes: "M7,2V13H10V22L17,11H13L17,2H7Z",
  data_and_learning: "M12,3L1,9L12,15L21,10.09V17H23V9M5,13.18V17.18L12,21L19,17.18V13.18L12,17L5,13.18Z",
  automation: "M4,7H13V9H4V7M4,11H13V13H4V11M4,15H10V17H4V15M14.94,13.5L17,17.07L19.06,13.5L17,9.93L14.94,13.5M17,7C17.34,7 17.67,7.04 18,7.09L18.41,5.11H15.59L16,7.09C16.33,7.04 16.66,7 17,7M10.25,8.66L11.92,9.65C12.28,9.13 12.72,8.69 13.24,8.33L12.25,6.66L10.25,8.66M13.24,18.67C12.72,18.31 12.28,17.87 11.92,17.35L10.25,18.34L12.25,20.34L13.24,18.67M17,20C16.66,20 16.33,19.96 16,19.91L15.59,21.89H18.41L18,19.91C17.67,19.96 17.34,20 17,20M20.76,18.67L21.75,20.34L23.75,18.34L22.08,17.35C21.72,17.87 21.28,18.31 20.76,18.67M20.76,8.33C21.28,8.69 21.72,9.13 22.08,9.65L23.75,8.66L21.75,6.66L20.76,8.33Z",
  devices: "M5,3H19A2,2 0 0,1 21,5V19A2,2 0 0,1 19,21H5A2,2 0 0,1 3,19V5A2,2 0 0,1 5,3M7,7V9H17V7H7M7,11V13H17V11H7M7,15V17H14V15H7Z",
};

/** One glyph for every device's `forecast` sub-panel. */
const FORECAST_ICON =
  "M16,11.78L20.24,4.45L21.97,5.45L16.74,14.5L10.23,10.27L5.46,19H22V21H2V3H4V17.54L9.5,8L16,11.78Z";

export const SECTION_ICONS: Record<string, string> = {
  "section:energy_nodes.inverter": mdiSineWave,
  "section:energy_nodes.house": "M10,20V14H14V20H19V12H22L12,3L2,12H5V20H10Z",
  "section:energy_nodes.house.forecast": FORECAST_ICON,
  "section:energy_nodes.solar": "M12,7A5,5 0 0,1 17,12A5,5 0 0,1 12,17A5,5 0 0,1 7,12A5,5 0 0,1 12,7M12,9A3,3 0 0,0 9,12A3,3 0 0,0 12,15A3,3 0 0,0 15,12A3,3 0 0,0 12,9M12,2L14.39,5.42C13.65,5.15 12.84,5 12,5C11.16,5 10.35,5.15 9.61,5.42L12,2M3.34,7L7.5,6.65C6.9,7.16 6.36,7.78 5.94,8.5C5.5,9.24 5.25,10 5.11,10.79L3.34,7M3.36,17L5.12,13.23C5.26,14 5.5,14.77 5.95,15.5C6.37,16.24 6.91,16.86 7.5,17.37L3.36,17M20.65,7L18.88,10.79C18.74,10 18.5,9.23 18.06,8.5C17.64,7.78 17.1,7.15 16.5,6.64L20.65,7M20.64,17L16.5,17.36C17.09,16.85 17.63,16.22 18.05,15.5C18.5,14.75 18.73,14 18.87,13.21L20.64,17M12,22L9.59,18.56C10.33,18.83 11.14,19 12,19C12.82,19 13.63,18.83 14.37,18.56L12,22Z",
  "section:energy_nodes.solar.forecast": FORECAST_ICON,
  "section:energy_nodes.battery": "M15.67,4H14V2H10V4H8.33C7.6,4 7,4.6 7,5.33V20.67C7,21.4 7.6,22 8.33,22H15.67C16.4,22 17,21.4 17,20.67V5.33C17,4.6 16.4,4 15.67,4M13,18H11V16H13V18M13,14H11V9H13V14Z",
  "section:energy_nodes.battery.forecast": FORECAST_ICON,
  "section:energy_nodes.grid": "M20,14A2,2 0 0,1 22,16V20A2,2 0 0,1 20,22H4A2,2 0 0,1 2,20V16A2,2 0 0,1 4,14H11V12H9V10H11V8H9V6H11V4A2,2 0 0,1 13,4V6H15V8H13V10H15V12H13V14H20M4,16V20H20V16H4M6,17H8V19H6V17M9,17H11V19H9V17M12,17H14V19H12V17Z",
  "section:energy_nodes.grid.forecast": FORECAST_ICON,
  "section:data_and_learning.training_settings": CONFIGURATION_ICON,
  "section:data_and_learning.house_consumption": CONFIGURATION_ICON,
  // What the panel does is drop slots from the training data, not explain
  // something: the info icon it carried read as a hint rather than a filter.
  "section:data_and_learning.solar_bias.slot_invalidation": mdiFilterRemoveOutline,
  "section:data_and_learning.solar_bias.live_day_ratio": mdiWeatherPartlyCloudy,
  "section:data_and_learning.solar_bias.snow_cover": mdiSnowflake,
  "section:data_and_learning.solar_bias": CONFIGURATION_ICON,
  "section:data_and_learning.recent_power_history": mdiChartTimelineVariant,
  "section:automation.settings": "M12,15.5A3.5,3.5 0 0,1 8.5,12A3.5,3.5 0 0,1 12,8.5A3.5,3.5 0 0,1 15.5,12A3.5,3.5 0 0,1 12,15.5M19.43,12.97C19.47,12.65 19.5,12.33 19.5,12C19.5,11.67 19.47,11.34 19.43,11L21.54,9.37C21.73,9.22 21.78,8.95 21.66,8.73L19.66,5.27C19.54,5.05 19.27,4.96 19.05,5.05L16.56,6.05C16.04,5.66 15.5,5.32 14.87,5.07L14.5,2.42C14.46,2.18 14.25,2 14,2H10C9.75,2 9.54,2.18 9.5,2.42L9.13,5.07C8.5,5.32 7.96,5.66 7.44,6.05L4.95,5.05C4.73,4.96 4.46,5.05 4.34,5.27L2.34,8.73C2.21,8.95 2.27,9.22 2.46,9.37L4.57,11C4.53,11.34 4.5,11.67 4.5,12C4.5,12.33 4.53,12.65 4.57,12.97L2.46,14.63C2.27,14.78 2.21,15.05 2.34,15.27L4.34,18.73C4.46,18.95 4.73,19.03 4.95,18.95L7.44,17.95C7.96,18.34 8.5,18.68 9.13,18.93L9.5,21.58C9.54,21.82 9.75,22 10,22H14C14.25,22 14.46,21.82 14.5,21.58L14.87,18.93C15.5,18.68 16.04,18.34 16.56,17.95L19.05,18.95C19.27,19.03 19.54,18.95 19.66,18.73L21.66,15.27C21.78,15.05 21.73,14.78 21.54,14.63L19.43,12.97Z",
  "section:automation.appliance_optimizer_pipeline": "M4,7H20V9H4V7M4,11H20V13H4V11M4,15H14V17H4V15",
  "section:automation.system_optimizer_pipeline": "M4,7H20V9H4V7M4,11H20V13H4V11M4,15H14V17H4V15",
  "section:devices.settings": CONFIGURATION_ICON,
  "section:devices.groupings": "M5.5,7A1.5,1.5 0 0,1 4,5.5A1.5,1.5 0 0,1 5.5,4A1.5,1.5 0 0,1 7,5.5A1.5,1.5 0 0,1 5.5,7M21.41,11.58L12.41,2.58C12.05,2.22 11.55,2 11,2H4C2.89,2 2,2.89 2,4V11C2,11.55 2.22,12.05 2.59,12.41L11.58,21.41C11.95,21.77 12.45,22 13,22C13.55,22 14.05,21.77 14.41,21.41L21.41,14.41C21.77,14.05 22,13.55 22,13C22,12.44 21.77,11.94 21.41,11.58Z",
  "section:devices.consumers": "M5,3H19A2,2 0 0,1 21,5V19A2,2 0 0,1 19,21H5A2,2 0 0,1 3,19V5A2,2 0 0,1 5,3M7,7V9H17V7H7M7,11V13H12V11H7Z",
};

export const TABS: Array<{ id: TabId; labelKey: string }> = [
  { id: "energy_nodes", labelKey: "editor.tabs.energy_nodes" },
  { id: "devices", labelKey: "editor.tabs.devices" },
  { id: "automation", labelKey: "editor.tabs.automation" },
  { id: "data_and_learning", labelKey: "editor.tabs.data_and_learning" },
];

export const TAB_SECTIONS: Record<string, TabId> = {
  energy_nodes: "energy_nodes",
  data_and_learning: "data_and_learning",
  automation: "automation",
  devices: "devices",
  root: "energy_nodes",
};

export const DOCUMENT_SCOPE_ID = "document" as const;

export const TAB_SCOPE_IDS = {
  energy_nodes: "tab:energy_nodes",
  data_and_learning: "tab:data_and_learning",
  automation: "tab:automation",
  devices: "tab:devices",
} as const satisfies Record<TabId, ScopeId>;

export const SECTION_SCOPE_IDS = {
  energy_nodes: {
    inverter: "section:energy_nodes.inverter",
    house: "section:energy_nodes.house",
    house_forecast: "section:energy_nodes.house.forecast",
    solar: "section:energy_nodes.solar",
    solar_forecast: "section:energy_nodes.solar.forecast",
    battery: "section:energy_nodes.battery",
    battery_forecast: "section:energy_nodes.battery.forecast",
    grid: "section:energy_nodes.grid",
    grid_forecast: "section:energy_nodes.grid.forecast",
  },
  data_and_learning: {
    training_settings: "section:data_and_learning.training_settings",
    house_consumption: "section:data_and_learning.house_consumption",
    solar_bias: "section:data_and_learning.solar_bias",
    solar_bias_live_day_ratio: "section:data_and_learning.solar_bias.live_day_ratio",
    solar_bias_snow_cover: "section:data_and_learning.solar_bias.snow_cover",
    solar_bias_slot_invalidation: "section:data_and_learning.solar_bias.slot_invalidation",
    recent_power_history: "section:data_and_learning.recent_power_history",
  },
  automation: {
    settings: "section:automation.settings",
    appliance_optimizer_pipeline: "section:automation.appliance_optimizer_pipeline",
    system_optimizer_pipeline: "section:automation.system_optimizer_pipeline",
  },
  devices: {
    settings: "section:devices.settings",
    groupings: "section:devices.groupings",
    consumers: "section:devices.consumers",
  },
} as const;

const EMPTY_OBJECT: JsonObject = {};
const EMPTY_ARRAY: JsonArray = [];

const TRAINING_SETTINGS_MEMBERS = [
  {
    yamlKey: "training_time",
    documentPath: ["data_and_learning", "training_time"],
  },
] satisfies ScopeProjectionMember[];
const DEVICES_SETTINGS_MEMBERS = [
  "energy_dashboard_sync",
  "name_cleaner_regex",
  "power_sensor_label",
  "power_switch_label",
].map((key) => ({ yamlKey: key, documentPath: ["devices", key] })) satisfies ScopeProjectionMember[];
const AUTOMATION_SETTINGS_MEMBERS = [
  {
    yamlKey: "enabled",
    documentPath: ["automation", "enabled"],
  },
] satisfies ScopeProjectionMember[];

export const EDITOR_SCOPES = {
  [DOCUMENT_SCOPE_ID]: {
    id: DOCUMENT_SCOPE_ID,
    kind: "document",
    labelKey: "editor.title",
    adapter: createDocumentScopeAdapter(),
  },
  [TAB_SCOPE_IDS.energy_nodes]: {
    id: TAB_SCOPE_IDS.energy_nodes,
    kind: "tab",
    parentId: DOCUMENT_SCOPE_ID,
    tabId: "energy_nodes",
    labelKey: "editor.tabs.energy_nodes",
    adapter: createPathScopeAdapter(["energy_nodes"], {
      emptyValue: EMPTY_OBJECT,
      rootKind: "object",
    }),
  },
  [TAB_SCOPE_IDS.data_and_learning]: {
    id: TAB_SCOPE_IDS.data_and_learning,
    kind: "tab",
    parentId: DOCUMENT_SCOPE_ID,
    tabId: "data_and_learning",
    labelKey: "editor.tabs.data_and_learning",
    adapter: createPathScopeAdapter(["data_and_learning"], {
      emptyValue: EMPTY_OBJECT,
      rootKind: "object",
    }),
  },
  [TAB_SCOPE_IDS.automation]: {
    id: TAB_SCOPE_IDS.automation,
    kind: "tab",
    parentId: DOCUMENT_SCOPE_ID,
    tabId: "automation",
    labelKey: "editor.tabs.automation",
    adapter: createPathScopeAdapter(["automation"], {
      emptyValue: EMPTY_OBJECT,
      rootKind: "object",
    }),
  },
  [TAB_SCOPE_IDS.devices]: {
    id: TAB_SCOPE_IDS.devices,
    kind: "tab",
    parentId: DOCUMENT_SCOPE_ID,
    tabId: "devices",
    labelKey: "editor.tabs.devices",
    adapter: createPathScopeAdapter(["devices"], {
      emptyValue: EMPTY_OBJECT,
      rootKind: "object",
    }),
  },
  [SECTION_SCOPE_IDS.energy_nodes.inverter]: {
    id: SECTION_SCOPE_IDS.energy_nodes.inverter,
    kind: "section",
    parentId: TAB_SCOPE_IDS.energy_nodes,
    tabId: "energy_nodes",
    labelKey: "editor.sections.inverter",
    adapter: createPathScopeAdapter(["energy_nodes", "inverter"], {
      emptyValue: EMPTY_OBJECT,
      rootKind: "object",
    }),
  },
  [SECTION_SCOPE_IDS.energy_nodes.house]: {
    id: SECTION_SCOPE_IDS.energy_nodes.house,
    kind: "section",
    parentId: TAB_SCOPE_IDS.energy_nodes,
    tabId: "energy_nodes",
    labelKey: "editor.sections.house",
    adapter: createPathScopeAdapter(["energy_nodes", "house"], {
      emptyValue: EMPTY_OBJECT,
      rootKind: "object",
    }),
  },
  [SECTION_SCOPE_IDS.energy_nodes.house_forecast]: {
    id: SECTION_SCOPE_IDS.energy_nodes.house_forecast,
    kind: "section",
    parentId: SECTION_SCOPE_IDS.energy_nodes.house,
    tabId: "energy_nodes",
    labelKey: "editor.sections.forecast",
    adapter: createPathScopeAdapter(["energy_nodes", "house", "forecast"], {
      emptyValue: EMPTY_OBJECT,
      rootKind: "object",
    }),
  },
  [SECTION_SCOPE_IDS.energy_nodes.solar]: {
    id: SECTION_SCOPE_IDS.energy_nodes.solar,
    kind: "section",
    parentId: TAB_SCOPE_IDS.energy_nodes,
    tabId: "energy_nodes",
    labelKey: "editor.sections.solar",
    adapter: createPathScopeAdapter(["energy_nodes", "solar"], {
      emptyValue: EMPTY_OBJECT,
      rootKind: "object",
    }),
  },
  [SECTION_SCOPE_IDS.energy_nodes.solar_forecast]: {
    id: SECTION_SCOPE_IDS.energy_nodes.solar_forecast,
    kind: "section",
    parentId: SECTION_SCOPE_IDS.energy_nodes.solar,
    tabId: "energy_nodes",
    labelKey: "editor.sections.forecast",
    adapter: createPathScopeAdapter(["energy_nodes", "solar", "forecast"], {
      emptyValue: EMPTY_OBJECT,
      rootKind: "object",
    }),
  },
  [SECTION_SCOPE_IDS.energy_nodes.battery]: {
    id: SECTION_SCOPE_IDS.energy_nodes.battery,
    kind: "section",
    parentId: TAB_SCOPE_IDS.energy_nodes,
    tabId: "energy_nodes",
    labelKey: "editor.sections.battery",
    adapter: createPathScopeAdapter(["energy_nodes", "battery"], {
      emptyValue: EMPTY_OBJECT,
      rootKind: "object",
    }),
  },
  [SECTION_SCOPE_IDS.energy_nodes.battery_forecast]: {
    id: SECTION_SCOPE_IDS.energy_nodes.battery_forecast,
    kind: "section",
    parentId: SECTION_SCOPE_IDS.energy_nodes.battery,
    tabId: "energy_nodes",
    labelKey: "editor.sections.forecast",
    adapter: createPathScopeAdapter(["energy_nodes", "battery", "forecast"], {
      emptyValue: EMPTY_OBJECT,
      rootKind: "object",
    }),
  },
  [SECTION_SCOPE_IDS.energy_nodes.grid]: {
    id: SECTION_SCOPE_IDS.energy_nodes.grid,
    kind: "section",
    parentId: TAB_SCOPE_IDS.energy_nodes,
    tabId: "energy_nodes",
    labelKey: "editor.sections.grid",
    adapter: createPathScopeAdapter(["energy_nodes", "grid"], {
      emptyValue: EMPTY_OBJECT,
      rootKind: "object",
    }),
  },
  [SECTION_SCOPE_IDS.energy_nodes.grid_forecast]: {
    id: SECTION_SCOPE_IDS.energy_nodes.grid_forecast,
    kind: "section",
    parentId: SECTION_SCOPE_IDS.energy_nodes.grid,
    tabId: "energy_nodes",
    labelKey: "editor.sections.forecast",
    adapter: createPathScopeAdapter(["energy_nodes", "grid", "forecast"], {
      emptyValue: EMPTY_OBJECT,
      rootKind: "object",
    }),
  },
  [SECTION_SCOPE_IDS.data_and_learning.training_settings]: {
    id: SECTION_SCOPE_IDS.data_and_learning.training_settings,
    kind: "section",
    parentId: TAB_SCOPE_IDS.data_and_learning,
    tabId: "data_and_learning",
    labelKey: "editor.sections.config",
    adapter: createProjectionScopeAdapter(TRAINING_SETTINGS_MEMBERS),
  },
  [SECTION_SCOPE_IDS.data_and_learning.house_consumption]: {
    id: SECTION_SCOPE_IDS.data_and_learning.house_consumption,
    kind: "section",
    parentId: TAB_SCOPE_IDS.data_and_learning,
    tabId: "data_and_learning",
    labelKey: "editor.sections.config",
    adapter: createPathScopeAdapter(["data_and_learning", "house_consumption"], {
      emptyValue: EMPTY_OBJECT,
      rootKind: "object",
    }),
  },
  [SECTION_SCOPE_IDS.data_and_learning.solar_bias]: {
    id: SECTION_SCOPE_IDS.data_and_learning.solar_bias,
    kind: "section",
    parentId: TAB_SCOPE_IDS.data_and_learning,
    tabId: "data_and_learning",
    labelKey: "editor.sections.config",
    adapter: createPathScopeAdapter(["data_and_learning", "solar_bias"], {
      emptyValue: EMPTY_OBJECT,
      rootKind: "object",
    }),
  },
  [SECTION_SCOPE_IDS.data_and_learning.solar_bias_live_day_ratio]: {
    id: SECTION_SCOPE_IDS.data_and_learning.solar_bias_live_day_ratio,
    kind: "section",
    parentId: SECTION_SCOPE_IDS.data_and_learning.solar_bias,
    tabId: "data_and_learning",
    labelKey: "editor.sections.bias_correction_live_day_ratio",
    adapter: createPathScopeAdapter(["data_and_learning", "solar_bias", "live_day_ratio"], {
      emptyValue: EMPTY_OBJECT,
      rootKind: "object",
    }),
  },
  [SECTION_SCOPE_IDS.data_and_learning.solar_bias_snow_cover]: {
    id: SECTION_SCOPE_IDS.data_and_learning.solar_bias_snow_cover,
    kind: "section",
    parentId: SECTION_SCOPE_IDS.data_and_learning.solar_bias,
    tabId: "data_and_learning",
    labelKey: "editor.sections.bias_correction_snow_cover",
    adapter: createPathScopeAdapter(["data_and_learning", "solar_bias", "snow_cover"], {
      emptyValue: EMPTY_OBJECT,
      rootKind: "object",
    }),
  },
  [SECTION_SCOPE_IDS.data_and_learning.solar_bias_slot_invalidation]: {
    id: SECTION_SCOPE_IDS.data_and_learning.solar_bias_slot_invalidation,
    kind: "section",
    parentId: SECTION_SCOPE_IDS.data_and_learning.solar_bias,
    tabId: "data_and_learning",
    labelKey: "editor.sections.bias_correction_slot_invalidation",
    adapter: createPathScopeAdapter(["data_and_learning", "solar_bias", "slot_invalidation"], {
      emptyValue: EMPTY_OBJECT,
      rootKind: "object",
    }),
  },
  [SECTION_SCOPE_IDS.data_and_learning.recent_power_history]: {
    id: SECTION_SCOPE_IDS.data_and_learning.recent_power_history,
    kind: "section",
    parentId: TAB_SCOPE_IDS.data_and_learning,
    tabId: "data_and_learning",
    labelKey: "editor.sections.recent_power_history",
    adapter: createPathScopeAdapter(["data_and_learning", "recent_power_history"], {
      emptyValue: EMPTY_OBJECT,
      rootKind: "object",
    }),
  },
  [SECTION_SCOPE_IDS.automation.settings]: {
    id: SECTION_SCOPE_IDS.automation.settings,
    kind: "section",
    parentId: TAB_SCOPE_IDS.automation,
    tabId: "automation",
    labelKey: "editor.sections.automation_settings",
    adapter: createProjectionScopeAdapter(AUTOMATION_SETTINGS_MEMBERS),
  },
  [SECTION_SCOPE_IDS.automation.appliance_optimizer_pipeline]: {
    id: SECTION_SCOPE_IDS.automation.appliance_optimizer_pipeline,
    kind: "section",
    parentId: TAB_SCOPE_IDS.automation,
    tabId: "automation",
    labelKey: "editor.sections.appliance_optimizer_pipeline",
    adapter: createPathScopeAdapter(["automation", "appliance_optimizers"], {
      emptyValue: EMPTY_ARRAY,
      rootKind: "array",
    }),
  },
  [SECTION_SCOPE_IDS.automation.system_optimizer_pipeline]: {
    id: SECTION_SCOPE_IDS.automation.system_optimizer_pipeline,
    kind: "section",
    parentId: TAB_SCOPE_IDS.automation,
    tabId: "automation",
    labelKey: "editor.sections.system_optimizer_pipeline",
    adapter: createPathScopeAdapter(["automation", "system_optimizers"], {
      emptyValue: EMPTY_ARRAY,
      rootKind: "array",
    }),
  },
  [SECTION_SCOPE_IDS.devices.settings]: {
    id: SECTION_SCOPE_IDS.devices.settings,
    kind: "section",
    parentId: TAB_SCOPE_IDS.devices,
    tabId: "devices",
    labelKey: "editor.sections.device_settings",
    adapter: createProjectionScopeAdapter(DEVICES_SETTINGS_MEMBERS),
  },
  [SECTION_SCOPE_IDS.devices.groupings]: {
    id: SECTION_SCOPE_IDS.devices.groupings,
    kind: "section",
    parentId: TAB_SCOPE_IDS.devices,
    tabId: "devices",
    labelKey: "editor.sections.device_groupings",
    adapter: createPathScopeAdapter(["devices", "groupings"], {
      emptyValue: EMPTY_ARRAY,
      rootKind: "array",
    }),
  },
  [SECTION_SCOPE_IDS.devices.consumers]: {
    id: SECTION_SCOPE_IDS.devices.consumers,
    kind: "section",
    parentId: TAB_SCOPE_IDS.devices,
    tabId: "devices",
    labelKey: "editor.sections.consumers",
    adapter: createPathScopeAdapter(["devices", "consumers"], {
      emptyValue: EMPTY_ARRAY,
      rootKind: "array",
    }),
  },
} as const satisfies Record<ScopeId, EditorScope>;
const SCOPE_RECORD: Record<ScopeId, EditorScope> = EDITOR_SCOPES;

const CHILD_SCOPE_IDS = buildChildScopeIds();

export function getScope(scopeId: ScopeId): EditorScope {
  return SCOPE_RECORD[scopeId];
}


export function getDescendantScopeIds(scopeId: ScopeId): ScopeId[] {
  const descendants: ScopeId[] = [];
  const stack = [...CHILD_SCOPE_IDS[scopeId]];

  while (stack.length > 0) {
    const currentScope = stack.pop();
    if (!currentScope) {
      continue;
    }

    descendants.push(currentScope);
    stack.push(...CHILD_SCOPE_IDS[currentScope]);
  }

  return descendants;
}

function buildChildScopeIds(): Record<ScopeId, ScopeId[]> {
  const children = Object.fromEntries(
    Object.keys(EDITOR_SCOPES).map((scopeId) => [scopeId, []]),
  ) as unknown as Record<ScopeId, ScopeId[]>;

  for (const scope of Object.values(SCOPE_RECORD)) {
    if (scope.parentId) {
      children[scope.parentId].push(scope.id);
    }
  }

  return children;
}
