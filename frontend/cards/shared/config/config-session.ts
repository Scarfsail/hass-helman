import type { HomeAssistant } from "../../../types/ha";
import { callHelman } from "../data/helman-commands";
import { asJsonObject } from "./config-document";
import type { JsonObject, SaveConfigResponse, StatusMessage } from "./types";

export type SaveOutcome =
    | { kind: "saved"; doc: JsonObject; revision: string; response: SaveConfigResponse }
    | { kind: "conflict"; doc: JsonObject; revision: string; response: SaveConfigResponse }
    | { kind: "invalid"; response: SaveConfigResponse }
    | { kind: "error"; error?: unknown; response?: SaveConfigResponse; doc?: JsonObject; revision?: string };

/**
 * What a successful save says: its reload, or a warning when the Energy
 * dashboard sync after it failed. Every save path shows this, since every
 * save runs that sync.
 */
export function savedMessage(
    response: SaveConfigResponse,
    t: (key: string, values?: Record<string, string>) => string,
): StatusMessage {
    if (response.energySyncError) {
        return {
            kind: "warning",
            text: t("editor.messages.config_saved_energy_sync_failed", { error: response.energySyncError }),
        };
    }
    return {
        kind: "success",
        text: t(response.reloadStarted ? "editor.messages.config_saved_reload_started" : "editor.messages.config_saved"),
    };
}

/** The document and revision agreed with by one config editor or dialog. */
export class ConfigSession {
    private _revision: string | null = null;

    constructor(private readonly _hass: () => HomeAssistant | undefined) {}

    get revision(): string | null { return this._revision; }

    async load(): Promise<{ doc: JsonObject | undefined; revision: string }> {
        const hass = this._hass();
        if (!hass) throw new Error("Home Assistant unavailable");
        const response = await callHelman(hass, "helman/get_config", { include_revision: true });
        if (typeof response?.revision !== "string") {
            throw new Error("Configuration revision unavailable; reload after updating Helman");
        }
        this._revision = response.revision;
        return { doc: asJsonObject(response.config), revision: response.revision };
    }

    isStale(eventRevision: string | undefined): boolean {
        return eventRevision !== undefined && this._revision !== null && eventRevision !== this._revision;
    }

    /** `removeHouseModes` are the modes whose periods the user agreed to lose. */
    async save(doc: JsonObject, removeHouseModes: readonly string[] = []): Promise<SaveOutcome> {
        const hass = this._hass();
        if (!hass) return { kind: "error", error: new Error("Home Assistant unavailable") };
        try {
            const response = await callHelman(hass, "helman/save_config", {
                config: doc,
                ...(this._revision !== null ? { expected_revision: this._revision } : {}),
                ...(removeHouseModes.length ? { remove_house_modes: [...removeHouseModes] } : {}),
            });
            const stored = asJsonObject(response.config);
            if (response.conflict) {
                return stored && response.revision
                    ? { kind: "conflict", doc: stored, revision: response.revision, response }
                    : { kind: "error", response };
            }
            if (stored && response.revision) {
                this._revision = response.revision;
                return { kind: "saved", doc: stored, revision: response.revision, response };
            }
            if (response.validation?.valid === false) return { kind: "invalid", response };
            return { kind: "error", response };
        } catch (error) {
            return { kind: "error", error };
        }
    }
}
