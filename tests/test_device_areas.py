"""Which areas each device serves, and where its own consumption counts (#922).

The rules are tested on the pure resolver, over a config and an
``entity id -> area`` map. That the entity's own area wins over its device's,
and that an area change reaches the next ``helman/get_device_tree``, is tested
through the registries.
"""

from __future__ import annotations

import asyncio

import pytest
from homeassistant.core import CoreState
from homeassistant.helpers import area_registry as ar
from homeassistant.helpers import device_registry as dr
from homeassistant.helpers import entity_registry as er

from _fakes import (
    FakeConnection,
    FakeHass,
    FakeStorage,
    loaded_config_entries,
    running_coordinator,
)
from custom_components.helman.controllables.areas import (
    entity_area_id,
    resolve_device_areas,
)
from custom_components.helman.controllables.config import iter_devices
from custom_components.helman.websockets import ws_get_device_tree

AREAS = ("living", "bedroom", "technical", "driveway")


def _device(device_id: str, *children: dict, **keys) -> dict:
    """A metered device whose meter is ``sensor.<id>``, over ``children``."""
    return {
        "id": device_id,
        "consumption": {"energy_entity_id": f"sensor.{device_id}"},
        **({"children": list(children)} if children else {}),
        **keys,
    }


def _resolve(entity_areas: dict[str, str], *consumers: dict) -> dict[str, tuple]:
    """``device id -> (served, derived, counted)``."""
    config = {"devices": {"consumers": list(consumers)}}
    resolved = resolve_device_areas(
        config, known_area_ids=set(AREAS), entity_area=entity_areas.get
    )
    return {
        device["id"]: (
            areas.area_ids,
            areas.derived_area_ids,
            areas.counted_area_id,
        )
        for device, _parent in iter_devices(config)
        for areas in [resolved[id(device)]]
    }


@pytest.mark.parametrize(
    ("entity_areas", "device", "expected"),
    [
        pytest.param(
            {"sensor.a": "living"},
            _device("a", extra_areas=["bedroom"], rest_area="bedroom"),
            (["living", "bedroom"], ["living"], "bedroom"),
            id="rest area among the served ones",
        ),
        pytest.param(
            {"sensor.lamp": "living"},
            _device("a", _device("lamp"), rest_area="living"),
            (["living"], ["living"], "living"),
            id="rest area known only from a child",
        ),
        pytest.param(
            {"sensor.a": "living"},
            _device("a", extra_areas=["bedroom"]),
            (["living", "bedroom"], ["living"], None),
            id="two areas are shared",
        ),
        pytest.param(
            {"sensor.a": "living"}, _device("a"), (["living"], ["living"], "living"),
            id="its own area",
        ),
        pytest.param(
            {}, _device("a", extra_areas=["living"]), (["living"], [], "living"),
            id="one added area",
        ),
        pytest.param(
            {"sensor.lamp": "living"},
            _device("a", _device("lamp"), extra_areas=["living"]),
            (["living"], ["living"], "living"),
            id="an added area a child has too",
        ),
        pytest.param(
            {"sensor.lamp": "living"},
            _device("a", _device("lamp")),
            (["living"], ["living"], "living"),
            id="one area only from a child",
        ),
        pytest.param(
            {"sensor.lamp": "living"},
            _device("a", _device("lamp"), _device("clock")),
            (["living"], ["living"], None),
            id="one area only from a child, beside a device without one",
        ),
        pytest.param(
            {"sensor.lamp": "living"},
            _device("a", _device("strip", _device("lamp"), _device("clock"))),
            (["living"], ["living"], None),
            id="one area only from a child, over a device without one two levels down",
        ),
        pytest.param(
            {"sensor.lamp": "living"},
            _device("a", _device("lamp"), _device("clock"), extra_areas=["living"]),
            (["living"], ["living"], "living"),
            id="one area added by hand, over a device without one",
        ),
        pytest.param(
            {"sensor.a": "living"},
            _device("a", _device("clock")),
            (["living"], ["living"], "living"),
            id="its own area, over a device without one",
        ),
        pytest.param({}, _device("a"), ([], [], None), id="no area"),
        pytest.param(
            {"sensor.lamp": "living", "sensor.tv": "living", "sensor.bed": "bedroom"},
            _device("a", _device("lamp"), _device("tv"), _device("bed")),
            (["living", "bedroom"], ["living", "bedroom"], None),
            id="an area of two children is listed once",
        ),
        pytest.param(
            {"sensor.a": "living"},
            _device("a", extra_areas=["gone"]),
            (["living"], ["living"], "living"),
            id="a stale added area is ignored",
        ),
        pytest.param(
            {"sensor.a": "living"},
            _device("a", rest_area="bedroom"),
            (["living"], ["living"], "living"),
            id="a rest area it does not serve is ignored",
        ),
        pytest.param(
            {"switch.a": "bedroom", "sensor.a": "living"},
            _device("a", controls={"switch": {"entity_id": "switch.a"}}),
            (["living", "bedroom"], ["living", "bedroom"], None),
            id="the areas of its meter and its switch",
        ),
    ],
)
def test_the_model_table(entity_areas: dict, device: dict, expected: tuple) -> None:
    assert _resolve(entity_areas, device)["a"] == expected


