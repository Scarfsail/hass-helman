from __future__ import annotations

import asyncio
import time
from collections.abc import Callable, Mapping
from typing import Any

from homeassistant.components.sensor import (
    RestoreSensor,
    SensorDeviceClass,
    SensorEntity,
    SensorExtraStoredData,
    SensorStateClass,
)
from homeassistant.config_entries import ConfigEntry
from homeassistant.const import UnitOfEnergy, UnitOfTime
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers.dispatcher import async_dispatcher_connect
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .battery_state import read_battery_entities
from .controllables.config import share_energy_entity_id, share_power_entity_id
from .entity import (
    ConsumerDeviceBinding,
    consumer_device_binding,
    foreign_device_consumer_counts,
    node_device_info,
)
from .share_energy_backfill import async_initial_share_energy_total
from .tree_builder import unmeasured_power_entity_id

from .const import (
    BATTERY_TIME_TO_EMPTY_ENTITY_ID,
    BATTERY_TIME_TO_FULL_ENTITY_ID,
    CONSUMPTION_TOTAL_ENTITY_ID,
    DOMAIN,
    GRID_EXPORT_PRICE_ENTITY_ID,
    GRID_IMPORT_PRICE_ENTITY_ID,
    HOUSE_CONSUMPTION_ENTITY_ID,
    PRODUCTION_TOTAL_ENTITY_ID,
    SIGNAL_FORECAST_PUBLISHED,
    SIGNAL_LIVE_TICK,
    SLOT_ALIGNED_REFRESH_REASON,
    SNOW_COVER_SENSOR_ENTITY_ID,
    SOLAR_REMAINING_TODAY_ENERGY_ENTITY_ID,
    entry_signal,
    house_consumption_phase_entity_id,
)

#: A change too small for a sensor's own step is published on the first tick
#: this long after its last publication.
_HYSTERESIS_MAX_GAP_S: float = 30.0
#: A finish time that moves this much is published at once: the larger of the
#: two, the fraction being of the remaining time.
_BATTERY_TIME_STEP_S: float = 60.0
_BATTERY_TIME_STEP_FRACTION: float = 0.05
#: A source ratio that moves this many percentage points is published at once.
_SOURCE_RATIO_STEP_PCT: float = 1.0


class _HelmanDeviceEntity(SensorEntity):
    """Base for every Helman sensor.

    Puts the entity on its ``_device_node``'s ``Helman <Node>`` device, or on
    the consumer device ``binding`` names, and names it through
    ``has_entity_name`` + ``translation_key`` so nothing falls back to a
    device-class name and nothing bakes a device name into its own friendly
    name -- the device supplies that prefix instead.
    """

    _attr_has_entity_name = True
    _device_node: str = "house"

    def __init__(
        self, entry: ConfigEntry, *, binding: ConsumerDeviceBinding | None = None
    ) -> None:
        if binding is None:
            self._attr_device_info = node_device_info(entry, self._device_node)
        else:
            binding.apply(self)
        self._entry_id = entry.entry_id

    def _async_subscribe(self, signal: str, target: Callable[..., None]) -> None:
        """Connect ``target`` to this entry's ``signal`` until the entity is removed."""
        self.async_on_remove(
            async_dispatcher_connect(
                self.hass, entry_signal(signal, self._entry_id), target
            )
        )


class _HelmanLiveSensor(_HelmanDeviceEntity):
    """A sensor the coordinator's live tick sends its value to.

    The value is looked up under ``_live_key``, the default entity id, fixed at
    construction so a user's rename of the entity cannot detach it.
    """

    _live_key: str

    async def async_added_to_hass(self) -> None:
        await super().async_added_to_hass()
        self._async_subscribe(SIGNAL_LIVE_TICK, self._async_live_tick)

    @callback
    def _async_live_tick(self, values: Mapping[str, Any]) -> None:
        if self._live_key in values:
            self.update_value(values[self._live_key])


class _HelmanPublishedSensor(_HelmanDeviceEntity):
    """A sensor whose value the coordinator holds, written when a forecast refresh publishes.

    The signal fires for every refresh reason (startup, solar_bias_changed, ...),
    not only the slot-aligned (:00/:15/:30/:45) one. The battery and grid
    current-slot subclasses filter on ``SLOT_ALIGNED_REFRESH_REASON``, which is
    what makes their recorded history a stair-step of what was believed about
    each slot before it began, and what lands a price change and its
    publication in the same slot.
    """

    async def async_added_to_hass(self) -> None:
        await super().async_added_to_hass()
        self._async_subscribe(SIGNAL_FORECAST_PUBLISHED, self._async_forecast_published)

    @callback
    def _async_forecast_published(self, reason: str) -> None:
        self.async_write_ha_state()


