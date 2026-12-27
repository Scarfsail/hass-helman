from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field
from functools import partial
from typing import Any, Literal
from types import MappingProxyType

from homeassistant.core import HomeAssistant
from homeassistant.helpers import area_registry as ar

from .config_read import read_entity_id, read_mapping
from .consumption_forecast_builder import read_house_modes
from .entity import house_mode_devices_entity_id, house_mode_entity_id, registered_entity_id
from .house_modes import HouseMode, expand_off_modes, mode_metadata
from .const import (
    BATTERY_DEFAULT_MAX_POWER_W,
    CONSUMPTION_TOTAL_ENTITY_ID,
    GRID_DEFAULT_MAX_POWER_W,
    PRODUCTION_TOTAL_ENTITY_ID,
    SNOW_COVER_SENSOR_ENTITY_ID,
    SOLAR_DEFAULT_MAX_POWER_W,
)
from .node_details.solar import _positive
from .recent_power_history import read_recent_power_history
from .controllables.areas import entity_area_id, resolve_device_areas
from .controllables.config import (
    Device,
    device_distribution_box,
    device_groups,
    device_energy_entity,
    device_off_in_modes,
    device_phase,
    device_power_entity,
    device_room_circuit,
    entity_friendly_name,
    is_backed_up,
    is_breaker,
    is_estimated,
    is_schedulable,
    iter_devices,
    peek_controllable_id,
    peek_controllable_kind,
    read_carved_meters,
    read_distribution_boxes,
    read_groupings,
    read_name_cleaner_regex,
    resolve_device_icon,
    resolve_device_name,
    shared_member_ids,
)
from .controllables.kinds import CONTROLLABLE_KIND_CLIMATE
from .power_polarity import consumer_value_type, power_sign, source_value_type


_DEFAULT_MAX_POWER_W = {
    "solar": SOLAR_DEFAULT_MAX_POWER_W,
    "battery": BATTERY_DEFAULT_MAX_POWER_W,
    "grid": GRID_DEFAULT_MAX_POWER_W,
}


def _max_power_w(config: Mapping[str, Any], device: str) -> float:
    """``device``'s configured ``max_power`` above zero, else its default, W."""
    value = _positive(config.get("max_power"))
    return value if value is not None else float(_DEFAULT_MAX_POWER_W[device])


def energy_node_fields(
    hass: HomeAssistant, device: str, config: Mapping[str, Any]
) -> dict[str, Any]:
    """The resolved fields a card reads off ``device``'s nodes, as ``TreeItemDTO`` kwargs.

    The stored config never reaches the card: a renamed key is renamed here and
    nowhere else, and every default is the backend's own. Both halves of a
    battery or grid carry the same fields.
    """
    entities = read_mapping(config.get("entities"))

    def entity(key: str) -> str | None:
        return read_entity_id(entities.get(key))

    if device == "house":
        return {"today_energy_entity_id": entity("today_energy")}
    fields: dict[str, Any] = {"max_power_w": _max_power_w(config, device)}
    if device == "solar":
        fields["today_energy_entity_id"] = entity("today_energy")
        # Helman's own snow cover sensor, for the badge on the sun (#798).
        fields["snow_cover_entity_id"] = registered_entity_id(
            hass, "sensor", "solar_snow_cover", SNOW_COVER_SENSOR_ENTITY_ID
        )
        return fields
    fields["power"] = {"entityId": entity("power"), "sign": power_sign(config, device)}
    if device == "battery":
        fields.update(
            soc_entity_id=entity("capacity"),
            min_soc_entity_id=entity("min_soc"),
            max_soc_entity_id=entity("max_soc"),
            remaining_energy_entity_id=entity("remaining_energy"),
        )
    else:
        fields.update(
            today_import_entity_id=entity("today_import"),
            today_export_entity_id=entity("today_export"),
        )
    return fields


def unmeasured_power_entity_id(node_id: str) -> str:
    """Keep the historical leading-sensor-prefix rule for remainder sensors."""
    return f"sensor.helman_unmeasured_power_{node_id.removeprefix('sensor.')}"


