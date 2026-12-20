"""Helman's websocket commands.

Casing: a stored document -- the config, a device's stored usage record -- passes through verbatim, in the snake_case it is stored in; a computed response is camelCase. Known exceptions still in snake_case: `helman/get_history`'s `entity_history` and the inspector's house consumers (`energy_entity_id`, `switch_entity_id`, `metered_children`).
"""

from __future__ import annotations
import logging
from typing import TYPE_CHECKING
import voluptuous as vol
from homeassistant.components import websocket_api
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers import entity_registry as er
from homeassistant.components.websocket_api import async_register_command
from homeassistant.util import dt as dt_util
from .const import (
    CONFIG_DOCUMENT_VERSION,
    DOMAIN,
    EVENT_DATA_CHANGED,
)
from .automation.config import assign_missing_optimizer_ids
from .automation.spec import OPTIMIZER_SPECS
from .controllables.spec import appliance_controllable_kinds
from .config_defaults import CONFIG_FIELD_DEFAULTS
from .config_validation import ValidationReport, validate_config_document
from .consumption_forecast_builder import read_house_modes
from .device_reports.reports import REPORTS, ReportQuery
from .house_modes import HouseMode, HouseModesError
from .span_buckets import BUCKETS
from .entity_inspection import inspect_targets
from .node_details import NodeDetailContext, NodeDetailError, async_get_node_detail
from .ws_common import get_coordinator, loaded_coordinator, map_errors, validate_dates, validate_report_dates
from .solar_bias_correction.websocket import (
    ws_get_solar_bias_day_aggregates,
    ws_get_solar_bias_explainability,
    ws_get_solar_bias_inspector,
)
from .scheduling.schedule import ScheduleError, slot_from_dict
from .training.websocket import ws_get_training_status, ws_train_now
from .storage import HelmanStorage, config_revision
from .vendors import describe_vendors, resolve_vendor_config
from .controllables.energy_export import read_energy_dashboard_sync

if TYPE_CHECKING:
    from homeassistant.core import Event

_LOGGER = logging.getLogger(__name__)

SET_SCHEDULE_REQUEST_FIELDS = {
    vol.Required("type"): "helman/set_schedule",
    vol.Required("slots"): [dict],
}
SET_SCHEDULE_REQUEST_SCHEMA = vol.Schema(
    SET_SCHEDULE_REQUEST_FIELDS,
    extra=vol.PREVENT_EXTRA,
)
GET_FORECAST_REQUEST_FIELDS = {
    vol.Required("type"): "helman/get_forecast",
}


def _validate_controllable_id(value: object) -> str:
    """A schedule lane: the controllable's own id, ``inverter`` included."""
    if not isinstance(value, str) or not value:
        raise vol.Invalid("controllable_id must be a non-empty string")
    return value


def _validate_optimizer_id(value: object) -> str:
    """An optimizer instance id, as authored in the automation config."""
    if not isinstance(value, str) or not value:
        raise vol.Invalid("optimizer_id must be a non-empty string")
    return value


def _validate_group_index(value: object) -> int:
    """A condition group's position within its optimizer's ``conditions``."""
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise vol.Invalid("group_index must be a non-negative integer")
    return value


def _validate_optional_config_document(value: object) -> dict | None:
    """A config document, or ``None`` meaning "there is no saved one yet".

    Spelled out rather than written as ``vol.Any(dict, None)`` so the schema
    stays readable to the hand-rolled voluptuous stub some test modules install
    in place of the real package.
    """
    if value is None or isinstance(value, dict):
        return value
    raise vol.Invalid("saved_config must be a config document or null")