async def async_setup_entry(
    hass: HomeAssistant,
    entry: ConfigEntry,
    async_add_entities: AddEntitiesCallback,
) -> None:
    coordinator = entry.runtime_data

    tree = await coordinator.get_device_tree()

    battery_entities = read_battery_entities(coordinator.config)
    required_battery_ids = [
        v for k, v in battery_entities.items()
        if k in {"remaining_energy", "capacity", "min_soc", "max_soc"} and v
    ]

    # The unmeasured and share sensors follow the device tree, so the
    # coordinator adds them now and again on every tree rebuild. Their
    # bindings share one consumer count per tree build, not one per entity.
    counts_by_tree: dict[str, Any] = {}

    def binding(**consumer: Any) -> ConsumerDeviceBinding:
        if counts_by_tree.get("tree") is not coordinator.tree_index:
            counts_by_tree.update(
                tree=coordinator.tree_index,
                counts=foreign_device_consumer_counts(hass, entry, coordinator.config),
            )
        return consumer_device_binding(
            hass, entry, coordinator.config, counts=counts_by_tree["counts"], **consumer
        )

    coordinator.set_entity_factory(
        async_add_entities,
        {
            "unmeasured": lambda node_id, parent_id: [
                HelmanUnmeasuredPowerSensor(
                    entry,
                    node_id,
                    parent_id,
                    binding=None
                    if node_id == "house"
                    else binding(meter_entity_id=node_id),
                )
            ],
            "share": lambda node_id, entity_id, name: _share_sensors(
                entry,
                node_id,
                entity_id,
                binding(device_id=node_id, fallback_name=name),
            ),
        },
    )

    async_add_entities(
        [
            HelmanBatteryTimeSensor(entry, required_battery_ids, "charging"),
            HelmanBatteryTimeSensor(entry, required_battery_ids, "discharging"),
            HelmanConsumptionTotalSensor(entry),
            HelmanProductionTotalSensor(entry),
        ]
        + [
            HelmanHousePhasePowerSensor(entry, phase)
            for phase in (None, 1, 2, 3)
        ]
        + [
            HelmanSourceRatioSensor(entry, node["sourceType"])
            for node in tree.get("sources", [])
            if node.get("ratioSensorId") and node.get("powerSensorId") and node.get("sourceType")
        ]
        + [
            HelmanSolarForecastEnergySensor(coordinator, entry, "today", day_offset=0),
            HelmanSolarForecastEnergySensor(coordinator, entry, "tomorrow", day_offset=1),
            HelmanSolarForecastEnergySensor(coordinator, entry, "d2", day_offset=2),
            HelmanSolarForecastEnergySensor(coordinator, entry, "d3", day_offset=3),
            HelmanSolarForecastEnergySensor(coordinator, entry, "d4", day_offset=4),
            HelmanSolarForecastEnergySensor(coordinator, entry, "d5", day_offset=5),
            HelmanSolarForecastEnergySensor(coordinator, entry, "d6", day_offset=6),
            HelmanSolarForecastEnergySensor(coordinator, entry, "d7", day_offset=7),
            HelmanSolarForecastRemainingSensor(coordinator, entry),
            HelmanHouseConsumptionForecastCurrentSensor(coordinator, entry),
            HelmanSolarForecastCurrentSensor(coordinator, entry),
            HelmanSolarForecastCurrentProfiledSensor(coordinator, entry),
            HelmanSolarForecastCurrentSnowAwareSensor(coordinator, entry),
            HelmanSolarForecastCurrentCorrectedSensor(coordinator, entry),
            HelmanBatterySocForecastCurrentSensor(coordinator, entry),
            HelmanBatteryNetForecastCurrentSensor(coordinator, entry),
            HelmanGridNetForecastCurrentSensor(coordinator, entry),
            HelmanGridImportForecastCurrentSensor(coordinator, entry),
            HelmanGridExportForecastCurrentSensor(coordinator, entry),
            HelmanGridImportPriceSensor(coordinator, entry),
            HelmanGridExportPriceSensor(coordinator, entry),
        ]
    )
    # Only while snow cover is active; a config save reloads the entry, and
    # set_entity_factory drops the sensor's registry row while it is not.
    if coordinator.snow_cover is not None:
        async_add_entities([HelmanSolarSnowCoverSensor(coordinator, entry)])


def _share_sensors(
    entry: ConfigEntry, device_id: str, entity_id: str, binding: ConsumerDeviceBinding
) -> list[SensorEntity]:
    """A meterless child's share power and share energy, on its device."""
    return [
        HelmanSharePowerSensor(entry, device_id, entity_id, binding=binding),
        HelmanShareEnergySensor(entry, device_id, binding=binding),
    ]


class HelmanBatteryTimeSensor(_HelmanLiveSensor):
    _attr_should_poll = False
    _attr_device_class = SensorDeviceClass.DURATION
    _attr_native_unit_of_measurement = UnitOfTime.MINUTES
    _unrecorded_attributes = frozenset({"target_time", "target_soc"})
    _device_node = "battery"

    def __init__(
        self,
        entry: ConfigEntry,
        required_entity_ids: list[str],
        direction: str,
    ) -> None:
        super().__init__(entry)
        self._required_entity_ids = required_entity_ids
        suffix = "to_full" if direction == "charging" else "to_empty"
        self.entity_id = self._live_key = (
            BATTERY_TIME_TO_FULL_ENTITY_ID
            if direction == "charging"
            else BATTERY_TIME_TO_EMPTY_ENTITY_ID
        )
        self._attr_unique_id = f"{entry.entry_id}_battery_time_{suffix}"
        self._attr_translation_key = f"battery_time_{suffix}"
        self._minutes: float | None = None
        self._target_time_iso: str = ""
        self._target_soc: int | None = None
        self._last_emit_available = False
        self._last_emit_ts: float | None = None

    @property
    def available(self) -> bool:
        if not self.hass:
            return False
        if not self._required_entity_ids:
            # No battery configured — sensor is present but will always show None/idle
            return True
        for entity_id in self._required_entity_ids:
            state = self.hass.states.get(entity_id)
            if state is None or state.state in ("unavailable", "unknown", "none"):
                return False
        return True

    @property
    def native_value(self) -> float | None:
        return round(self._minutes, 1) if self._minutes is not None else None

    @property
    def extra_state_attributes(self) -> dict:
        return {
            "target_time": self._target_time_iso,
            "target_soc": self._target_soc,
        }

    def _should_emit(
        self, minutes: float | None, target_soc: int | None, available: bool, now: float
    ) -> bool:
        if self._last_emit_ts is None:
            return True
        if available != self._last_emit_available or target_soc != self._target_soc:
            return True
        if now - self._last_emit_ts >= _HYSTERESIS_MAX_GAP_S:
            return True
        if minutes is None or self._minutes is None:
            return (minutes is None) != (self._minutes is None)
        # The finish times are compared, not the minutes: a steady countdown
        # moves the minutes on every tick and the finish time not at all.
        moved_s = abs(
            (now + minutes * 60) - (self._last_emit_ts + self._minutes * 60)
        )
        # The smaller remaining time, so the step is as fine when an estimate
        # grows as when it shrinks.
        remaining_s = min(minutes, self._minutes) * 60
        return moved_s >= max(
            _BATTERY_TIME_STEP_S, _BATTERY_TIME_STEP_FRACTION * remaining_s
        )

    def update_value(self, eta: tuple[float | None, str, int | None]) -> None:
        """``eta`` is ``(minutes, target time, target SoC)``."""
        minutes, target_time, target_soc = eta
        # Read live from the battery's entities, so it can change under an
        # estimate that stays ``None``.
        available = self.available
        now = time.monotonic()
        if not self._should_emit(minutes, target_soc, available, now):
            return
        self._last_emit_available = available
        self._last_emit_ts = now
        self._minutes = minutes
        self._target_time_iso = target_time
        self._target_soc = target_soc
        if self.hass is not None:
            self.async_write_ha_state()


