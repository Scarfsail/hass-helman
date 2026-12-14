import { callHelman } from "../data/helman-commands";
import type { HomeAssistant } from "../../../types/ha";
import {
    css,
    html,
    nothing,
    type ReactiveController,
    type ReactiveControllerHost,
    type TemplateResult,
} from "lit";

import { asJsonObject, canonicalJson, setValueAtPath, unsetValueAtPath } from "../config/config-document";
import { deviceKind, findInverter, INVERTER_PATH, iterDevices, validationPath } from "../config/devices";
import { mdiLockOutline } from "@mdi/js";
import { renderHelpIcon, renderSvgIcon, stringValue, type FormFieldHost } from "../config/form-fields";
import { answersFor, writeProvided } from "../config/resolved-draft";
import type {
    JsonObject,
    JsonValue,
    PathSegment,
    VendorDeviceInfo,
    VendorProfileInfo,
    VendorsResponse,
} from "../config/types";
import { deviceAnchors, sharedHaDevice } from "./device-scope";

/**
 * A device's hardware profile, as the editor shows it: one implementation for
 * the config panel's inverter section, the device card and the device edit
 * dialog.
 *
 * `helman/get_vendors` is the only place the editor learns which paths a
 * profile owns and what they resolve to; {@link VendorsController} asks it
 * again whenever a draft device's `profile` changes. "Custom" is the absence
 * of `profile`, so a device without one keeps every hand-mapped slot.
 */

/** What the hardware profile UI needs of its host, beyond the form primitives. */
export interface HardwareProfileHost extends FormFieldHost {
    hass?: HomeAssistant;
    /** Apply one edit to the host's draft. */
    mutateDraft(mutator: (draft: JsonObject) => void): void;
}

/** Which profile provides a path, and the entity it resolves to or the value it sets. */
export interface VendorProvision {
    label: string;
    entityId: string | null;
    value: JsonValue | null;
}

/** The profile UI's own rules; a host adopts these next to `configFormStyles`. */
export const hardwareProfileStyles = css`
    /* A slot a hardware profile fills: a locked box where its picker would be, the profile named under it. */
    .vendor-provided-entity {
        display: flex;
        align-items: center;
        gap: 10px;
        box-sizing: border-box;
        min-height: 44px;
        padding: 8px 12px;
        border: 1px dashed var(--divider-color);
        border-radius: 12px;
        color: var(--secondary-text-color);
        overflow-wrap: anywhere;
    }

    .vendor-provided-lock {
        flex-shrink: 0;
        width: 16px;
        height: 16px;
        fill: currentColor;
    }

    .vendor-provided-source {
        color: var(--secondary-text-color);
        font-size: 0.8rem;
    }

    .vendor-resolved > summary {
        cursor: pointer;
    }

    .vendor-resolved-list ul {
        margin: 6px 0 0;
        padding: 0;
        list-style: none;
        display: grid;
        gap: 4px;
    }

    .vendor-resolved-list li {
        display: flex;
        flex-wrap: wrap;
        gap: 4px 12px;
        justify-content: space-between;
        overflow-wrap: anywhere;
    }

    .vendor-resolved .unresolved,
    .vendor-resolved-list .unresolved,
    .vendor-provided-entity.unresolved {
        color: var(--error-color);
    }
`;

/** Every draft device carrying a `profile`, the inverter first, as the backend walks them. */
function profileDevices(config: JsonObject | null | undefined): { device: JsonObject; path: PathSegment[] }[] {
    const inverter = findInverter(config);
    return [
        ...(inverter ? [{ device: inverter, path: [...INVERTER_PATH] }] : []),
        ...iterDevices(config),
    ].filter(({ device }) => device.profile !== undefined);
}

/**
 * What `helman/get_vendors` answers from: each device's path and `profile`,
 * its kind, which decides whether the profile applies, and its id, which
 * names Helman's own entities such as the EV charging switch.
 */
function vendorsKey(config: JsonObject): string {
    return canonicalJson(
        profileDevices(config).map(({ device, path }) => [
            validationPath(path),
            device.profile,
            device.kind ?? null,
            device.id ?? null,
        ]),
    );
}

/**
 * The hardware profiles, and what each draft device's profile owns, for a
 * host holding a draft.
 *
 * Re-asked on the host's update whenever a device's `profile` changes in the
 * draft. Until the new answer arrives nothing is owned: an answer for another
 * draft would keep hiding the fields of a device just switched back to
 * Custom, or name paths a reorder has given to another device.
 */