def async_register_websocket_commands(hass: HomeAssistant) -> None:
    async_register_command(hass, ws_get_config)
    async_register_command(hass, ws_preview_energy_import)
    async_register_command(hass, ws_preview_energy_export)
    async_register_command(hass, ws_apply_energy_export)
    async_register_command(hass, ws_validate_config)
    async_register_command(hass, ws_get_vendors)
    async_register_command(hass, ws_save_config)
    async_register_command(hass, ws_get_config_defaults)
    async_register_command(hass, ws_get_optimizer_schema)
    async_register_command(hass, ws_get_schedule)
    async_register_command(hass, ws_set_schedule)
    async_register_command(hass, ws_set_schedule_execution)
    async_register_command(hass, ws_get_house_modes)
    async_register_command(hass, ws_save_house_mode_period)
    async_register_command(hass, ws_delete_house_mode_period)
    async_register_command(hass, ws_retry_house_mode_devices)
    async_register_command(hass, ws_get_automation_coverage)
    async_register_command(hass, ws_get_entity_actual_history)
    async_register_command(hass, ws_get_appliances)
    async_register_command(hass, ws_get_appliance_projections)
    async_register_command(hass, ws_get_device_tree)
    async_register_command(hass, ws_get_forecast)
    async_register_command(hass, ws_get_device_stats)
    async_register_command(hass, ws_get_node_history)
    async_register_command(hass, ws_get_device_report)
    async_register_command(hass, ws_get_node_detail)
    async_register_command(hass, ws_get_solar_bias_inspector)
    async_register_command(hass, ws_get_solar_bias_explainability)
    async_register_command(hass, ws_get_solar_bias_day_aggregates)
    async_register_command(hass, ws_get_training_status)
    async_register_command(hass, ws_train_now)
    async_register_command(hass, ws_get_history)
    async_register_command(hass, ws_get_schedule_explanation)
    async_register_command(hass, ws_get_condition_trace)
    async_register_command(hass, ws_inspect_entities)
    async_register_command(hass, ws_subscribe_updates)