class _HelmanDerivedPowerSensor(_HelmanLiveSensor):
    """A power figure the coordinator derives from a parent's own power each tick.

    ``update_value(None)`` publishes ``unavailable``: own power is unknown when
    one of its inputs is, and a figure computed with that input as 0 W would be
    wrong, not merely stale.
    """

    #: A change is published at once from the larger of the two: watts, and a
    #: fraction of the last published value.
    _step_w: float = 5.0
    _step_fraction: float = 0.0

    _attr_should_poll = False
    _attr_device_class = SensorDeviceClass.POWER
    _attr_state_class = SensorStateClass.MEASUREMENT
    _attr_native_unit_of_measurement = "W"

    def __init__(
        self, entry: ConfigEntry, *, binding: ConsumerDeviceBinding | None = None
    ) -> None:
        super().__init__(entry, binding=binding)
        self._value: float | None = None
        self._unavailable = False
        self._emitted = False
        self._last_emit_value: float | None = None
        self._last_emit_ts = 0.0

    @property
    def available(self) -> bool:
        return self.hass is not None and not self._unavailable

    @property
    def native_value(self) -> float | None:
        return round(self._value) if self._value is not None else None

    def _should_emit(self, watts: float | None) -> bool:
        if not self._emitted:
            return True
        last = self._last_emit_value
        if watts is None or last is None:
            return (watts is None) != (last is None)
        if abs(watts - last) >= max(self._step_w, self._step_fraction * last):
            return True
        if time.monotonic() - self._last_emit_ts >= _HYSTERESIS_MAX_GAP_S:
            return True
        return False

    def update_value(self, watts: float | None) -> None:
        if not self._should_emit(watts):
            return
        self._value = watts
        self._unavailable = watts is None
        self._emitted = True
        self._last_emit_value = watts
        self._last_emit_ts = time.monotonic()
        if self.hass is not None:
            self.async_write_ha_state()


class HelmanUnmeasuredPowerSensor(_HelmanDerivedPowerSensor):
    """A metered node's power its children's meters do not account for.

    The house's sits on the house node device; a consumer's on the consumer's
    device (``binding``), which supplies the name of what it is measured off.
    """

    _attr_translation_key = "unmeasured_power"

    def __init__(
        self,
        entry: ConfigEntry,
        node_id: str,
        parent_sensor_id: str | None,
        *,
        binding: ConsumerDeviceBinding | None = None,
    ) -> None:
        super().__init__(entry, binding=binding)
        self._parent_sensor_id = parent_sensor_id
        slug = node_id.removeprefix("sensor.")
        self.entity_id = self._live_key = unmeasured_power_entity_id(node_id)
        self._attr_unique_id = f"{entry.entry_id}_unmeasured_power_{slug}"

    @property
    def available(self) -> bool:
        if not super().available or not self._parent_sensor_id:
            return False
        state = self.hass.states.get(self._parent_sensor_id)
        if state is None or state.state in ("unavailable", "unknown", "none"):
            return False
        try:
            float(state.state)
        except ValueError:
            return False
        return True


class HelmanSharePowerSensor(_HelmanDerivedPowerSensor):
    """A meterless child's share of its parent's own power.

    The parent's own power split among its running meterless children, in the
    ratio of their learned power and capped by the parent's tolerance, while
    this one runs, else 0 W. On the child's device (``binding``), which
    supplies its name.
    """

    _attr_translation_key = "share_power"

    def __init__(
        self,
        entry: ConfigEntry,
        device_id: str,
        entity_id: str,
        *,
        binding: ConsumerDeviceBinding | None = None,
    ) -> None:
        super().__init__(entry, binding=binding)
        self.entity_id = self._live_key = entity_id
        self._attr_unique_id = self.unique_id_for(entry, device_id)

    @staticmethod
    def unique_id_for(entry: ConfigEntry, device_id: str) -> str:
        return f"{entry.entry_id}_share_power_{device_id}"