export class VendorsController implements ReactiveController {
    /** The last answer; `null` before it and after a failed one, which is the Custom editor. */
    vendors: VendorsResponse | null = null;

    private _key: string | null = null;

    private _sequence = 0;

    constructor(
        private readonly _host: ReactiveControllerHost,
        private readonly _options: {
            hass: () => HomeAssistant | undefined;
            config: () => JsonObject | null;
        },
    ) {
        _host.addController(this);
    }

    hostUpdate(): void {
        const config = this._options.config();
        if (config && vendorsKey(config) !== this._key) void this.load(config);
    }

    /** Ask about `config` now; what the answer is, also once a later ask has superseded it. */
    async load(config: JsonObject): Promise<VendorsResponse | null> {
        const hass = this._options.hass();
        if (!hass) return null;
        this._key = vendorsKey(config);
        if (this.vendors) this.vendors = { ...this.vendors, devices: {} };
        const sequence = ++this._sequence;
        let vendors: VendorsResponse | null = null;
        try {
            vendors = await callHelman(hass, "helman/get_vendors", { config });
        } catch {
            // Without an answer nothing is owned.
        }
        if (sequence === this._sequence) {
            this.vendors = vendors;
            this._host.requestUpdate();
        }
        return vendors;
    }
}

/**
 * The known profile a device's `profile` names, if any, and if it goes on a
 * device of `kind`: the backend ignores a profile of another kind.
 */
export function deviceProfile(
    vendors: VendorsResponse | null | undefined,
    device: JsonObject,
    kind: string,
): VendorProfileInfo | undefined {
    const profileId = stringValue(asJsonObject(device.profile)?.id);
    return profileId
        ? vendors?.profiles?.find((profile) => profile.id === profileId && profile.deviceKind === kind)
        : undefined;
}

/**
 * Which profile provides a path, and the entity it resolves to or the value
 * it sets.
 *
 * A path under one of a device's owned paths counts too, such as the
 * inverter's `controls.mode.entity_id`. `null` when no draft device's profile
 * owns the path, which is every path under "Custom".
 */
export function vendorProvision(
    vendors: VendorsResponse | null | undefined,
    path: PathSegment[],
): VendorProvision | null {
    const dotted = validationPath(path);
    for (const [devicePath, device] of Object.entries(vendors?.devices ?? {})) {
        const owned =
            device.ownedConfigPaths?.includes(dotted) ||
            device.ownedDevicePaths?.some((relative) => {
                const ownedPath = `${devicePath}.${relative}`;
                return dotted === ownedPath || dotted.startsWith(`${ownedPath}.`);
            });
        if (!owned) continue;
        const profile = vendors?.profiles?.find((option) => option.id === device.profile);
        return {
            label: profile?.label ?? device.profile,
            entityId: device.resolved?.[dotted] ?? null,
            value: device.values?.[dotted] ?? null,
        };
    }
    return null;
}

/**
 * `vendorProvision` for a path of `device`, also while `get_vendors` answers
 * again: a path the device's stored profile owns stays owned, its entity not
 * yet known, rather than turning into an editable picker for a moment.
 */
export function deviceProvision(
    vendors: VendorsResponse | null | undefined,
    device: JsonObject,
    devicePath: PathSegment[],
    path: PathSegment[],
): VendorProvision | null {
    const provision = vendorProvision(vendors, path);
    if (provision) return provision;
    const profile = deviceProfile(vendors, device, deviceKind(device));
    const dotted = validationPath(path);
    const owned = profile?.ownedDevicePaths.some((relative) => {
        const ownedPath = `${validationPath(devicePath)}.${relative}`;
        return dotted === ownedPath || dotted.startsWith(`${ownedPath}.`);
    });
    return profile && owned ? { label: profile.label, entityId: null, value: null } : null;
}

/**
 * An owned slot, where its picker or select would be: read-only, flagged if
 * unresolved. `text` is what the profile fills in, the entity id by default.
 */