@dataclass(frozen=True)
class TreeIndex:
    qualifying_nodes: Mapping[str, str | None]
    share_devices: Mapping[str, tuple[str, str]]
    power_sensor_ids: frozenset[str]
    source_sensor_ids: tuple[str, ...]
    source_ratio_entity_ids: Mapping[str, str]
    source_value_types: Mapping[str, str]
    source_types: Mapping[str, str]
    virtual_sensor_ids: frozenset[str]
    unmeasured_entity_id_map: Mapping[str, str]

    @classmethod
    def from_tree(cls, tree: dict) -> TreeIndex:
        """Index static memberships once, preserving the source order and node rules."""
        qualifying: dict[str, str | None] = {}
        shares: dict[str, tuple[str, str]] = {}
        powers: set[str] = set()
        virtual: set[str] = set()
        unmeasured: dict[str, str] = {}

        def walk(nodes: list[dict], *, consumers: bool) -> None:
            for node in nodes:
                power = node.get("powerSensorId")
                children = node.get("children", [])
                if power:
                    powers.add(power)
                if consumers:
                    if not node.get("isVirtual"):
                        if any(child.get("isUnmeasured") for child in children):
                            qualifying[node["id"]] = power
                        for child in children:
                            if child.get("isUnmeasured") and child.get("powerSensorId"):
                                unmeasured[node["id"]] = child["powerSensorId"]
                    if power and (node.get("isUnmeasured") or node.get("isEstimated")):
                        virtual.add(power)
                    if power and node.get("isEstimated"):
                        shares[node["deviceId"]] = (power, node.get("displayName") or node["deviceId"])
                walk(children, consumers=consumers)

        sources = tree.get("sources", [])
        walk(sources, consumers=False)
        walk(tree.get("consumers", []), consumers=True)
        return cls(
            qualifying_nodes=MappingProxyType(qualifying),
            share_devices=MappingProxyType(shares),
            power_sensor_ids=frozenset(powers),
            source_sensor_ids=tuple(
                node["powerSensorId"] for node in sources if node.get("powerSensorId")
            ),
            source_ratio_entity_ids=MappingProxyType({
                node["powerSensorId"]: node["ratioSensorId"]
                for node in sources
                if node.get("powerSensorId") and node.get("ratioSensorId")
            }),
            source_value_types=MappingProxyType({
                node["powerSensorId"]: node.get("valueType", "default")
                for node in sources if node.get("powerSensorId")
            }),
            source_types=MappingProxyType({
                node["powerSensorId"]: node["sourceType"]
                for node in sources if node.get("powerSensorId") and node.get("sourceType")
            }),
            virtual_sensor_ids=frozenset(virtual),
            unmeasured_entity_id_map=MappingProxyType(unmeasured),
        )


@dataclass(frozen=True)
class DeviceTree:
    tree: dict
    index: TreeIndex