class HelmanShareEnergySensor(_HelmanLiveSensor, RestoreSensor):
    """A meterless child's share power, accumulated into energy.

    Each live tick sends the kWh its share power delivered over the tick, and
    the sensor adds it to a running total kept across restarts. An unavailable
    share sends nothing, nor does time while Home Assistant is down, so there
    is no catch-up and, share power never being negative, the total never
    decreases.

    It stays ``unavailable`` until the total it continues from is known (see
    :mod:`.share_energy_backfill`): the higher of its restored and last
    recorded totals, or for a new sensor the total T of its statistics'
    back-fill from the share-power sensor's history, so the compiler records
    no competing first state. A failed attempt is retried every
    ``_START_RETRY_SECONDS``.
    """

    _START_RETRY_SECONDS = 300

    _attr_should_poll = False
    _attr_device_class = SensorDeviceClass.ENERGY
    _attr_state_class = SensorStateClass.TOTAL_INCREASING
    _attr_native_unit_of_measurement = UnitOfEnergy.KILO_WATT_HOUR
    _attr_translation_key = "share_energy"

    def __init__(
        self,
        entry: ConfigEntry,
        device_id: str,
        *,
        binding: ConsumerDeviceBinding | None = None,
    ) -> None:
        super().__init__(entry, binding=binding)
        self.entity_id = self._live_key = share_energy_entity_id(device_id)
        self._share_power_unique_id = HelmanSharePowerSensor.unique_id_for(
            entry, device_id
        )
        self._default_source_entity_id = share_power_entity_id(device_id)
        self._attr_unique_id = self.unique_id_for(entry, device_id)
        self._total: float | None = None

    @staticmethod
    def unique_id_for(entry: ConfigEntry, device_id: str) -> str:
        return f"{entry.entry_id}_share_energy_{device_id}"

    @property
    def available(self) -> bool:
        return self.hass is not None and self._total is not None

    @property
    def native_value(self) -> float | None:
        # Hundredths of a kWh: the total is kept unrounded, and a state is
        # written only when this figure moves, not on every tick.
        return round(self._total, 2) if self._total is not None else None

    @property
    def extra_restore_state_data(self) -> SensorExtraStoredData:
        # The unrounded total, so a restart does not move it by the rounding.
        return SensorExtraStoredData(self._total, self.native_unit_of_measurement)

    async def async_added_to_hass(self) -> None:
        await super().async_added_to_hass()
        if self._total is not None:
            # An entity-id rename removes and re-adds this very object: the
            # total it holds is newer than anything stored under either id.
            return
        last = await self.async_get_last_sensor_data()
        try:
            restored = float(last.native_value) if last is not None else None
        except (TypeError, ValueError):
            restored = None
        task = self.hass.async_create_background_task(
            self._async_start(restored), f"helman share energy start {self.entity_id}"
        )
        self.async_on_remove(task.cancel)

    def _source_entity_id(self) -> str:
        """The share-power sensor's entity id: renamed, its statistics follow."""
        return (
            er.async_get(self.hass).async_get_entity_id(
                "sensor", DOMAIN, self._share_power_unique_id
            )
            or self._default_source_entity_id
        )

    async def _async_start(self, restored: float | None) -> None:
        while (
            total := await async_initial_share_energy_total(
                self.hass,
                restored=restored,
                source_entity_id=self._source_entity_id(),
                target_entity_id=self.entity_id,
                store_key=self.unique_id,
            )
        ) is None:
            await asyncio.sleep(self._START_RETRY_SECONDS)
        self._total = total
        self.async_write_ha_state()

    def update_value(self, kwh: float) -> None:
        """Add one tick's ``kwh``; dropped until the starting total is known."""
        if self._total is None:
            return
        published = self.native_value
        self._total += kwh
        if self.native_value != published and self.hass is not None:
            self.async_write_ha_state()


class HelmanHousePhasePowerSensor(_HelmanDerivedPowerSensor):
    """Measured house consumption on one phase, or the sum of the three.

    ``phase`` is ``None`` for the total. Computed by the coordinator from the
    inverter profile's telemetry, so without a profile it publishes
    ``unavailable``.
    """

    _step_w = 20.0
    _step_fraction = 0.02

    def __init__(self, entry: ConfigEntry, phase: int | None) -> None:
        super().__init__(entry)
        suffix = "" if phase is None else f"_l{phase}"
        self.entity_id = self._live_key = (
            HOUSE_CONSUMPTION_ENTITY_ID
            if phase is None
            else house_consumption_phase_entity_id(phase)
        )
        self._attr_unique_id = f"{entry.entry_id}_house_consumption_power{suffix}"
        self._attr_translation_key = f"house_consumption_power{suffix}"


class HelmanConsumptionTotalSensor(_HelmanDerivedPowerSensor):
    _step_w = 10.0
    _step_fraction = 0.02

    def __init__(self, entry: ConfigEntry) -> None:
        super().__init__(entry)
        self.entity_id = self._live_key = CONSUMPTION_TOTAL_ENTITY_ID
        self._attr_unique_id = f"{entry.entry_id}_consumer_total_power"
        self._attr_translation_key = "consumer_total_power"


class HelmanProductionTotalSensor(_HelmanDerivedPowerSensor):
    """Despite the class name, this sums every non-virtual *source* node --
    solar, battery discharge and grid import alike -- so it is what supplies
    the house, not what it produces. See ``LivePowerTracker._compute_production_total``.
    The entity id and name say "supply"; only the class name still says
    "production", since renaming it is not part of this change.
    """

    _step_w = 10.0
    _step_fraction = 0.02

    def __init__(self, entry: ConfigEntry) -> None:
        super().__init__(entry)
        self.entity_id = self._live_key = PRODUCTION_TOTAL_ENTITY_ID
        self._attr_unique_id = f"{entry.entry_id}_house_supply_power"
        self._attr_translation_key = "house_supply_power"


