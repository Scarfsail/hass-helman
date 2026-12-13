"""Admin checks precede registry and Energy reads; preview never persists.

The Energy export, manual and on Save, through the real handlers.
"""

from homeassistant.exceptions import Unauthorized

import asyncio
import pytest
from contextlib import contextmanager
from types import SimpleNamespace as NS
from unittest.mock import AsyncMock, Mock, patch

from _fakes import (
    FakeConfigEntries,
    FakeConfigEntry,
    FakeConnection,
    FakeHass,
    FakeState,
    FakeStorage,
    _ac_breaker,
    _study_breaker,
)
from custom_components.helman.const import CONFIG_DOCUMENT_VERSION, DOMAIN
from custom_components.helman.websockets import (
    ws_apply_energy_export,
    ws_preview_energy_export,
    ws_preview_energy_import,
    ws_save_config,
    ws_suggest_device_entities,
)
from test_vendors import (
    CHARGER_DEVICE_ID,
    CHARGER_ENTRY_ID,
    charger,
    charger_entry,
    charger_rows,
    config_entry,
    registry,
    registry_entry,
    solax_document,
    solax_registry,
)

preview_export = ws_preview_energy_export.__wrapped__.__wrapped__
apply_export = ws_apply_energy_export.__wrapped__.__wrapped__
preview_import = ws_preview_energy_import.__wrapped__.__wrapped__
save_config = ws_save_config.__wrapped__.__wrapped__

SOLAR = {"type": "solar", "stat_energy_from": "sensor.pv_energy"}
CHARGER_METER = "sensor.solax_ev_charger_charge_added_total"
AC_SHARE_UNIQUE_ID = "helman-entry_share_energy_ac-0"


def connection(admin):
    return NS(user=NS(is_admin=admin), send_result=Mock(), send_error=Mock())


class FakeEnergyManager:
    """Energy's preferences: ``async_update`` replaces only the keys it is
    given, as Home Assistant's does, before awaiting listeners (``error``)."""

    def __init__(self, data=None, *, error=None):
        self.data = data
        self.updates = []
        self.error = error

    async def async_update(self, update):
        self.updates.append(update)
        self.data = {**(self.data or {"energy_sources": []}), **update}
        if self.error is not None:
            raise self.error


@contextmanager
def energy(manager):
    with patch(
        "homeassistant.components.energy.data.async_get_manager",
        new_callable=AsyncMock,
        return_value=manager,
    ) as get_manager:
        yield get_manager


def make_hass(config):
    hass = FakeHass(
        {
            "sensor.jistic_klimatizace_power": FakeState(
                "0", attributes={"friendly_name": "Klimatizace"}
            )
        }
    )
    hass.data[DOMAIN] = {"storage": FakeStorage(config=config)}
    hass.config_entries = FakeConfigEntries([FakeConfigEntry(), charger_entry()])
    return hass


def devices(*consumers, sync=None):
    section = {"consumers": list(consumers)}
    if sync is not None:
        section["energy_dashboard_sync"] = sync
    return {"config_version": CONFIG_DOCUMENT_VERSION, "devices": section}


def run(hass, *calls, entries=None):
    """Each ``(handler, msg)`` in turn, under the charger's registry; the connections."""
    connections = []

    async def go():
        for handler, msg in calls:
            conn = FakeConnection()
            conn.user = NS(is_admin=True)
            connections.append(conn)
            await handler(hass, conn, msg)

    with registry(
        charger_rows() if entries is None else entries,
        {CHARGER_DEVICE_ID: [CHARGER_ENTRY_ID]},
    ):
        asyncio.run(go())
    return connections


def result(conn):
    assert conn.errors == []
    return conn.results[0][1]


def save(config):
    return (save_config, {"id": 1, "type": "helman/save_config", "config": config})


def test_non_admin_suggestions_never_read_registry():
    conn = connection(False)
    with patch(
        "custom_components.helman.controllables.suggestions.suggest_entities"
    ) as helper, pytest.raises(Unauthorized):
        ws_suggest_device_entities(
            NS(), conn, {"id": 1, "anchor_entity_ids": ["sensor.energy"], "config": {}}
        )
    helper.assert_not_called()
    conn.send_result.assert_not_called()