def test_areas_reach_up_through_every_level() -> None:
    main = _device(
        "main",
        # A stale id is dropped before it is passed up.
        _device("room", _device("lamp"), extra_areas=["gone", "bedroom"]),
        _device("rack", extra_areas=["technical"]),
    )

    assert _resolve({"sensor.lamp": "living"}, main) == {
        "main": (["bedroom", "living", "technical"],) * 2 + (None,),
        "room": (["bedroom", "living"], ["living"], None),
        "lamp": (["living"], ["living"], "living"),
        "rack": (["technical"], [], "technical"),
    }


def _registered_hass() -> FakeHass:
    """A plug in the living room, its meter in the bedroom, with a relay channel as a child device."""
    hass = FakeHass()
    for area_id in AREAS:
        ar.async_get(hass).add(area_id)
    dr.async_get(hass).add("plug", area_id="living")
    dr.async_get(hass).add("channel", parent_device_id="plug")
    entities = er.async_get(hass)
    entities.add("switch.plug", device_id="plug")
    entities.add("sensor.plug", device_id="plug", area_id="bedroom")
    entities.add("switch.channel", device_id="channel")
    entities.add("sensor.template")
    return hass


@pytest.mark.parametrize(
    ("entity_id", "area_id"),
    [
        ("switch.plug", "living"),
        ("sensor.plug", "bedroom"),
        ("switch.channel", "living"),
        ("sensor.template", None),
        ("sensor.unregistered", None),
    ],
)
def test_an_entitys_own_area_wins_over_its_devices(entity_id: str, area_id: str | None) -> None:
    assert entity_area_id(_registered_hass(), entity_id) == area_id


def _move_entity(hass: FakeHass) -> dict:
    er.async_get(hass).add("sensor.plug", device_id="plug", area_id="technical")
    return {"entity_id": "sensor.plug"}


def _move_device(hass: FakeHass) -> dict:
    dr.async_get(hass).add("plug", area_id="technical")
    return {"device_id": "plug"}


def _remove_area(hass: FakeHass) -> dict:
    ar.async_get(hass).remove("driveway")
    return {"area_id": "driveway"}


@pytest.mark.parametrize(
    ("event_type", "change", "expected"),
    [
        ("entity_registry_updated", _move_entity, ["technical", "living", "driveway"]),
        ("device_registry_updated", _move_device, ["bedroom", "technical", "driveway"]),
        ("area_registry_updated", _remove_area, ["bedroom", "living"]),
    ],
)
def test_the_next_tree_has_the_areas_of_a_registry_change(event_type, change, expected) -> None:
    async def scenario() -> None:
        hass = _registered_hass()
        # Still starting, so no startup refresh or training runs.
        hass.state = CoreState.starting
        plug = _device(
            "plug",
            extra_areas=["driveway"],
            rest_area="living",
            controls={"switch": {"entity_id": "switch.plug"}},
        )
        storage = FakeStorage(
            config={
                "energy_nodes": {"house": {"entities": {"power": "sensor.house"}}},
                "devices": {"consumers": [plug]},
            },
            schedule_document={"executionEnabled": False, "slotMinutes": 15, "slots": {}},
        )
        async with running_coordinator(_hass=hass, _storage=storage) as coordinator:
            hass.config_entries = loaded_config_entries(coordinator)

            async def house() -> dict:
                connection = FakeConnection()
                await ws_get_device_tree.__wrapped__(
                    hass, connection, {"id": 1, "type": "helman/get_device_tree"}
                )
                ((_id, tree),) = connection.results
                return next(node for node in tree["consumers"] if node["id"] == "house")

            before = await house()
            assert {key: before["children"][0][key] for key in AREA_KEYS} == {
                "areaIds": ["bedroom", "living", "driveway"],
                "derivedAreaIds": ["bedroom", "living"],
                "countedAreaId": "living",
            }
            assert {key: before[key] for key in AREA_KEYS} == {
                "areaIds": [], "derivedAreaIds": [], "countedAreaId": None,
            }

            hass.bus.async_fire(event_type, change(hass))

            assert (await house())["children"][0]["areaIds"] == expected

    asyncio.run(scenario())


AREA_KEYS = ("areaIds", "derivedAreaIds", "countedAreaId")