class HelmanSourceRatioSensor(_HelmanLiveSensor):
    _attr_should_poll = False
    _attr_state_class = SensorStateClass.MEASUREMENT
    _attr_native_unit_of_measurement = "%"

    def __init__(self, entry: ConfigEntry, source_type: str) -> None:
        self._device_node = source_type
        super().__init__(entry)
        self._attr_unique_id = f"{entry.entry_id}_{source_type}_source_ratio"
        self._attr_translation_key = f"{source_type}_source_ratio"
        self.entity_id = self._live_key = f"sensor.helman_{source_type}_source_ratio"
        self._value: float | None = None
        self._last_emit_ts = 0.0

    @property
    def native_value(self) -> float | None:
        return self._value

    def _should_emit(self, pct: float) -> bool:
        last = self._value
        if last is None:
            return True
        # Reaching or leaving 0 changes which sources the cards colour.
        if (pct == 0) != (last == 0):
            return True
        # Rounded again, so an exact step is not lost to floating point.
        if round(abs(pct - last), 1) >= _SOURCE_RATIO_STEP_PCT:
            return True
        return time.monotonic() - self._last_emit_ts >= _HYSTERESIS_MAX_GAP_S

    def update_value(self, pct: float) -> None:
        pct = round(pct, 1)
        if not self._should_emit(pct):
            return
        self._value = pct
        self._last_emit_ts = time.monotonic()
        if self.hass is not None:
            self.async_write_ha_state()


class HelmanSolarForecastEnergySensor(_HelmanPublishedSensor):
    _attr_should_poll = False
    _attr_device_class = SensorDeviceClass.ENERGY
    _attr_native_unit_of_measurement = "kWh"
    _device_node = "solar"

    def __init__(
        self,
        coordinator,
        entry: ConfigEntry,
        key: str,
        *,
        day_offset: int,
    ) -> None:
        super().__init__(entry)
        self._coordinator = coordinator
        self._day_offset = day_offset
        self.entity_id = f"sensor.helman_solar_forecast_{key}"
        self._attr_unique_id = f"{entry.entry_id}_solar_forecast_{key}"
        self._attr_translation_key = f"solar_forecast_{key}"

    @property
    def available(self) -> bool:
        return self._coordinator.get_solar_forecast_day_total(self._day_offset) is not None

    @property
    def native_value(self) -> float | None:
        return self._coordinator.get_solar_forecast_day_total(self._day_offset)


class HelmanSolarForecastRemainingSensor(_HelmanPublishedSensor):
    _attr_should_poll = False
    _attr_device_class = SensorDeviceClass.ENERGY
    _attr_native_unit_of_measurement = "kWh"
    _device_node = "solar"

    def __init__(self, coordinator, entry: ConfigEntry) -> None:
        super().__init__(entry)
        self._coordinator = coordinator
        self.entity_id = SOLAR_REMAINING_TODAY_ENERGY_ENTITY_ID
        self._attr_unique_id = f"{entry.entry_id}_solar_forecast_today_remaining"
        self._attr_translation_key = "solar_forecast_today_remaining"

    @property
    def available(self) -> bool:
        return self._coordinator.get_solar_forecast_today_remaining() is not None

    @property
    def native_value(self) -> float | None:
        return self._coordinator.get_solar_forecast_today_remaining()


class HelmanSolarSnowCoverSensor(_HelmanPublishedSensor):
    """The share of the array's production snow takes away, % (#796).

    The overall cover, ``Σ share × cover`` over the strings; the attributes
    carry each string's cover, the open episode and the expected clear time.
    Written on every forecast refresh, which a snow button press triggers.
    """

    _attr_should_poll = False
    _attr_state_class = SensorStateClass.MEASUREMENT
    _attr_native_unit_of_measurement = "%"
    _attr_icon = "mdi:snowflake"
    _device_node = "solar"

    def __init__(self, coordinator, entry: ConfigEntry) -> None:
        super().__init__(entry)
        self._coordinator = coordinator
        self.entity_id = SNOW_COVER_SENSOR_ENTITY_ID
        self._attr_unique_id = f"{entry.entry_id}_solar_snow_cover"
        self._attr_translation_key = "solar_snow_cover"

    @property
    def native_value(self) -> float:
        return self._coordinator.snow_cover.overall_percent

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        return self._coordinator.snow_cover.attributes


class HelmanHouseConsumptionForecastCurrentSensor(_HelmanPublishedSensor):
    """Publishes the forecasted house consumption for the *current* 15-min slot.

    The state value is the slot's energy expressed in Wh-per-hour (i.e. W).
    A slot forecast of 250 Wh is published as `1000` because 250 Wh / 0.25 h = 1000 Wh/h.
    Reading the recorder history of this entity over a past day yields a stair-step
    series of past forecast values, one step per slot.

    ``force_update`` is on for that reason and not as a habit: Home Assistant
    writes no state row when the value is unchanged, so a flat stretch of the
    forecast would leave the archive with no row for any of its slots, and
    :func:`resolve_forecast_slot_values` would have to reconstruct them from
    whatever value was standing before. That reconstruction is what a dropout
    across a slot boundary breaks. With a row per beat the claim above is true
    as written, and the hold is a fallback for real gaps rather than the normal
    path.
    """

    _attr_should_poll = False
    _attr_force_update = True
    _attr_device_class = SensorDeviceClass.POWER
    _attr_state_class = SensorStateClass.MEASUREMENT
    _attr_native_unit_of_measurement = "W"

    def __init__(self, coordinator, entry: ConfigEntry) -> None:
        super().__init__(entry)
        self._coordinator = coordinator
        self.entity_id = "sensor.helman_house_consumption_forecast_current"
        self._attr_unique_id = f"{entry.entry_id}_house_consumption_forecast_current"
        self._attr_translation_key = "house_consumption_forecast_current"

    @property
    def available(self) -> bool:
        return self._coordinator.get_house_consumption_forecast_current_w() is not None

    @property
    def native_value(self) -> float | None:
        value = self._coordinator.get_house_consumption_forecast_current_w()
        if value is None:
            return None
        return round(value, 1)