export function renderProvidedField(
    host: FormFieldHost,
    path: PathSegment[],
    labelKey: string,
    provision: VendorProvision,
    slotted: TemplateResult | typeof nothing = nothing,
    text: string | null = provision.entityId,
    helpKey?: string,
    helperKey?: string,
): TemplateResult {
    return html`
        <div class="field vendor-provided" data-path=${validationPath(path)}>
            <div class="field-label-row">
                <label>${host.t(labelKey)}</label>
                ${renderHelpIcon(host, labelKey, helpKey, helperKey)}
            </div>
            <div class=${text ? "vendor-provided-entity" : "vendor-provided-entity unresolved"}>
                ${renderSvgIcon(mdiLockOutline, "vendor-provided-lock")}
                <span>${text ?? host.t("editor.dynamic.vendor_entity_unresolved")}</span>
            </div>
            <div class="vendor-provided-source">${host.t("editor.dynamic.from_profile", { profile: provision.label })}</div>
            ${slotted}
        </div>
    `;
}

/**
 * A device's hardware profile, as fields of the host's grid:
 * the picker, what the profile binds to, and a meter change it makes.
 * {@link renderProfileEntities} lists what it fills in, below the grid.
 *
 * Only the profiles of the device's `kind` are offered besides Custom. An
 * entry-bound profile binds to a config entry of its integration, a
 * device-bound one to an HA device, picked in the same place. On a Custom
 * device, a profile one of whose free HA devices holds the device's own
 * entities is offered first, as matching them.
 *
 * `storedMeter` is the device's energy meter in the saved config: once the
 * answer for the draft is in, a profile resolving another one says so, as
 * learned usage and history are keyed by the meter.
 */
export function renderHardwareProfileFields(
    host: HardwareProfileHost,
    vendors: VendorsResponse | null | undefined,
    path: PathSegment[],
    kind: string,
    storedMeter = "",
): TemplateResult {
    const device = asJsonObject(host.getValue(path)) ?? {};
    const ofKind = (vendors?.profiles ?? []).filter((profile) => profile.deviceKind === kind);
    const matchingIds = new Set(
        ofKind.filter((option) => matchingCandidate(host, option, path) !== null).map((option) => option.id),
    );
    const matching = (option: VendorProfileInfo) => matchingIds.has(option.id);
    const profiles = ofKind.sort((a, b) => Number(matching(b)) - Number(matching(a)));
    const profileId = stringValue(asJsonObject(device.profile)?.id);
    const profile = deviceProfile(vendors, device, kind);
    const info = currentInfo(vendors, device, path);
    const meter = info?.resolved[`${validationPath(path)}.consumption.energy_entity_id`];
    return html`
        <div class="field">
            <div class="field-label-row">
                <label>${host.t("editor.fields.hardware_profile")}</label>
                ${renderHelpIcon(
                    host,
                    "editor.fields.hardware_profile",
                    "editor.help.hardware_profile",
                    "editor.notes.hardware_profile",
                )}
            </div>
            <select
                data-field="hardware-profile"
                ?disabled=${profile !== undefined && info === undefined}
                @change=${(event: Event) =>
                    setDeviceProfile(host, vendors, path, (event.currentTarget as HTMLSelectElement).value)}
            >
                <option value="" ?selected=${profileId === ""}>${host.t("editor.values.profile_custom")}</option>
                ${device.profile !== undefined && !profiles.some((option) => option.id === profileId)
                    ? html`<option value=${profileId || "-"} selected>${profileId || canonicalJson(device.profile)}</option>`
                    : nothing}
                ${profiles.map(
                    (option) => html`
                        <option value=${option.id} ?selected=${option.id === profileId}>
                            ${matching(option)
                                ? host.t("editor.dynamic.profile_matches", { profile: option.label })
                                : option.label}
                        </option>
                    `,
                )}
            </select>
        </div>
        ${profile ? renderBinding(host, profile, device, path) : nothing}
        ${profile && storedMeter && meter && meter !== storedMeter
            ? html`
                  <div class="field">
                      <p class="inline-note" data-field="profile-meter-change">
                          ${host.t("editor.dynamic.profile_meter_change", { from: storedMeter, to: meter })}
                      </p>
                  </div>
              `
            : nothing}
    `;
}

/**
 * The answer for `device` at `path` as it stores its `profile` now: a stale
 * one would name another binding's meter, or write it in on switching to
 * Custom.
 */
function currentInfo(
    vendors: VendorsResponse | null | undefined,
    device: JsonObject,
    path: PathSegment[],
): VendorDeviceInfo | undefined {
    const info = vendors?.devices?.[validationPath(path)];
    return info && answersFor(info, device) ? info : undefined;
}