@websocket_api.websocket_command({
    vol.Required("type"): "helman/inspect_entities",
    vol.Required("config"): dict,
    vol.Optional("saved_config"): _validate_optional_config_document,
    vol.Required("targets"): [dict],
})
@websocket_api.require_admin
@callback
def ws_inspect_entities(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    """What the entities picked in an editor draft currently read.

    The request names **paths, not entities**: it carries the draft config
    document and a list of config paths into it, and the backend resolves the
    entity id and every setting that qualifies it from that document. That is
    deliberate — "which settings matter for this path" is knowledge that has to
    stay in :mod:`.entity_inspection` rather than being split across the
    websocket boundary into the editor's TypeScript. See that package's
    docstring for the whole argument.

    The answer is a list of localizable facts per target, which the editor
    renders in order and does not interpret. ``saved`` is non-``null`` only
    when the stored document would read differently, which is a question only
    the evaluator can answer — so both documents are sent and the comparison
    happens here.

    Polled roughly every two seconds while the editor is open, so it never
    raises on a target it dislikes: an unknown entity, a non-numeric state or a
    path with no evaluator is a ``status`` on that row, not an error on the
    call.
    """

    # Read through the hardware profiles, so a slot a profile fills reads the
    # entity it resolves to rather than "not configured".
    saved = msg.get("saved_config")
    connection.send_result(
        msg["id"],
        {
            "results": inspect_targets(
                hass,
                resolve_vendor_config(hass, msg["config"])[0],
                msg["targets"],
                saved_config=(
                    None if saved is None else resolve_vendor_config(hass, saved)[0]
                ),
            )
        },
    )


@websocket_api.websocket_command({
    vol.Required("type"): "helman/get_schedule_explanation",
    vol.Required("controllable_id"): _validate_controllable_id,
    vol.Required("date"): str,
})
@websocket_api.require_admin
@callback
def ws_get_schedule_explanation(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    """Why every slot of one schedule lane looks the way it does, on one date.

    Keyed by the lane the user clicked — the controllable's own id — not by
    optimizer: the inverter lane is written by three optimizer kinds, so one
    lane click has no single optimizer to ask. The result carries every
    optimizer that touched the target, in pipeline order.

    ``None`` when nothing is recorded for that lane and date — before the first
    run, for a lane no optimizer targets, or for a date outside what the
    accumulated record still covers.
    """
    if not validate_dates(connection, msg, msg.get("date")):
        return
    coordinator = get_coordinator(hass, connection, msg)
    if coordinator is None:
        return

    connection.send_result(
        msg["id"],
        coordinator.get_schedule_explanation(
            controllable_id=msg["controllable_id"],
            date=msg["date"],
        ),
    )


@websocket_api.websocket_command({
    vol.Required("type"): "helman/get_condition_trace",
    vol.Required("optimizer_id"): _validate_optimizer_id,
    vol.Required("group_index"): _validate_group_index,
})
@websocket_api.require_admin
@callback
def ws_get_condition_trace(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    """The last evaluation of one condition group's ``custom`` conditions.

    Home Assistant's own condition trace, over the group's ``custom`` list and
    carrying the config it ran, so the caller can draw it with HA's trace
    components instead of a second way to render a condition tree.

    Only the newest evaluation is kept while the explanation record accumulates
    across runs, so the payload's ``runAt`` can be later than the plan row the
    reader clicked — which is why it travels with the trace.

    ``None`` before the first run, for a group with no ``custom`` conditions,
    and for a group that no longer exists.
    """
    coordinator = get_coordinator(hass, connection, msg)
    if coordinator is None:
        return

    connection.send_result(
        msg["id"],
        coordinator.get_condition_trace(
            optimizer_id=msg["optimizer_id"],
            group_index=msg["group_index"],
        ),
    )


@websocket_api.websocket_command({
    vol.Required("type"): "helman/get_config",
    vol.Optional("include_revision", default=False): bool,
})
@websocket_api.require_admin
@callback
def ws_get_config(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    stor: HelmanStorage | None = hass.data.get(DOMAIN, {}).get("storage")
    if not stor:
        connection.send_error(msg["id"], "not_loaded", "Helman storage not available")
        return
    result = (
        {"config": stor.config, "revision": config_revision(stor.config)}
        if msg.get("include_revision", False)
        else stor.config
    )
    connection.send_result(msg["id"], result)


@websocket_api.websocket_command({
    vol.Required("type"): "helman/get_config_defaults",
})
@websocket_api.require_admin
@callback
def ws_get_config_defaults(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    """Serve what an unset optional config field is worth at runtime.

    Same reason as the optimizer schema: the defaults are declared once, in
    `const.py`, and applied by the readers. A parallel table in TypeScript
    would drift, and a hint that disagrees with the backend is worse than no
    hint at all — so the editor asks for them instead of knowing them.
    """
    connection.send_result(msg["id"], dict(CONFIG_FIELD_DEFAULTS))


@websocket_api.websocket_command({
    vol.Required("type"): "helman/get_optimizer_schema",
})
@websocket_api.require_admin
@callback
def ws_get_optimizer_schema(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    """Serve the optimizer config schema the visual editor renders from.

    The schema is defined once, in Python, and read by both the config reader
    and the editor. Hand-maintaining a parallel TypeScript schema guarantees
    drift between what the editor lets you build and what the reader accepts —
    which is exactly how the editor came to render a `hold_action` field no
    Python code has ever read.
    """
    connection.send_result(
        msg["id"],
        {
            "version": CONFIG_DOCUMENT_VERSION,
            "kinds": [spec.to_dict() for spec in OPTIMIZER_SPECS.values()],
            # Document-level rather than per-kind: this is "which controllables
            # are appliances", which the `requires_appliance` picker filters by
            # and `_validate_requires_appliance` enforces. Served from the one
            # declaration so the picker cannot offer what validation rejects.
            "applianceKinds": sorted(appliance_controllable_kinds()),
        },
    )


@websocket_api.websocket_command({
    vol.Required("type"): "helman/preview_energy_import",
    vol.Required("config"): dict,
})
@websocket_api.require_admin
@websocket_api.async_response
async def ws_preview_energy_import(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict
) -> None:
    from homeassistant.components.energy import data as energy_data
    from .controllables.import_preview import preview_energy_import

    manager = await energy_data.async_get_manager(hass)
    registry = er.async_get(hass)

    def is_helman_entity(entity_id: str) -> bool:
        entry = registry.async_get(entity_id)
        return entry is not None and entry.platform == DOMAIN

    connection.send_result(
        msg["id"],
        preview_energy_import(
            msg["config"],
            manager.data,
            resolve=lambda config: resolve_vendor_config(hass, config)[0],
            is_helman_entity=is_helman_entity,
        ),
    )


@websocket_api.websocket_command({
    vol.Required("type"): "helman/preview_energy_export",
})
@websocket_api.require_admin
@websocket_api.async_response
async def ws_preview_energy_export(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict
) -> None:
    """What exporting the saved devices would change in Energy's device list."""
    from .controllables.energy_export import async_preview_energy_export

    stor: HelmanStorage | None = hass.data.get(DOMAIN, {}).get("storage")
    if not stor:
        connection.send_error(msg["id"], "not_loaded", "Helman storage not available")
        return
    connection.send_result(msg["id"], await async_preview_energy_export(hass, stor))


@websocket_api.websocket_command({
    vol.Required("type"): "helman/apply_energy_export",
    vol.Required("fingerprint"): str,
})
@websocket_api.require_admin
@websocket_api.async_response
async def ws_apply_energy_export(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict
) -> None:
    """Write the previewed export, refused when Energy or Helman moved since."""
    from .controllables.energy_export import async_export_to_energy

    stor: HelmanStorage | None = hass.data.get(DOMAIN, {}).get("storage")
    if not stor:
        connection.send_error(msg["id"], "not_loaded", "Helman storage not available")
        return
    result = await async_export_to_energy(hass, stor, fingerprint=msg["fingerprint"])
    if result.outcome == "stale":
        connection.send_error(
            msg["id"],
            "stale_preview",
            "Energy or Helman's devices changed since the preview; preview again",
        )
        return
    connection.send_result(msg["id"], {"written": result.outcome == "written"})


@websocket_api.websocket_command({
    vol.Required("type"): "helman/validate_config",
    vol.Required("config"): dict,
    vol.Optional("remove_house_modes"): [str],
})
@websocket_api.require_admin
@callback
def ws_validate_config(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    config = assign_missing_optimizer_ids(msg["config"])
    connection.send_result(
        msg["id"],
        _validate_with_vendors(hass, config, msg.get("remove_house_modes", []))[1].to_dict(),
    )


def _validate_with_vendors(
    hass: HomeAssistant, config: dict, remove_house_modes: list[str]
) -> tuple[dict, ValidationReport]:
    """Validate ``config`` as it will run: with its hardware profiles applied.

    The profiles fill the entity slots they own, so the completeness checks
    have to see the filled document; the resolver's own findings join the
    report beside them. ``remove_house_modes`` are the modes whose periods the
    user agreed to lose.
    """
    resolved, issues = resolve_vendor_config(hass, config)
    report = validate_config_document(resolved)
    for issue in issues:
        add = report.add_error if issue.error else report.add_warning
        add(
            section=issue.section,
            path=issue.path,
            code=issue.code,
            message=issue.message,
        )
    if report.valid:
        _refuse_removing_used_house_modes(hass, resolved, report, remove_house_modes)
    return resolved, report


def _dropped_house_modes(stored: dict, config: dict) -> dict[str, HouseMode]:
    """Compare with storage, since the coordinator may still be reloading."""
    kept = read_house_modes(config)
    return {id: mode for id, mode in read_house_modes(stored).items() if id not in kept}


def _refuse_removing_used_house_modes(
    hass: HomeAssistant, config: dict, report: ValidationReport, confirmed: list[str]
) -> None:
    """A house mode that still has periods goes only once that was confirmed."""
    coordinator = loaded_coordinator(hass)
    if coordinator is None:
        return
    stor: HelmanStorage = hass.data[DOMAIN]["storage"]
    for id, mode in _dropped_house_modes(stor.config, config).items():
        if id not in confirmed and any(
            period.mode == id for period in coordinator.house_modes.timeline.periods
        ):
            report.add_error(
                section="energy_nodes",
                path="energy_nodes.house.modes",
                code="house_mode_in_use",
                message=(
                    f"The house mode '{mode.name or id}' still has periods; delete it "
                    "in Energy nodes → House, or its periods in the House detail first"
                ),
            )


@websocket_api.websocket_command({
    vol.Required("type"): "helman/get_vendors",
    vol.Required("config"): dict,
})
@websocket_api.require_admin
@callback
def ws_get_vendors(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    """The hardware profiles, and what each one owns in the editor's draft."""
    connection.send_result(msg["id"], describe_vendors(hass, msg["config"]))


@websocket_api.websocket_command({
    vol.Required("type"): "helman/save_config",
    vol.Required("config"): dict,
    vol.Optional("expected_revision"): str,
    vol.Optional("remove_house_modes"): [str],
})
@websocket_api.require_admin
@websocket_api.async_response
async def ws_save_config(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    domain_data = hass.data.get(DOMAIN, {})
    stor: HelmanStorage | None = domain_data.get("storage")
    if not stor:
        connection.send_error(msg["id"], "not_loaded", "Helman storage not available")
        return

    async with stor.config_save_lock:
        validation = await _async_store_config(hass, connection, msg, stor)
        if validation is None:
            return
        stored = {"config": stor.config, "revision": config_revision(stor.config)}

    if not hass.config_entries.async_entries(DOMAIN):
        connection.send_result(msg["id"], {
            "success": False, "validation": validation.to_dict(),
            "reloadStarted": False, "reloadSucceeded": False,
            "reloadError": "Helman entry not available", **stored,
        })
        return

    reload_succeeded, reload_error = await _async_reload_entry(hass)

    energy_synced, energy_sync_error = False, None
    if reload_succeeded and read_energy_dashboard_sync(stored["config"]):
        energy_synced, energy_sync_error = await _async_sync_energy(
            hass, stor, stored["revision"]
        )

    connection.send_result(
        msg["id"],
        {
            "success": reload_succeeded,
            "validation": validation.to_dict(),
            "reloadStarted": True,
            "reloadSucceeded": reload_succeeded,
            "reloadError": reload_error,
            "energySynced": energy_synced,
            "energySyncError": energy_sync_error,
            **stored,
        },
    )


async def _async_reload_entry(hass: HomeAssistant) -> tuple[bool, str | None]:
    """Reload the Helman entry: ``(reloadSucceeded, reloadError)``."""
    [entry, *_] = hass.config_entries.async_entries(DOMAIN)
    try:
        return await hass.config_entries.async_reload(entry.entry_id), None
    except Exception as err:  # noqa: BLE001 - reported to the editor
        return False, str(err)


async def _async_store_config(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
    stor: HelmanStorage,
) -> ValidationReport | None:
    """Check and store one Save's config; None once a refusal has been answered.

    The periods of the house modes it drops go first, so that no stored period
    ever outlives its mode.
    """
    if "expected_revision" in msg and msg["expected_revision"] != config_revision(stor.config):
        connection.send_result(msg["id"], {
            "success": False,
            "conflict": True,
            "config": stor.config,
            "revision": config_revision(stor.config),
        })
        return None

    # Stamp the version before validating, so a YAML round-trip through the
    # editor can never drop it — a document that lost `config_version` reads as
    # version 1 and would be refused on the next start. An optimizer authored without an id gets a
    # generated one here, so the stored document always carries it.
    config = {
        **assign_missing_optimizer_ids(msg["config"]),
        "config_version": CONFIG_DOCUMENT_VERSION,
    }

    confirmed = msg.get("remove_house_modes", [])
    resolved, validation = _validate_with_vendors(hass, config, confirmed)
    if not validation.valid:
        connection.send_result(
            msg["id"],
            {
                "success": False,
                "validation": validation.to_dict(),
                "reloadStarted": False,
            },
        )
        return None

    dropped = _dropped_house_modes(stor.config, config)
    periods_removed = False
    coordinator = loaded_coordinator(hass)
    stopped = coordinator is not None and coordinator.house_mode_devices.async_stop_for_reload()
    if dropped:
        if coordinator is None:
            connection.send_error(
                msg["id"], "not_loaded", "Helman is not running, so no house mode can be deleted"
            )
            return None
        try:
            periods_removed = await coordinator.house_modes.async_remove_modes(
                dropped, confirmed=confirmed
            )
        except HouseModesError as err:
            if stopped:
                coordinator.house_mode_devices.async_resume()
            map_errors(connection, msg, err)
            return None
        except Exception:
            if stopped:
                coordinator.house_mode_devices.async_resume()
            _LOGGER.exception("Deleting the periods of removed house modes failed")
            connection.send_error(
                msg["id"],
                "house_mode_periods_not_removed",
                "The periods of the deleted house modes could not be removed; nothing was saved",
            )
            return None

    try:
        await stor.async_save(config, validation_config=resolved)
    except Exception:
        _LOGGER.exception("Storing the Helman config failed")
        if dropped:
            # The period list refuses edits by now; a reload opens it again.
            await _async_reload_entry(hass)
        elif stopped:
            coordinator.house_mode_devices.async_resume()
        if periods_removed:
            connection.send_error(
                msg["id"],
                "config_not_stored_periods_removed",
                "The config could not be stored, but the periods of the deleted "
                "house modes are already gone",
            )
        else:
            connection.send_error(
                msg["id"], "config_not_stored", "The config could not be stored"
            )
        return None
    return validation


async def _async_sync_energy(
    hass: HomeAssistant, stor: HelmanStorage, revision: str
) -> tuple[bool, str | None]:
    """Export one Save's devices to Energy: ``(energySynced, energySyncError)``.

    Never raises: a sync failure must not fail the Save it follows. A later
    Save having replaced this one's config is not an error; that Save syncs.
    """
    from .controllables.energy_export import async_export_to_energy

    try:
        result = await async_export_to_energy(
            hass, stor, revision=revision, skip_on_resolution_issues=True
        )
    except Exception as err:  # noqa: BLE001 - reported, never fails the Save
        _LOGGER.exception("Energy dashboard sync failed")
        return False, (
            f"Energy dashboard sync failed and may be partially applied: {err}"
        )
    if result.outcome == "held_back":
        return False, (
            "Energy dashboard not synced while a hardware profile does not "
            f"fully resolve: {result.detail}"
        )
    return result.outcome in ("written", "unchanged"), None


@websocket_api.websocket_command({
    vol.Required("type"): "helman/get_schedule",
})
@websocket_api.async_response
async def ws_get_schedule(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    coordinator = get_coordinator(hass, connection, msg)
    if coordinator is None:
        return

    try:
        schedule = await coordinator.schedule.get()
    except ScheduleError as err:
        map_errors(connection, msg, err)
        return

    connection.send_result(msg["id"], schedule)


@websocket_api.websocket_command(SET_SCHEDULE_REQUEST_FIELDS)
@websocket_api.async_response
async def ws_set_schedule(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    coordinator = get_coordinator(hass, connection, msg)
    if coordinator is None:
        return

    try:
        schedule = await coordinator.set_schedule(
            slots=[slot_from_dict(slot) for slot in msg["slots"]],
            set_by="user",
        )
    except ScheduleError as err:
        map_errors(connection, msg, err)
        return

    connection.send_result(msg["id"], schedule)


@websocket_api.websocket_command({
    vol.Required("type"): "helman/get_appliances",
})
@websocket_api.async_response
async def ws_get_appliances(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    coordinator = get_coordinator(hass, connection, msg)
    if coordinator is None:
        return

    connection.send_result(msg["id"], await coordinator.get_appliances())


@websocket_api.websocket_command({
    vol.Required("type"): "helman/get_appliance_projections",
})
@websocket_api.async_response
async def ws_get_appliance_projections(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    coordinator = get_coordinator(hass, connection, msg)
    if coordinator is None:
        return

    connection.send_result(msg["id"], await coordinator.get_appliance_projections())


@websocket_api.websocket_command({
    vol.Required("type"): "helman/set_schedule_execution",
    vol.Required("enabled"): bool,
})
@websocket_api.async_response
async def ws_set_schedule_execution(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    coordinator = get_coordinator(hass, connection, msg)
    if coordinator is None:
        return

    try:
        schedule = await coordinator.set_schedule_execution(enabled=msg["enabled"])
    except ScheduleError as err:
        map_errors(connection, msg, err)
        return

    connection.send_result(msg["id"], schedule)


@websocket_api.websocket_command({
    vol.Required("type"): "helman/get_house_modes",
})
@callback
def ws_get_house_modes(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    """The house modes with what each has learned, and every period."""
    coordinator = get_coordinator(hass, connection, msg)
    if coordinator is None:
        return

    connection.send_result(msg["id"], coordinator.get_house_modes())


@websocket_api.websocket_command({
    vol.Required("type"): "helman/save_house_mode_period",
    vol.Optional("period_id"): str,
    vol.Required("mode"): str,
    vol.Required("start"): str,
    vol.Optional("end"): str,
})
@websocket_api.async_response
async def ws_save_house_mode_period(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    """Add a house mode period, or edit the one ``period_id`` names.

    Not admin-gated, like the schedule. Times are wall-clock in Home Assistant's
    time zone. "keep" preserves a stored endpoint on edits. Omitting ``end``
    leaves the period open. An overlap is a normal
    result that carries the period in the way.
    """
    coordinator = get_coordinator(hass, connection, msg)
    if coordinator is None:
        return

    if msg["mode"] not in read_house_modes(coordinator.config):
        connection.send_error(
            msg["id"], "unknown_mode", f"Unknown house mode '{msg['mode']}'"
        )
        return
    try:
        conflict = await coordinator.house_modes.async_save_period(
            mode=msg["mode"],
            start=msg["start"],
            end=msg.get("end"),
            period_id=msg.get("period_id"),
        )
    except HouseModesError as err:
        map_errors(connection, msg, err)
        return

    connection.send_result(
        msg["id"],
        {"success": True}
        if conflict is None
        else {"success": False, "conflict": conflict.to_local_dict()},
    )


@websocket_api.websocket_command({
    vol.Required("type"): "helman/delete_house_mode_period",
    vol.Required("period_id"): str,
})
@websocket_api.async_response
async def ws_delete_house_mode_period(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    coordinator = get_coordinator(hass, connection, msg)
    if coordinator is None:
        return

    try:
        await coordinator.house_modes.async_delete_period(msg["period_id"])
    except HouseModesError as err:
        map_errors(connection, msg, err)
        return

    connection.send_result(msg["id"], {"success": True})


@websocket_api.websocket_command({
    vol.Required("type"): "helman/retry_house_mode_devices",
})
@callback
def ws_retry_house_mode_devices(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    """Try the devices that did not follow the house mode again.

    Not admin-gated, like the mode's periods.
    """
    coordinator = get_coordinator(hass, connection, msg)
    if coordinator is None:
        return

    coordinator.house_mode_devices.async_retry()
    connection.send_result(msg["id"], {"success": True})


@websocket_api.websocket_command({
    vol.Required("type"): "helman/get_automation_coverage",
})
@callback
def ws_get_automation_coverage(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    """Which automations drive each controllable, for the schedule badges.

    Not admin-gated, unlike the config it is read from: it names optimizer ids
    and whether they run, which every viewer of the schedule band may see.
    """
    coordinator = get_coordinator(hass, connection, msg)
    if coordinator is None:
        return

    connection.send_result(msg["id"], coordinator.get_automation_coverage())


@websocket_api.websocket_command({
    vol.Required("type"): "helman/get_entity_actual_history",
})
@websocket_api.async_response
async def ws_get_entity_actual_history(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    """Report what each controllable entity actually did earlier today.

    The schedule keeps no record of elapsed slots, so the card cannot draw the
    morning from it. This reads the recorder instead, which also answers the
    better question: not what was planned, but what really ran.
    """
    coordinator = get_coordinator(hass, connection, msg)
    if coordinator is None:
        return

    connection.send_result(
        msg["id"], {"entities": await coordinator.async_get_entity_actual_history()}
    )


@websocket_api.websocket_command({
    vol.Required("type"): "helman/get_device_tree",
})
@websocket_api.async_response
async def ws_get_device_tree(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    coordinator = get_coordinator(hass, connection, msg)
    if coordinator is None:
        return
    tree = await coordinator.get_device_tree()
    connection.send_result(msg["id"], tree)


@websocket_api.websocket_command({
    vol.Required("type"): "helman/get_history",
})
@callback
def ws_get_history(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    coordinator = get_coordinator(hass, connection, msg)
    if coordinator is None:
        return
    connection.send_result(msg["id"], coordinator.live.get_history())


@websocket_api.websocket_command({
    vol.Required("type"): "helman/get_device_stats",
    vol.Required("device_key"): str,
})
@callback
def ws_get_device_stats(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    """One device's learned usage record, or ``null`` when it has none.

    Not admin-gated: it carries only numbers, keyed by an id the card already
    has, the same exposure as ``helman/get_forecast``. The device detail is
    open to every user, and ``helman/training/status`` is not.
    """
    coordinator = get_coordinator(hass, connection, msg)
    if coordinator is None:
        return
    connection.send_result(msg["id"], coordinator.get_device_stats(msg["device_key"]))


@websocket_api.websocket_command({
    vol.Required("type"): "helman/get_node_history",
    vol.Required("node_id"): str,
    vol.Optional("start_date"): str,
    vol.Optional("end_date"): str,
})
@websocket_api.async_response
async def ws_get_node_history(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    """One house-subtree node's energy and money over a period, or why there is none.

    Not admin-gated: it carries only numbers, keyed by an id the card already
    has, the same exposure as ``helman/get_device_stats``.
    """
    dates = validate_report_dates(hass, connection, msg, optional=True)
    if dates is None:
        return
    start_date, end_date = dates

    coordinator = get_coordinator(hass, connection, msg)
    if coordinator is None:
        return
    try:
        payload = await coordinator.async_node_history(
            msg["node_id"],
            ReportQuery(start_date=start_date, end_date=end_date),
        )
    except Exception:
        _LOGGER.exception("Unexpected node history failure")
        connection.send_error(msg["id"], "internal_error", "Unexpected node history failure")
        return
    connection.send_result(msg["id"], payload)


@websocket_api.websocket_command({
    vol.Required("type"): "helman/device_report",
    vol.Required("report"): vol.In(REPORTS),
    vol.Required("start_date"): str,
    vol.Required("end_date"): str,
    vol.Optional("granularity", default="day"): vol.In(BUCKETS),
})
@websocket_api.async_response
async def ws_get_device_report(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    """One device report over a period of local dates, both inclusive.

    One command for every report: ``report`` names a registry entry. An
    ``end_date`` past today, in Home Assistant's time zone, is clamped to today
    rather than rejected, as the inspector's span read does. A period over
    :data:`~.device_reports.reports.MAX_REPORT_DAYS` days, or one that starts
    after it ends, is ``invalid_date``. ``granularity`` (``day``, ``week`` or
    ``month``) is read only by a report bucketed by it.

    Not admin-gated: it carries only numbers, the same exposure as
    ``helman/get_device_stats``.
    """
    dates = validate_report_dates(hass, connection, msg)
    if dates is None:
        return
    start_date, end_date = dates

    coordinator = get_coordinator(hass, connection, msg)
    if coordinator is None:
        return
    try:
        payload = await coordinator.async_device_report(
            msg["report"],
            ReportQuery(
                start_date=start_date, end_date=end_date, granularity=msg["granularity"]
            ),
        )
    except Exception:
        _LOGGER.exception("Unexpected device report failure")
        connection.send_error(msg["id"], "internal_error", "Unexpected device report failure")
        return
    connection.send_result(msg["id"], payload)


@websocket_api.websocket_command({
    vol.Required("type"): "helman/get_node_detail",
    vol.Required("node"): str,
    vol.Optional("device_id"): str,
    vol.Optional("section"): str,
})
@websocket_api.async_response
async def ws_get_node_detail(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    """One node detail's overview, or one of its history sections.

    The node registry (:mod:`.node_details`) validates the node, the device and
    the section; a refused request is a websocket error with its code. Not
    admin-gated: it carries entity ids and numbers the card already shows, the
    same exposure as ``helman/get_appliances``.
    """
    coordinator = get_coordinator(hass, connection, msg)
    if coordinator is None:
        return
    try:
        payload = await async_get_node_detail(
            hass,
            NodeDetailContext(
                config=coordinator.config,
                telemetry=coordinator.live.vendor_telemetry,
                device_report=coordinator.async_device_report,
                house_profile=coordinator.training.served_house_profile,
                day_aggregates=(
                    (lambda day: inspector.async_get_span_aggregates(day, day))
                    if (inspector := getattr(coordinator, "solar_inspector", None)) is not None
                    else None
                ),
                ev_history=getattr(coordinator, "async_ev_history", None),
            ),
            node=msg["node"],
            device_id=msg.get("device_id"),
            section=msg.get("section"),
            now=dt_util.now(),
        )
    except NodeDetailError as err:
        map_errors(connection, msg, err)
        return
    except Exception:
        _LOGGER.exception("Unexpected node detail failure")
        connection.send_error(msg["id"], "internal_error", "Unexpected node detail failure")
        return
    connection.send_result(msg["id"], payload)


@websocket_api.websocket_command(GET_FORECAST_REQUEST_FIELDS)
@websocket_api.async_response
async def ws_get_forecast(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    coordinator = get_coordinator(hass, connection, msg)
    if coordinator is None:
        return

    forecast = await coordinator.get_forecast()
    connection.send_result(msg["id"], forecast)




@websocket_api.websocket_command({
    vol.Required("type"): "helman/subscribe_updates",
})
@callback
def ws_subscribe_updates(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    """The feed a card listens on to learn that its data has been rewritten.

    The integration announces every rewrite as one coarse ``helman_data_changed``
    on the event bus, but a client cannot subscribe to that bus directly:
    ``subscribe_events`` refuses any event outside Home Assistant's fixed
    ``SUBSCRIBE_ALLOWLIST`` to a non-admin user, and a custom integration's event
    can never be in that set. A household member with a normal account would get
    an error in the log and cards that never refresh on their own.

    So the subscription is a command of our own instead, where the permission
    rule is ours to make, and there is no admin check here. What it discloses is
    one kind per rewrite: a non-admin learns that *something* moved, including a
    ``config`` whose contents ``helman/get_config`` would still refuse them. The
    payload is the event's data unchanged -- one ``kind`` and, for ``config``,
    a content hash; no config or plan is disclosed --
    and the client does its own batching.
    """

    @callback
    def _forward(event: Event) -> None:
        connection.send_message(
            websocket_api.event_message(msg["id"], dict(event.data))
        )

    connection.subscriptions[msg["id"]] = hass.bus.async_listen(
        EVENT_DATA_CHANGED, _forward
    )
    connection.send_result(msg["id"])