class _HelmanSolarForecastCurrentSensorBase(_HelmanPublishedSensor):
    """The solar forecast for the *current* 15-minute slot, as energy.

    The number is the slot's own Wh — the same quantity, and the same figure,
    the inspector draws for that slot. It deliberately carries **no device
    class**, which looks like an omission and is not: Home Assistant permits
    ``SensorDeviceClass.ENERGY`` only alongside ``TOTAL`` or
    ``TOTAL_INCREASING`` (``sensor/const.py``), both of which describe a
    cumulative meter. This value rises and falls with the sun, so declaring one
    would have the recorder read every decrease as a meter reset and every
    increase as consumption.

    Nothing is lost by leaving it off. Statistics are gated on ``state_class``,
    and the recorder's ``_get_unit_class`` falls back to the *unit* when there
    is no device class, so ``Wh`` still resolves to the energy unit class and
    the series still converts.

    The alternative was to publish average power instead — a slot's 250 Wh is
    1000 W held for a quarter hour — which is what
    ``HelmanHouseConsumptionForecastCurrentSensor`` does and what this did
    first. It buys an overlay against live inverter
    power and costs the thing that matters more here: a reader comparing this
    against the inspector, or against the forecast attribute it comes from,
    would find neither number anywhere.

    The value is written on the slot-aligned refresh, so the recorded history is
    a stair-step of what the provider said about each slot *while that slot had
    not yet begun* — the same measurement the bias trainer is fitted to, and the
    reason this entity can replace a Helman-owned archive of it.

    That archive claim is only true because ``force_update`` is on. Home
    Assistant writes no state row for an unchanged value, so without it a flat
    stretch — an evening at zero, most obviously — records nothing at all, and
    :func:`resolve_forecast_slot_values` has to reconstruct every one of those
    slots from the value standing before them. A dropout landing across a slot
    boundary then blanks a slot that was forecast perfectly well. Writing a row
    on every beat, changed or not, is what makes the history *be* the record.
    """

    _attr_should_poll = False
    _attr_force_update = True
    _attr_state_class = SensorStateClass.MEASUREMENT
    _attr_native_unit_of_measurement = "Wh"
    _device_node = "solar"

    def __init__(self, coordinator, entry: ConfigEntry, key: str) -> None:
        super().__init__(entry)
        self._coordinator = coordinator
        self.entity_id = f"sensor.helman_solar_forecast_{key}"
        self._attr_unique_id = f"{entry.entry_id}_solar_forecast_{key}"
        self._attr_translation_key = f"solar_forecast_{key}"

    def _read(self) -> float | None:
        raise NotImplementedError

    @property
    def available(self) -> bool:
        return self._read() is not None

    @property
    def native_value(self) -> float | None:
        value = self._read()
        # Two decimals, not one: the source publishes slot energies like
        # 1244.25 Wh, and this entity is what the trainer reads its own past
        # from. Rounding harder here would quietly move the numbers the fit is
        # built on -- which publishing as power did not, a watt being a quarter
        # the size of a watt-hour per slot and so one decimal further along.
        return None if value is None else round(value, 2)


class HelmanSolarForecastCurrentSensor(_HelmanSolarForecastCurrentSensorBase):
    """The raw, pre-correction forecast for the current slot.

    This is the entity the bias trainer reads its own past from. It must stay
    raw: fitting a profile against an already corrected forecast folds the
    previous profile into the next one and the correction compounds run over
    run.
    """

    def __init__(self, coordinator, entry: ConfigEntry) -> None:
        super().__init__(coordinator, entry, "current")

    def _read(self) -> float | None:
        return self._coordinator.get_solar_forecast_current_wh("raw")


class HelmanSolarForecastCurrentProfiledSensor(_HelmanSolarForecastCurrentSensorBase):
    """The same slot after the learned slot profile, before snow (#805).

    Recorded so a past day shows the profile in force then, not today's. Read
    back for display only, never an input to anything Helman computes.
    """

    def __init__(self, coordinator, entry: ConfigEntry) -> None:
        super().__init__(coordinator, entry, "current_profiled")

    def _read(self) -> float | None:
        return self._coordinator.get_solar_forecast_current_wh("profiled")


class HelmanSolarForecastCurrentSnowAwareSensor(_HelmanSolarForecastCurrentSensorBase):
    """The same slot after the profile and the snow cover, before the live day ratio (#805).

    Recorded for display only, like the profiled one.
    """

    def __init__(self, coordinator, entry: ConfigEntry) -> None:
        super().__init__(coordinator, entry, "current_snow_aware")

    def _read(self) -> float | None:
        return self._coordinator.get_solar_forecast_current_wh("snow_aware")