@pytest.mark.parametrize(
    ("handler", "msg"),
    [
        (ws_preview_energy_import, {"id": 1, "config": {}}),
        (ws_preview_energy_export, {"id": 1}),
        (ws_apply_energy_export, {"id": 1, "fingerprint": "x"}),
    ],
)
def test_non_admin_never_reads_energy(handler, msg):
    conn = connection(False)
    with energy(FakeEnergyManager()) as get_manager, pytest.raises(Unauthorized):
        handler(NS(), conn, msg)
    get_manager.assert_not_awaited()
    conn.send_result.assert_not_called()


def test_preview_uses_editor_draft_and_current_energy_without_saving():
    config = devices({"id": "draft", "consumption": {"energy_entity_id": "sensor.draft"}})
    hass = make_hass({})
    manager = FakeEnergyManager({"device_consumption": [{"stat_consumption": "sensor.new"}]})
    with energy(manager):
        [conn] = run(hass, (preview_import, {"id": 1, "config": config}))
    preview = result(conn)
    assert [device["id"] for device in preview["devices"]] == ["draft", "new"]
    assert preview["validation"]["valid"]
    assert len(config["devices"]["consumers"]) == 1
    assert hass.data[DOMAIN]["storage"].config == {}


def test_preview_then_apply_writes_only_the_device_list():
    hass = make_hass(devices(_ac_breaker(), _study_breaker()))
    pool = {"stat_consumption": "sensor.pool_energy"}
    manager = FakeEnergyManager({"energy_sources": [SOLAR], "device_consumption": [pool]})
    with energy(manager):
        [previewed] = run(hass, (preview_export, {"id": 1}))
        preview = result(previewed)
        [applied] = run(hass, (apply_export, {"id": 2, "fingerprint": preview["fingerprint"]}))

    assert preview["removed"] == [pool]
    assert len(preview["added"]) == len(preview["rows"]) == 8
    assert result(applied) == {"written": True}
    assert manager.updates == [{"device_consumption": preview["rows"]}]
    assert manager.data["energy_sources"] == [SOLAR]


@pytest.mark.parametrize("moved", ["energy", "helman"])
def test_apply_refuses_a_stale_preview(moved):
    hass = make_hass(devices(_ac_breaker()))
    manager = FakeEnergyManager({"device_consumption": []})
    with energy(manager):
        [previewed] = run(hass, (preview_export, {"id": 1}))
        if moved == "energy":
            manager.data = {"device_consumption": [{"stat_consumption": "sensor.pool"}]}
        else:
            hass.data[DOMAIN]["storage"].config = devices(_study_breaker())
        [applied] = run(
            hass, (apply_export, {"id": 2, "fingerprint": result(previewed)["fingerprint"]})
        )

    assert [code for _id, code, _message in applied.errors] == ["stale_preview"]
    assert manager.updates == []


def test_unconfigured_energy_exports_into_fresh_preferences():
    hass = make_hass(devices(_ac_breaker()))
    manager = FakeEnergyManager(None)
    with energy(manager):
        [previewed] = run(hass, (preview_export, {"id": 1}))
        preview = result(previewed)
        run(hass, (apply_export, {"id": 2, "fingerprint": preview["fingerprint"]}))

    assert preview["added"] == preview["rows"]
    assert manager.data["device_consumption"] == preview["rows"]


def test_an_exported_profile_charger_imports_back_as_itself():
    config = devices(charger())
    hass = make_hass(config)
    manager = FakeEnergyManager({"device_consumption": []})
    with energy(manager):
        [previewed] = run(hass, (preview_export, {"id": 1}))
        preview = result(previewed)
        _, imported = run(
            hass,
            (apply_export, {"id": 2, "fingerprint": preview["fingerprint"]}),
            (preview_import, {"id": 3, "config": config}),
        )

    assert [row["stat_consumption"] for row in preview["rows"]] == [CHARGER_METER]
    proposal = result(imported)
    assert proposal["additions"] == [] and proposal["powerEntities"] == []
    assert proposal["devices"] == config["devices"]["consumers"]
    assert proposal["validation"]["valid"]


def test_overlapping_saves_export_nothing_from_the_superseded_one():
    hass = make_hass({})
    manager = FakeEnergyManager({"device_consumption": []})
    reloading, release = asyncio.Event(), None
    calls = 0

    async def reload(_entry_id):
        nonlocal calls
        calls += 1
        if calls == 1:
            reloading.set()
            await release.wait()
        return True

    async def go():
        nonlocal release
        release = asyncio.Event()
        first, second = FakeConnection(), FakeConnection()
        first.user = second.user = NS(is_admin=True)
        enabled = asyncio.ensure_future(
            save_config(hass, first, save(devices(_ac_breaker(), sync=True))[1])
        )
        await reloading.wait()
        await save_config(hass, second, save(devices(_ac_breaker(), sync=False))[1])
        release.set()
        await enabled
        return first

    with registry(charger_rows()), energy(manager), patch.object(
        hass.config_entries, "async_reload", reload
    ):
        first = asyncio.run(go())

    assert result(first)["success"]
    assert result(first)["energySynced"] is False
    assert manager.updates == []