@dataclass
class TreeItemDTO:
    id: str
    display_name: str
    power_sensor_id: str | None
    switch_entity_id: str | None
    is_source: bool
    is_unmeasured: bool
    is_virtual: bool
    value_type: Literal["default", "positive", "negative"]
    icon: str | None
    compact: bool
    show_additional_info: bool
    children_full_width: bool
    hide_children: bool
    hide_children_indicator: bool
    sort_children_by_power: bool
    children: list["TreeItemDTO"] = field(default_factory=list)
    ratio_sensor_id: str | None = None
    source_type: str | None = None
    # A schedulable device whose energy is carved from the house baseline.
    deferrable: bool = False
    # The schedulable device id used to look up its schedule.
    controllable_ids: list[str] = field(default_factory=list)
    appliance_kind: str | None = None
    # The climate entity a device configures as ``controls.climate``, which
    # the card's Control tab opens more-info for; ``None`` for every other item.
    climate_entity_id: str | None = None
    # The cover entity a device configures as ``controls.cover``; ``None`` for
    # every other item.
    cover_entity_id: str | None = None
    # A house device's energy entity -- its meter, or a meterless child's
    # share-energy sensor; ``None`` for every other item. The item ``id``
    # happens to be the same entity (it keeps the unmeasured sensor ids
    # stable), but readers of the energy read it here.
    energy_entity_id: str | None = None
    # A meterless child's share of its parent's own power: an estimate, not a
    # reading, so the card marks it ``≈`` and the own-power subtraction never
    # counts it.
    is_estimated: bool = False
    # A house device's configured ``id``, which its share sensors and the live
    # split key a meterless child by; ``None`` for every other item.
    device_id: str | None = None
    # A house device's own group per grouping (grouping id -> group id) and
    # the short names of those groups, in grouping order: what the card groups
    # by and badges with. Empty for every other item.
    groups: dict[str, str] = field(default_factory=dict)
    group_badge_texts: list[str] = field(default_factory=list)
    # A house device's own ``phase`` (``L1``, ``L2``, ``L3`` or ``3ph``), the
    # wiring the house detail estimates per-phase load from; ``None`` when
    # unassigned and for every other item.
    phase: str | None = None
    # A top-level house device's distribution box, whether its switch is a
    # breaker, and what that breaker powers in its areas; ``None``, ``False``
    # and empty when unset and for every other item.
    distribution_box_id: str | None = None
    is_breaker: bool = False
    room_circuit: list[str] = field(default_factory=list)
    # The house modes a house device is off in; empty when no mode switches it.
    off_in_modes: list[str] = field(default_factory=list)
    # The Home Assistant areas a house device serves, those it serves without
    # the user's additions, and the one its own consumption counts in
    # (``controllables.areas``); empty, empty and ``None`` for every other item.
    area_ids: list[str] = field(default_factory=list)
    derived_area_ids: list[str] = field(default_factory=list)
    counted_area_id: str | None = None
    # What the cards read off an energy node, resolved from the active config
    # by ``energy_node_fields``; ``None`` on every node a field does not apply
    # to. ``power`` is a battery's or grid's sensor with the sign that reads it
    # in Helman's convention (``{"entityId", "sign": 1 | -1}``): ``value_type``
    # keeps only one half's magnitude, and the cards need the signed reading.
    power: dict | None = None
    max_power_w: float | None = None
    soc_entity_id: str | None = None
    min_soc_entity_id: str | None = None
    max_soc_entity_id: str | None = None
    remaining_energy_entity_id: str | None = None
    today_energy_entity_id: str | None = None
    today_import_entity_id: str | None = None
    today_export_entity_id: str | None = None
    house_mode_entity_id: str | None = None
    # The switch that pauses the house modes' device switching; its attributes
    # carry the progress and the devices that did not switch.
    house_mode_devices_entity_id: str | None = None
    house_modes: list[dict] | None = None
    snow_cover_entity_id: str | None = None

    def to_dict(self) -> dict:
        return {
            "id": self.id,
            "displayName": self.display_name,
            "powerSensorId": self.power_sensor_id,
            "switchEntityId": self.switch_entity_id,
            "isSource": self.is_source,
            "isUnmeasured": self.is_unmeasured,
            "isVirtual": self.is_virtual,
            "valueType": self.value_type,
            "groups": self.groups,
            "groupBadgeTexts": self.group_badge_texts,
            "icon": self.icon,
            "compact": self.compact,
            "showAdditionalInfo": self.show_additional_info,
            "childrenFullWidth": self.children_full_width,
            "hideChildren": self.hide_children,
            "hideChildrenIndicator": self.hide_children_indicator,
            "sortChildrenByPower": self.sort_children_by_power,
            "children": [c.to_dict() for c in self.children],
            "ratioSensorId": self.ratio_sensor_id,
            "sourceType": self.source_type,
            "deferrable": self.deferrable,
            "controllableIds": self.controllable_ids,
            **({"applianceKind": self.appliance_kind} if self.appliance_kind is not None else {}),
            "climateEntityId": self.climate_entity_id,
            "coverEntityId": self.cover_entity_id,
            "energyEntityId": self.energy_entity_id,
            "isEstimated": self.is_estimated,
            "deviceId": self.device_id,
            "phase": self.phase,
            "distributionBoxId": self.distribution_box_id,
            "isBreaker": self.is_breaker,
            "roomCircuit": self.room_circuit,
            "offInModes": self.off_in_modes,
            "areaIds": self.area_ids,
            "derivedAreaIds": self.derived_area_ids,
            "countedAreaId": self.counted_area_id,
            "power": self.power,
            "maxPowerW": self.max_power_w,
            "socEntityId": self.soc_entity_id,
            "minSocEntityId": self.min_soc_entity_id,
            "maxSocEntityId": self.max_soc_entity_id,
            "remainingEnergyEntityId": self.remaining_energy_entity_id,
            "todayEnergyEntityId": self.today_energy_entity_id,
            "todayImportEntityId": self.today_import_entity_id,
            "todayExportEntityId": self.today_export_entity_id,
            "houseModeEntityId": self.house_mode_entity_id,
            "houseModeDevicesEntityId": self.house_mode_devices_entity_id,
            "houseModes": self.house_modes,
            "snowCoverEntityId": self.snow_cover_entity_id,
        }