class HelmanSolarForecastCurrentCorrectedSensor(_HelmanSolarForecastCurrentSensorBase):
    """The same slot after every correction: profile, snow and the live day ratio.

    The final forecast the planner acts on. Its history is read back for display
    -- the inspector's past-day forecast band is what this recorded (#805) -- and
    is still deliberately never an input to anything Helman computes.
    """

    def __init__(self, coordinator, entry: ConfigEntry) -> None:
        super().__init__(coordinator, entry, "current_corrected")

    def _read(self) -> float | None:
        return self._coordinator.get_solar_forecast_current_wh("final")


class _HelmanBatteryForecastCurrentSensorBase(_HelmanPublishedSensor):
    """One of the five battery-simulation forecast series for the *current* slot.

    Together these retire ``BatteryForecastHistoryStore``: the battery forecast
    snapshot only ever spans from the current slot forward, so once a slot has
    elapsed nothing else recorded what was predicted for it. Each sensor is
    written on the slot-aligned refresh and carries ``force_update``, so its
    recorder history *is* that archive — exactly the move
    ``_HelmanSolarForecastCurrentSensorBase`` makes for the solar forecast, and
    for the same reason. Without ``force_update`` Home Assistant writes no row
    for an unchanged value, and these are precisely the series that sit flat:
    the grid net forecast pinned at ``0.0`` through an evening with no expected
    flow would record nothing across the whole stretch, leaving
    :func:`resolve_forecast_slot_values` to reconstruct every slot in it from a
    held value that any dropout clears.

    **The entity ids name the quantity, not this subsystem** — ``grid_export``,
    not ``battery_forecast_grid_export`` — following the repo convention
    (``solar_forecast_current``, ``house_consumption_forecast_current``). Three
    of the five are grid flows that only fall out of the battery simulation, and
    a ``battery_forecast_`` prefix on those tells a user nothing they can act on
    (and ``battery_forecast_battery_net`` stutters). The class names and the
    coordinator accessor keep the source-describing prefix because they are not
    a public contract; the ids are, so do not re-prefix them.

    The four Wh members carry **no device class** for the reason that base class
    sets out in full: ``SensorDeviceClass.ENERGY`` is permitted only alongside
    ``TOTAL``/``TOTAL_INCREASING``, both of which describe a cumulative meter,
    and these values rise and fall — two of them are signed. Nothing is lost,
    because the recorder's unit fallback still resolves ``Wh`` to the energy
    unit class. The SoC member is an ordinary ``BATTERY`` percentage.

    Each subclass names the key it reads out of
    :meth:`HelmanCoordinator.get_battery_forecast_current`, which is the one
    place the snapshot-to-series derivation lives now that the store is gone.
    """

    _attr_should_poll = False
    _attr_force_update = True
    _attr_state_class = SensorStateClass.MEASUREMENT

    #: The key this sensor reads out of the coordinator accessor's map.
    _snapshot_key: str
    _device_node = "battery"

    def __init__(self, coordinator, entry: ConfigEntry, entity_key: str) -> None:
        super().__init__(entry)
        self._coordinator = coordinator
        self.entity_id = f"sensor.helman_{entity_key}"
        self._attr_unique_id = f"{entry.entry_id}_{entity_key}"
        self._attr_translation_key = entity_key

    @callback
    def _async_forecast_published(self, reason: str) -> None:
        # Only on the slot-aligned rebuild, unlike every other published
        # sensor. An off-beat rebuild re-stamps the snapshot's first series
        # entry partway through the slot, so its value covers only the slot's
        # remainder; the raw-state reader passes that revision over, but HA's
        # time-weighted hourly ``mean`` -- which a purged day reads back --
        # would be dragged low by it and the error would outlive the raw
        # states. See ``SLOT_ALIGNED_REFRESH_REASON``.
        if reason == SLOT_ALIGNED_REFRESH_REASON:
            self.async_write_ha_state()

    def _read(self) -> float | None:
        values = self._coordinator.get_battery_forecast_current()
        if not isinstance(values, dict):
            return None
        return values.get(self._snapshot_key)

    @property
    def available(self) -> bool:
        return self._read() is not None

    @property
    def native_value(self) -> float | None:
        value = self._read()
        # Two decimals, matching the sibling solar current-slot entity: the
        # source publishes slot energies at that precision and this is what a
        # history card draws them from.
        return None if value is None else round(value, 2)


class HelmanBatterySocForecastCurrentSensor(_HelmanBatteryForecastCurrentSensorBase):
    """The forecast state of charge at the current slot."""

    _attr_device_class = SensorDeviceClass.BATTERY
    _attr_native_unit_of_measurement = "%"
    _snapshot_key = "socPct"

    def __init__(self, coordinator, entry: ConfigEntry) -> None:
        super().__init__(coordinator, entry, "battery_soc_forecast_current")


class HelmanBatteryNetForecastCurrentSensor(
    _HelmanBatteryForecastCurrentSensorBase
):
    """Net battery energy forecast for the current slot, positive when charging."""

    _attr_native_unit_of_measurement = "Wh"
    _snapshot_key = "batteryNetWh"

    def __init__(self, coordinator, entry: ConfigEntry) -> None:
        super().__init__(coordinator, entry, "battery_net_forecast_current")


class HelmanGridNetForecastCurrentSensor(
    _HelmanBatteryForecastCurrentSensorBase
):
    """Net grid energy forecast for the current slot, positive when exporting."""

    _attr_native_unit_of_measurement = "Wh"
    _snapshot_key = "gridNetWh"
    _device_node = "grid"

    def __init__(self, coordinator, entry: ConfigEntry) -> None:
        super().__init__(coordinator, entry, "grid_net_forecast_current")


