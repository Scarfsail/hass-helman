import type { ReactiveController, ReactiveControllerHost } from "lit";

import type { HomeAssistant } from "../../../types/ha";
import { DataChangedController } from "../data/data-changed";
import { HistoryEngine } from "../data/history-engine";
import { LatestRequest } from "../data/latest-request";
import { getSharedHelmanStore } from "../data/store";
import type { TreeItem } from "../data/tree-item";
import { hydrateDeviceTree } from "../data/tree-item-hydrator";

/**
 * The saved config's devices as the backend resolved them, for a host editing
 * a draft: read once, and again after a save. A failed read is tried again on
 * the host's next update.
 */
export class SavedDeviceNodes implements ReactiveController {
    private _nodes: ReadonlyMap<string, TreeItem> = new Map();
    private readonly _request = new LatestRequest<object>();

    constructor(
        private readonly _host: ReactiveControllerHost,
        private readonly _hass: () => HomeAssistant | undefined,
    ) {
        _host.addController(this);
        new DataChangedController(_host, _hass, { kinds: ["config"] }, () => void this._load());
    }

    hostUpdate(): void {
        if (!this._request.pending && this._hass()) void this._load();
    }

    /** The device with this config id; none before the first read, or for one the tree does not list. */
    get(deviceId: string): TreeItem | undefined {
        return this._nodes.get(deviceId);
    }

    private async _load(): Promise<void> {
        const request = this._request.begin({})!;
        try {
            const payload = await getSharedHelmanStore(this._hass()!).getDeviceTree({ fresh: true });
            if (!this._request.isCurrent(request)) return;
            const items = HistoryEngine.walkTree(hydrateDeviceTree(payload, (key) => key));
            this._nodes = new Map(items.flatMap((item) => (item.deviceId ? [[item.deviceId, item] as const] : [])));
            this._host.requestUpdate();
        } catch (error) {
            console.error("Helman: failed to load the device tree", error);
            if (this._request.isCurrent(request)) this._request.reset();
        }
    }
}