class HelmanTreeBuilder:
    def __init__(self, hass: HomeAssistant, config: dict) -> None:
        self._hass = hass
        self._friendly_name = partial(entity_friendly_name, hass)
        self._config = config

    async def build(self, *, include_house_without_power: bool = False) -> DeviceTree:
        """Build the serializable tree together with its static runtime index."""
        energy_nodes = self._config.get("energy_nodes", {})
        recent_power_history = read_recent_power_history(self._config)
        groupings = read_groupings(self._config)
        groupings = groupings if isinstance(groupings, list) else []

        solar_config = energy_nodes.get("solar")
        battery_config = energy_nodes.get("battery")
        grid_config = energy_nodes.get("grid")
        house_config = energy_nodes.get("house")

        # --- Sources ---
        sources: list[TreeItemDTO] = []

        if solar_config and solar_config.get("entities", {}).get("power"):
            sources.append(self._make_source_node(
                solar_config["entities"]["power"],
                solar_config,
                source_type="solar",
                value_type=source_value_type(solar_config, "solar"),
                icon="mdi:solar-power",
            ))

        if battery_config and battery_config.get("entities", {}).get("power"):
            sources.append(self._make_source_node(
                battery_config["entities"]["power"],
                battery_config,
                source_type="battery",
                value_type=source_value_type(battery_config, "battery"),
                icon="mdi:battery",
            ))

        if grid_config and grid_config.get("entities", {}).get("power"):
            sources.append(self._make_source_node(
                grid_config["entities"]["power"],
                grid_config,
                source_type="grid",
                value_type=source_value_type(grid_config, "grid"),
                icon="mdi:transmission-tower-export",
            ))

        # --- Consumers ---
        consumers: list[TreeItemDTO] = []

        if house_config and (
            house_config.get("entities", {}).get("power") or include_house_without_power
        ):
            house_modes = read_house_modes(self._config)
            house_children = self._build_house_children(groupings, house_modes)
            house_node = TreeItemDTO(
                id="house",
                house_mode_entity_id=house_mode_entity_id(self._hass),
                house_mode_devices_entity_id=house_mode_devices_entity_id(self._hass),
                house_modes=mode_metadata(house_modes),
                display_name="",
                power_sensor_id=house_config.get("entities", {}).get("power"),
                switch_entity_id=None,
                is_source=False,
                is_unmeasured=False,
                is_virtual=False,
                value_type=consumer_value_type(house_config, "house"),
                source_type="house",
                icon="mdi:home",
                compact=True,
                show_additional_info=True,
                children_full_width=True,
                hide_children=True,
                hide_children_indicator=True,
                sort_children_by_power=True,
                children=house_children,
                **energy_node_fields(self._hass, "house", house_config),
            )
            self._add_unmeasured_items(house_node)
            consumers.append(house_node)

        if battery_config and battery_config.get("entities", {}).get("power"):
            consumers.append(self._make_consumer_node(
                battery_config["entities"]["power"],
                battery_config,
                source_type="battery",
                value_type=consumer_value_type(battery_config, "battery"),
                icon="mdi:battery",
            ))

        if grid_config and grid_config.get("entities", {}).get("power"):
            consumers.append(self._make_consumer_node(
                grid_config["entities"]["power"],
                grid_config,
                source_type="grid",
                value_type=consumer_value_type(grid_config, "grid"),
                icon="mdi:transmission-tower-import",
            ))

        tree = {
            "sources": [s.to_dict() for s in sources],
            "consumers": [c.to_dict() for c in consumers],
            "consumptionTotalSensorId": CONSUMPTION_TOTAL_ENTITY_ID,
            "productionTotalSensorId": PRODUCTION_TOTAL_ENTITY_ID,
            "uiConfig": {
                "device_groupings": groupings,
                "distribution_boxes": self._distribution_boxes(),
                "history_buckets": recent_power_history["samples"],
                "history_bucket_duration": recent_power_history[
                    "sampling_interval_seconds"
                ],
            },
        }

        return DeviceTree(tree, TreeIndex.from_tree(tree))

    def _distribution_boxes(self) -> list[dict[str, Any]]:
        """The boxes in config order; the card orders and names them, in the user's language."""
        boxes = read_distribution_boxes(self._config)

        def text(value: Any) -> str | None:
            return value if isinstance(value, str) and value.strip() else None

        return [
            {
                "id": box_id,
                "name": text(box.get("name")),
                "areaId": text(box.get("area")),
                "fedBy": text(box.get("fed_by")),
                "backedUp": is_backed_up(box_id, boxes),
            }
            for box_id, box in boxes.items()
        ]

    def _make_source_node(
        self,
        entity_id: str,
        config: dict,
        source_type: str,
        value_type: Literal["default", "positive", "negative"],
        icon: str,
    ) -> TreeItemDTO:
        return TreeItemDTO(
            id=entity_id,
            display_name="",
            power_sensor_id=entity_id,
            switch_entity_id=None,
            is_source=True,
            is_unmeasured=False,
            is_virtual=False,
            value_type=value_type,
            icon=icon,
            compact=True,
            show_additional_info=True,
            children_full_width=False,
            hide_children=False,
            hide_children_indicator=False,
            sort_children_by_power=False,
            ratio_sensor_id=f"sensor.helman_{source_type}_source_ratio",
            source_type=source_type,
            **energy_node_fields(self._hass, source_type, config),
        )

    def _make_consumer_node(
        self,
        entity_id: str,
        config: dict,
        source_type: str,
        value_type: Literal["default", "positive", "negative"],
        icon: str,
    ) -> TreeItemDTO:
        return TreeItemDTO(
            id=entity_id,
            display_name="",
            power_sensor_id=entity_id,
            switch_entity_id=None,
            is_source=False,
            is_unmeasured=False,
            is_virtual=False,
            value_type=value_type,
            icon=icon,
            compact=True,
            show_additional_info=True,
            children_full_width=False,
            hide_children=False,
            hide_children_indicator=False,
            sort_children_by_power=False,
            source_type=source_type,
            **energy_node_fields(self._hass, source_type, config),
        )

    def _build_house_children(
        self,
        groupings: list,
        house_modes: dict[str, HouseMode],
    ) -> list[TreeItemDTO]:
        """One item per device, nested as the ``devices`` tree nests them.

        Everything is read from the device, never inferred: a selected entity
        that is missing keeps its row, and the entity inspection reports it.
        Every device reads :func:`device_energy_entity` and
        :func:`device_power_entity`, keyed by its energy entity; a meterless
        child is only flagged ``is_estimated`` — for exactly the children
        ``read_shared_meters`` splits the meter among, which is what the
        coordinator publishes shares for.
        """
        carved: dict[str, dict] = {
            carve["energy_entity_id"]: carve for carve in read_carved_meters(self._config)
        }
        # Exactly the meterless children ``read_shared_meters`` splits a meter
        # among get a row: those the coordinator publishes share sensors for.
        shared_ids = shared_member_ids(self._config)
        cleaner_regex = read_name_cleaner_regex(self._config)
        # grouping id -> group id -> short name, in grouping order.
        short_names: dict[str, dict[str, str]] = {
            grouping["id"]: {group["id"]: group["short_name"] for group in grouping["groups"]}
            for grouping in groupings
        }

        areas = resolve_device_areas(
            self._config,
            known_area_ids={
                area.id for area in ar.async_get(self._hass).async_list_areas()
            },
            entity_area=partial(entity_area_id, self._hass),
        )

        boxes = read_distribution_boxes(self._config)

        def apply_wiring_and_groups(
            item: TreeItemDTO, device: Device, parent: Device | None
        ) -> None:
            item.phase = device_phase(device)
            item.distribution_box_id = device_distribution_box(device, parent, boxes)
            item.is_breaker = is_breaker(device, parent)
            item.room_circuit = device_room_circuit(device, parent)
            item.groups = device_groups(device)
            item.group_badge_texts = [
                names[group_id]
                for grouping_id, names in short_names.items()
                if (group_id := item.groups.get(grouping_id)) in names
            ]

        tree: list[TreeItemDTO] = []
        devices: dict[int, TreeItemDTO] = {}
        for device, parent in iter_devices(self._config):
            parent_device = devices.get(id(parent)) if parent is not None else None
            device_id = peek_controllable_id(device)
            estimated = is_estimated(device, parent)
            if estimated and device_id not in shared_ids:
                continue
            energy_entity_id = device_energy_entity(device, parent)
            if energy_entity_id is None:
                continue
            schedulable = is_schedulable(device)
            deferrable = energy_entity_id in carved
            controllable_ids = [device_id] if schedulable and device_id else []

            item = TreeItemDTO(
                id=energy_entity_id,
                display_name=resolve_device_name(
                    device,
                    friendly_name=self._friendly_name,
                    cleaner_regex=cleaner_regex,
                ),
                power_sensor_id=device_power_entity(device, parent),
                # The control the row offers: a switch, an EV charge switch, or
                # the climate entity of an air conditioner. Never a cover.
                switch_entity_id=_control_entity(
                    device, ("switch", "charge", CONTROLLABLE_KIND_CLIMATE)
                ),
                climate_entity_id=_control_entity(device, (CONTROLLABLE_KIND_CLIMATE,)),
                cover_entity_id=_control_entity(device, ("cover",)),
                is_source=False,
                is_unmeasured=False,
                is_virtual=False,
                value_type="default",
                icon=resolve_device_icon(device, entity_icon=self._entity_icon),
                compact=False,
                show_additional_info=False,
                children_full_width=True,
                hide_children=False,
                hide_children_indicator=False,
                sort_children_by_power=False,
                deferrable=deferrable,
                controllable_ids=controllable_ids,
                appliance_kind=(
                    peek_controllable_kind(device) if len(controllable_ids) == 1 else None
                ),
                energy_entity_id=energy_entity_id,
                is_estimated=estimated,
                device_id=device_id,
                off_in_modes=expand_off_modes(device_off_in_modes(device), house_modes),
                area_ids=areas[id(device)].area_ids,
                derived_area_ids=areas[id(device)].derived_area_ids,
                counted_area_id=areas[id(device)].counted_area_id,
            )
            apply_wiring_and_groups(item, device, parent)
            devices[id(device)] = item
            (parent_device.children if parent_device is not None else tree).append(item)

        return tree

    def _entity_icon(self, entity_id: str) -> str | None:
        state = self._hass.states.get(entity_id)
        return state.attributes.get("icon") if state else None

    def _add_unmeasured_items(self, item: TreeItemDTO) -> None:
        """Add a remainder under every measured item with children.

        A remainder's ``display_name`` is empty: the card names every one with
        its own localized label.

        """
        if not item.children:
            return
        # A remainder is the parent's power minus its children's: a metered
        # device without a power sensor (an energy-only Energy row) has none,
        # but its children may still have remainders of their own.
        if not item.is_virtual and item.power_sensor_id:
            slug = item.id.replace(".", "_")
            # The tree item's own ``id`` keeps the historical dot-to-underscore
            # slug -- it is only a frontend list key. ``power_sensor_id`` is the
            # actual Helman entity id, shared with the sensor platform through
            # ``unmeasured_power_entity_id`` (strip a leading "sensor.").
            unmeasured = TreeItemDTO(
                id=f"{slug}_unmeasured",
                display_name="",
                power_sensor_id=unmeasured_power_entity_id(item.id),
                switch_entity_id=None,
                is_source=False,
                is_unmeasured=True,
                is_virtual=False,
                value_type="default",
                icon=None,
                compact=False,
                show_additional_info=False,
                children_full_width=False,
                hide_children=False,
                hide_children_indicator=False,
                sort_children_by_power=False,
            )
            item.children.append(unmeasured)
        for child in item.children:
            self._add_unmeasured_items(child)


def _control_entity(device: Device, control_keys: tuple[str, ...]) -> str | None:
    """The entity of the first of ``control_keys`` the device's ``controls`` configure."""
    controls = read_mapping(device.get("controls"))
    for control_key in control_keys:
        entity_id = read_entity_id(read_mapping(controls.get(control_key)).get("entity_id"))
        if entity_id is not None:
            return entity_id
    return None