class HelmanGridImportForecastCurrentSensor(
    _HelmanBatteryForecastCurrentSensorBase
):
    """Forecast grid import for the current slot, kept beside the net so a slot
    that both imports and exports — and money, which prices each side at its own
    rate — is not left to reconstruct it."""

    _attr_native_unit_of_measurement = "Wh"
    _snapshot_key = "gridImportWh"
    _device_node = "grid"

    def __init__(self, coordinator, entry: ConfigEntry) -> None:
        super().__init__(coordinator, entry, "grid_import_forecast_current")


class HelmanGridExportForecastCurrentSensor(
    _HelmanBatteryForecastCurrentSensorBase
):
    """Forecast grid export for the current slot, the counterpart of the import
    side above."""

    _attr_native_unit_of_measurement = "Wh"
    _snapshot_key = "gridExportWh"
    _device_node = "grid"

    def __init__(self, coordinator, entry: ConfigEntry) -> None:
        super().__init__(coordinator, entry, "grid_export_forecast_current")


class HelmanGridImportPriceSensor(_HelmanPublishedSensor):
    """Publishes the grid import rate that applies right now.

    Helman derives this rate from the ``import_price_windows`` config table and
    is therefore its only source — no entity anywhere else holds it, so once a
    slot elapses there would be no record of what it cost. Publishing it as an
    ordinary sensor hands that job to the recorder, which is the component whose
    whole purpose is archiving sensor states; the inspector then samples this
    entity's history back at slot boundaries, the same pairing
    ``HelmanHouseConsumptionForecastCurrentSensor`` already uses.

    No device class. ``SensorDeviceClass.MONETARY`` describes an accumulating
    cost, and this is a rate — a price per kilowatt-hour, which does not add up
    over time. The unit comes from the config rather than being fixed here,
    since the tariff names its own currency.
    """

    _attr_should_poll = False
    _attr_state_class = SensorStateClass.MEASUREMENT
    _device_node = "grid"

    def __init__(self, coordinator, entry: ConfigEntry) -> None:
        super().__init__(entry)
        self._coordinator = coordinator
        self.entity_id = GRID_IMPORT_PRICE_ENTITY_ID
        self._attr_unique_id = f"{entry.entry_id}_grid_import_price"
        self._attr_translation_key = "grid_import_price"

    @property
    def available(self) -> bool:
        return self._coordinator.get_grid_import_price_current() is not None

    @property
    def native_value(self) -> float | None:
        return self._coordinator.get_grid_import_price_current()

    @property
    def native_unit_of_measurement(self) -> str | None:
        return self._coordinator.get_grid_import_price_unit()


class HelmanGridExportPriceSensor(_HelmanPublishedSensor):
    """Mirrors the configured sell-price entity so the recorder archives the rate.

    The counterpart of :class:`HelmanGridImportPriceSensor`, and it exists for a
    neighbouring reason rather than the same one. The import rate has no entity
    at all behind it; the export rate does -- a third-party spot-price entity --
    but that entity typically declares no ``state_class``, so Home Assistant
    never compiles long-term statistics for it. The aggregate month and year
    views price history hour by hour off exactly those statistics, so an export
    could not be valued at all: every bucket reported no gain, honestly and
    uselessly.

    Publishing the same number under an entity Helman owns, with
    ``state_class = MEASUREMENT``, hands the archiving to the recorder for good.
    It also survives what the configured entity cannot promise: an upstream
    rename, or a change of ``state_class``, cannot silently empty the series
    Helman prices from.

    It also carries the source's forward prices: the ingested timestamp-keyed
    schedule is republished here as `extra_state_attributes`, under the
    source's own key text, so a consumer that wants tomorrow's prices reads
    Helman rather than going back to the configured entity itself. Only the
    price data is copied -- the unique ID, translation key, friendly name and
    `state_class` stay Helman's own.

    No device class, and the unit is taken from the mirrored entity rather than
    fixed -- both for the reasons spelled out on the import sensor.
    """

    _attr_should_poll = False
    _attr_state_class = SensorStateClass.MEASUREMENT
    _device_node = "grid"

    def __init__(self, coordinator, entry: ConfigEntry) -> None:
        super().__init__(entry)
        self._coordinator = coordinator
        self.entity_id = GRID_EXPORT_PRICE_ENTITY_ID
        self._attr_unique_id = f"{entry.entry_id}_grid_export_price"
        self._attr_translation_key = "grid_export_price"

    @property
    def available(self) -> bool:
        # "A price or a schedule", not "a price": Home Assistant merges
        # `extra_state_attributes` into a state only while the entity is
        # available, so gating on the price alone would drop tomorrow's
        # published prices exactly when today's price went missing. Unavailable
        # here therefore means the source told us nothing at all; with a
        # schedule but no price the state reads `unknown`, which long-term
        # statistics skip the same way.
        return (
            self._coordinator.get_grid_export_price_current() is not None
            or bool(self._coordinator.get_grid_export_price_schedule())
        )

    @property
    def native_value(self) -> float | None:
        return self._coordinator.get_grid_export_price_current()

    @property
    def native_unit_of_measurement(self) -> str | None:
        return self._coordinator.get_grid_export_price_unit()

    @property
    def extra_state_attributes(self) -> dict[str, float]:
        """The ingested export prices, under the source's own attribute keys.

        Read straight off the coordinator's owned channel -- never rebuilt from
        the configured entity here -- so this map and the forecast points the
        backend prices from are two renderings of one reading. Returned whole
        on every write, which is what makes a timestamp the source dropped, or
        a whole schedule left by a provider the configuration has replaced,
        disappear rather than linger beside the new one.
        """
        return self._coordinator.get_grid_export_price_schedule()