/** Every entity a device's profile fills in, by config path, `null` where unmapped. */
export interface ProfileMappings {
    profile: VendorProfileInfo;
    entities: [string, string | null][];
}

/** What a device's profile fills in; `null` until the answer for the device as it stores its profile is in. */
export function profileMappings(
    host: HardwareProfileHost,
    vendors: VendorsResponse | null | undefined,
    path: PathSegment[],
    kind: string,
): ProfileMappings | null {
    const device = asJsonObject(host.getValue(path)) ?? {};
    const profile = deviceProfile(vendors, device, kind);
    const info = currentInfo(vendors, device, path);
    return profile && info ? { profile, entities: Object.entries(info.resolved) } : null;
}

/** How many of `entityIds` a profile mapped, and how many it left unmapped: a folded row's summary. */
export function profileMappingSummary(host: FormFieldHost, entityIds: readonly (string | null)[]): string {
    const unmapped = entityIds.filter((entityId) => entityId === null).length;
    return [
        host.t("editor.more_settings.profile_entities_mapped", { count: entityIds.length - unmapped }),
        unmapped ? host.t("editor.dynamic.profile_entities_unmapped", { count: unmapped }) : "",
    ]
        .filter(Boolean)
        .join(" ");
}

/** The mapped entities themselves, read-only: config path and what it resolved to. */
export function renderProfileMappingList(host: FormFieldHost, { profile, entities }: ProfileMappings): TemplateResult {
    return html`
        <div class="vendor-resolved-list">
            <div class="inline-note">${host.t("editor.dynamic.provided_by", { profile: profile.label })}</div>
            <ul>
                ${entities.map(
                    ([configPath, entityId]) => html`
                        <li class=${entityId ? "" : "unresolved"} data-path=${configPath}>
                            <code>${configPath}</code>
                            <span>${entityId ?? host.t("editor.dynamic.vendor_entity_unresolved")}</span>
                        </li>
                    `,
                )}
            </ul>
        </div>
    `;
}

/**
 * Every entity a device's profile fills in, read-only, in a box closed by
 * default whose header counts them and the ones left unmapped. Nothing until
 * the answer for the device as it stores its profile is in.
 */
export function renderProfileEntities(
    host: HardwareProfileHost,
    vendors: VendorsResponse | null | undefined,
    path: PathSegment[],
    kind: string,
): TemplateResult | typeof nothing {
    const mappings = profileMappings(host, vendors, path, kind);
    if (!mappings) return nothing;
    const unmapped = mappings.entities.filter(([, entityId]) => entityId === null).length;
    return html`
        <details class="vendor-resolved">
            <summary>
                ${host.t("editor.dynamic.profile_entities", { count: String(mappings.entities.length) })}
                ${unmapped
                    ? html`<span class="unresolved" data-field="profile-entities-unmapped">
                          ${host.t("editor.dynamic.profile_entities_unmapped", { count: String(unmapped) })}
                      </span>`
                    : nothing}
            </summary>
            ${renderProfileMappingList(host, mappings)}
        </details>
    `;
}

/** How an HA device a profile can bind to is listed: its name and its integration entry. */
export function candidateLabel(candidate: NonNullable<VendorProfileInfo["candidates"]>[number]): string {
    return `${candidate.name} (${candidate.entryTitle})`;
}

/**
 * What the profile binds to: the "Config entry" select of an entry-bound
 * profile, the "Device" select of a device-bound one. With nothing to offer,
 * it says so instead of showing an empty select.
 */
