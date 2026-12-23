import logging

from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers import config_validation as cv

from .const import (
    CONFIG_BRIDGE_RELEASE,
    DATA_CHANGED_KIND_CONFIG,
    DOMAIN,
    EVENT_DATA_CHANGED,
    MINIMUM_CONFIG_ENTRY_VERSION,
)
from .entity import remove_stale_devices
from .frontend import async_register_frontend, async_unregister_frontend
from .group_services import (
    async_register_group_services,
    async_update_group_service_schemas,
)
from .panel import async_register_panel
from .coordinator import HelmanCoordinator
from .storage import HelmanStorage, config_revision
from .websockets import async_register_websocket_commands

CONFIG_SCHEMA = cv.config_entry_only_config_schema(DOMAIN)
PLATFORMS = ["sensor", "select", "switch", "button"]
_LOGGER = logging.getLogger(__name__)


async def async_migrate_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Refuse a config entry older than ``MINIMUM_CONFIG_ENTRY_VERSION``.

    The registry renames that took a version 1 or 2 entry to version 3 are
    gone; the last release that runs them is ``CONFIG_BRIDGE_RELEASE``.
    Returning ``False`` makes Home Assistant mark the entry as a migration
    error.
    """
    if entry.version < MINIMUM_CONFIG_ENTRY_VERSION:
        _LOGGER.error(
            "Helman config entry version %s is older than %s, the oldest this "
            "release loads. Install Helman %s, start Home Assistant once so it "
            "upgrades the entry, then upgrade Helman again.",
            entry.version,
            MINIMUM_CONFIG_ENTRY_VERSION,
            CONFIG_BRIDGE_RELEASE,
        )
        return False
    return True


async def async_setup(hass: HomeAssistant, config: dict) -> bool:
    """Set up Helman Energy (called once per HASS lifetime)."""
    domain_data = hass.data.setdefault(DOMAIN, {})
    if "storage" not in domain_data:
        stor = HelmanStorage(hass)
        if not await stor.async_load():
            return False
        domain_data["storage"] = stor
    async_register_websocket_commands(hass)
    await async_register_group_services(hass)
    # Frontend first: it registers the Lovelace card resource, and the panel
    # hands its URL to the config editor.
    await async_register_frontend(hass)
    await async_register_panel(hass)
    return True


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Set up Helman Energy from a config entry."""
    domain_data = hass.data.setdefault(DOMAIN, {})

    stor = domain_data.get("storage")
    if stor is None:
        stor = HelmanStorage(hass)
        if not await stor.async_load():
            return False
        domain_data["storage"] = stor
    # Saving in the config editor reloads this entry, so the service pickers
    # pick up added or renamed groups here.
    async_update_group_service_schemas(hass)

    # Frontend first: it registers the Lovelace card resource, and the panel
    # hands its URL to the config editor.
    await async_register_frontend(hass)
    await async_register_panel(hass)
    coordinator = HelmanCoordinator(hass, stor, entry)
    await coordinator.async_setup()

    entry.runtime_data = coordinator

    try:
        await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    except Exception:
        await coordinator.async_unload()
        del entry.runtime_data
        raise
    # Removes the consumer devices a config change left without entities.
    remove_stale_devices(hass, entry)
    if hass.is_running:
        hass.bus.async_fire(EVENT_DATA_CHANGED, {"kind": DATA_CHANGED_KIND_CONFIG, "revision": config_revision(stor.config)})
    return True


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Unload a Helman Energy config entry."""
    devices = entry.runtime_data.house_mode_devices
    devices.async_stop_for_reload()
    unload_ok = await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
    if not unload_ok:
        devices.async_resume()
        return False

    # Home Assistant drops `entry.runtime_data` once this returns True.
    await entry.runtime_data.async_unload()
    await async_unregister_frontend(hass)
    hass.data[DOMAIN].pop(entry.entry_id, None)
    from .recorder_statistics_span import (
        clear_month_rows_cache,
        clear_oldest_state_probe_cache,
    )

    # The recorder's answers about where each entity's raw history begins are
    # cached for hours, so a reload -- which is how a changed configuration takes
    # effect -- would otherwise inherit them, along with a set of entity ids that
    # may no longer be the ones being asked about. The closed months' statistics
    # rows go with them, so a reload starts clean.
    clear_oldest_state_probe_cache(hass)
    clear_month_rows_cache(hass)
    return unload_ok