def test_a_save_syncs_a_profile_device_and_a_renamed_share_sensor():
    renamed = "sensor.ac_living_room_energy"
    entries = charger_rows() + [
        registry_entry(AC_SHARE_UNIQUE_ID, renamed, platform=DOMAIN, entry_id="helman-entry")
    ]
    config = devices(charger(), _ac_breaker(), sync=True)
    hass = make_hass({})
    manager = FakeEnergyManager({"device_consumption": []})
    with energy(manager):
        saved, imported = run(
            hass, save(config), (preview_import, {"id": 2, "config": config}), entries=entries
        )

    assert result(saved)["energySynced"] is True
    [update] = manager.updates
    meters = [row["stat_consumption"] for row in update["device_consumption"]]
    assert meters[:3] == [CHARGER_METER, "sensor.jistic_klimatizace_energy", renamed]
    assert result(imported)["additions"] == []


def test_a_save_writes_once_and_an_identical_save_does_not_write_again():
    hass = make_hass({})
    manager = FakeEnergyManager({"device_consumption": []})
    config = devices(_ac_breaker(), sync=True)
    with energy(manager):
        first, second = run(hass, save(config), save(config))

    assert len(manager.updates) == 1
    assert result(first)["energySynced"] and result(second)["energySynced"]


def test_a_reordered_energy_list_is_written_back_in_tree_order():
    hass = make_hass({})
    manager = FakeEnergyManager({"device_consumption": []})
    config = devices(_ac_breaker(), _study_breaker(), sync=True)
    with energy(manager):
        run(hass, save(config))
        rows = manager.data["device_consumption"]
        manager.data = {"device_consumption": list(reversed(rows))}
        run(hass, save(config))

    assert manager.updates[-1] == {"device_consumption": rows}


def test_a_failed_energy_write_never_fails_the_save():
    hass = make_hass({})
    manager = FakeEnergyManager({"device_consumption": []}, error=RuntimeError("listener"))
    config = devices(_ac_breaker(), sync=True)
    with energy(manager):
        [conn] = run(hass, save(config))

    response = result(conn)
    assert response["success"] is True and response["energySynced"] is False
    assert "may be partially applied" in response["energySyncError"]
    assert hass.data[DOMAIN]["storage"].config == config


@pytest.mark.parametrize(
    ("sync", "reload_result"), [(False, True), (True, False)], ids=["sync off", "reload failed"]
)
def test_energy_is_untouched_without_sync_or_after_a_failed_reload(sync, reload_result):
    hass = make_hass({})
    hass.config_entries.reload_result = reload_result
    with energy(FakeEnergyManager()) as get_manager:
        [conn] = run(hass, save(devices(_ac_breaker(), sync=sync)))

    get_manager.assert_not_awaited()
    assert result(conn)["energySynced"] is False
    assert result(conn)["energySyncError"] is None


@pytest.mark.parametrize("gap", ["charger", "inverter"])
def test_only_a_consumer_profile_gap_holds_the_sync_back(gap):
    # A slot the inverter model lacks does not touch the device rows.
    missing = "charge_power_total" if gap == "charger" else "SolaX_total_solar_energy"
    entries = [
        row for row in charger_rows() + solax_registry() if missing not in row.unique_id
    ]
    hass = make_hass({})
    hass.config_entries.entries.append(config_entry())
    manager = FakeEnergyManager({"device_consumption": [{"stat_consumption": CHARGER_METER}]})
    config = {**devices(charger(), _ac_breaker(), sync=True), **solax_document()}
    config["energy_nodes"]["grid"] = {"max_allowed_export_power": 5000}
    with energy(manager):
        [conn] = run(hass, save(config), entries=entries)

    response = result(conn)
    assert response["success"] is True, response
    if gap == "charger":
        assert response["energySynced"] is False
        assert "power_entity_id" in response["energySyncError"]
        assert manager.updates == []
    else:
        assert response["energySynced"] is True and response["energySyncError"] is None
        assert len(manager.updates) == 1