function renderBinding(
    host: HardwareProfileHost,
    profile: VendorProfileInfo,
    device: JsonObject,
    path: PathSegment[],
): TemplateResult {
    const byDevice = profile.binding === "device";
    const key = byDevice ? "device_id" : "entry_id";
    const field = byDevice ? "vendor_device" : "vendor_entry";
    const current = stringValue(asJsonObject(device.profile)?.[key]);
    const options = byDevice
        ? freeCandidates(host, profile, path).map((candidate) => ({
              value: candidate.deviceId,
              label: candidateLabel(candidate),
          }))
        : (profile.entries ?? []).map((entry) => ({ value: entry.entryId, label: entry.title }));
    return html`
        <div class="field">
            <div class="field-label-row">
                <label>${host.t(`editor.fields.${field}`)}</label>
                ${renderHelpIcon(host, `editor.fields.${field}`, `editor.help.${field}`)}
            </div>
            ${options.length === 0
                ? html`
                      <div
                          class="vendor-provided-entity unresolved"
                          data-field=${byDevice ? "vendor-no-devices" : "vendor-no-entries"}
                      >
                          ${host.t(byDevice ? "editor.dynamic.vendor_no_devices" : "editor.dynamic.vendor_no_entries", {
                              profile: profile.label,
                          })}
                      </div>
                  `
                : nothing}
            <select
                ?hidden=${options.length === 0}
                data-field=${byDevice ? "vendor-device" : "vendor-entry"}
                @change=${(event: Event) => {
                    const value = (event.currentTarget as HTMLSelectElement).value;
                    host.setValue([...path, "profile", key], value || undefined);
                }}
            >
                <option value="" ?selected=${current === ""}></option>
                ${options.map(
                    (option) => html`
                        <option value=${option.value} ?selected=${option.value === current}>${option.label}</option>
                    `,
                )}
                ${current && !options.some((option) => option.value === current)
                    ? html`<option value=${current} selected>${current}</option>`
                    : nothing}
            </select>
        </div>
    `;
}

/**
 * A device-bound profile's candidates, minus the HA devices another draft
 * device binds under it: any but the one at `path`, which for a device yet to
 * be added is the path it will get.
 */
export function freeCandidates(
    host: Pick<FormFieldHost, "getValue">,
    profile: VendorProfileInfo,
    path: PathSegment[],
): NonNullable<VendorProfileInfo["candidates"]> {
    const own = validationPath(path);
    const taken = new Set(
        profileDevices(asJsonObject(host.getValue([])))
            .filter(({ path: other }) => validationPath(other) !== own)
            .map(({ device }) => asJsonObject(device.profile))
            .filter((stored) => stored?.id === profile.id)
            .map((stored) => stringValue(stored?.device_id)),
    );
    return (profile.candidates ?? []).filter((candidate) => !taken.has(candidate.deviceId));
}

/**
 * The free HA device of a device-bound profile that a Custom device's own
 * meters and switch sit on, or `null`.
 */
function matchingCandidate(host: HardwareProfileHost, profile: VendorProfileInfo, path: PathSegment[]): string | null {
    const device = asJsonObject(host.getValue(path));
    if (!device || device.profile !== undefined || profile.binding !== "device") return null;
    const haDevice = sharedHaDevice(host.hass, deviceAnchors(device));
    return freeCandidates(host, profile, path).some((candidate) => candidate.deviceId === haDevice) ? haDevice : null;
}

/**
 * Pick a device's hardware profile, or "Custom" for none.
 *
 * Picking one deletes the paths it owns from the draft: they are its now, and
 * a stored copy would be refused on save. The first config entry is
 * preselected, or the HA device the device's entities sit on, else the first
 * one no other device binds.
 *
 * Picking Custom writes what the profile provided into the draft, from the
 * answer in hand, so a working setup stays working. Helman's own entities
 * are left out: they exist only under the profile, and validation asks for
 * the slots they leave empty.
 */
function setDeviceProfile(
    host: HardwareProfileHost,
    vendors: VendorsResponse | null | undefined,
    path: PathSegment[],
    profileId: string,
): void {
    const profile = vendors?.profiles?.find((option) => option.id === profileId);
    const [key, first] =
        profile?.binding === "device"
            ? ["device_id", matchingCandidate(host, profile, path) ?? freeCandidates(host, profile, path)[0]?.deviceId]
            : ["entry_id", profile?.entries?.[0]?.entryId];
    const device = asJsonObject(host.getValue(path));
    const info = vendors?.devices?.[validationPath(path)];
    host.mutateDraft((draft) => {
        if (!profile) {
            if (info && device && answersFor(info, device)) writeProvided(draft, info, info.helmanEntityPaths);
            unsetValueAtPath(draft, [...path, "profile"]);
            return;
        }
        for (const owned of profile.ownedConfigPaths) {
            unsetValueAtPath(draft, owned.split("."));
        }
        for (const owned of profile.ownedDevicePaths) {
            unsetValueAtPath(draft, [...path, ...owned.split(".")]);
        }
        setValueAtPath(draft, [...path, "profile"], { id: profile.id, ...(first ? { [key]: first } : {}) });
    });
}
