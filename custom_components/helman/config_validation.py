from __future__ import annotations

import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any

from .automation.config import (
    AutomationConfigError,
    read_automation_config,
    reject_unknown_automation_keys,
)
from .automation.ev_hold_watcher import solar_power_entity_id
from .automation.ev_solar_watcher import house_power_entity_id
from .automation.optimizer import build_optimizer
from .automation.spec import OPTIMIZER_SPECS
from .appliances.config import (
    build_appliances_runtime_registry,
    read_device_appliance,
)
from .appliances.errors import ApplianceConfigError
from .battery_state import describe_battery_entity_config_issue
from .grid_price_forecast_builder import (
    GridImportPriceConfigError,
    read_grid_import_price_config,
)
from .controllables.config import (
    CONTROLLABLE_ID_INVERTER,
    DEVICE_PHASES,
    DISTRIBUTION_LINES,
    ROOM_CIRCUITS,
    device_children,
    distribution_box_feeds,
    ev_charger_power_entity_ids,
    find_inverter_device,
    is_schedulable,
    iter_device_paths,
    mode_control_entity,
    own_meter,
    peek_controllable_id,
    peek_controllable_kind,
    read_controllable_kinds_by_id,
    read_distribution_boxes,
    read_groupings,
    read_schedulable_ids,
    running_signal,
    share_sensor_slug,
    SWITCH_CONTROL_DOMAINS,
)
from .controllables.spec import (
    CONTROLLABLE_KIND_EV_CHARGER,
    CONTROLLABLE_KIND_INVERTER,
    KNOWN_CONTROLLABLE_KINDS,
    appliance_controllable_kinds,
)
from .scheduling.schedule import (
    INVERTER_ACTION_KINDS,
    describe_schedule_control_config_issue,
)
from .const import (
    EV_SOLAR_CHARGING_KIND,
    HOUSE_MODE_NORMAL,
    RETIRED_ENERGY_NODE_TEXT_KEYS,
    RETIRED_UI_TEXT_KEYS,
    SOLAR_BIAS_AGGREGATION_METHODS,
)
from .consumption_forecast_builder import read_house_modes
from .house_modes import HouseMode, expand_off_modes
from .power_polarity import POWER_POLARITY_KEY, POWER_POLARITY_OPTIONS
from .vendors import PROFILE_KEY, PROFILES as VENDOR_PROFILES

#: The config keys config versions 7 and 20 retired. Named here so the save path
#: can refuse them by name instead of silently ignoring a user's hand-edited
#: YAML: load refuses any document older than v32, so these only come back by
#: hand, and telling the user what a key is called now beats dropping it.
_RETIRED_CONFIG_KEYS = ("appliances", "scheduler", "controllables")

#: Where config version 32 moved the live-history settings, old dotted path to
#: new, under both their v18 ``visualization`` home and their pre-v18 top-level
#: spelling. Same reasoning as ``_RETIRED_CONFIG_KEYS``: the save path names the
#: old spellings rather than ignoring them.
_RELOCATED_RECENT_POWER_HISTORY_KEYS = {
    f"{prefix}{old_key}": f"data_and_learning.recent_power_history.{new_key}"
    for prefix in ("", "visualization.")
    for old_key, new_key in (
        ("history_bucket_duration", "sampling_interval_seconds"),
        ("history_buckets", "samples"),
    )
}

#: The group display flags config version 32 retired, at both their v18
#: ``visualization`` home and their pre-v18 top-level spelling: each
#: ``helman-card`` carries its own now.
_RETIRED_DISPLAY_FLAGS = tuple(
    f"{prefix}{key}"
    for prefix in ("", "visualization.")
    for key in ("show_empty_groups", "show_others_group")
)

_RETIRED_UI_TEXT_MESSAGE = "the card localizes this text; remove this key"

#: Where config versions 22 and 26 moved the device-level settings, old dotted
#: path to new. The top-level regex is the v17-era spelling of the same key,
#: and the label texts are refused under both their pre-v18 and their v18 home. Same reasoning as ``_RETIRED_CONFIG_KEYS``.
_RELOCATED_DEVICE_KEYS = {
    "power_sensor_name_cleaner_regex": "devices.name_cleaner_regex",
    "visualization.power_sensor_name_cleaner_regex": "devices.name_cleaner_regex",
    "device_label_text": "devices.groupings",
    "visualization.device_label_text": "devices.groupings",
}

#: The keys the ``devices`` section object holds since config version 25.
_DEVICES_SECTION_KEYS = (
    "consumers",
    "groupings",
    "distribution_boxes",
    "energy_dashboard_sync",
    "name_cleaner_regex",
)

#: What only a top-level device says about its breaker.
_BREAKER_KEYS = ("distribution_box", "breaker", "room_circuit")

#: The action options an inverter's ``controls.mode.options`` may carry, in the
#: order the editor lays them out.
_INVERTER_ACTION_OPTIONS = INVERTER_ACTION_KINDS


@dataclass(frozen=True)
class ValidationIssue:
    section: str
    path: str
    code: str
    message: str

    def to_dict(self) -> dict[str, str]:
        return {
            "section": self.section,
            "path": self.path,
            "code": self.code,
            "message": self.message,
        }


@dataclass
class ValidationReport:
    errors: list[ValidationIssue] = field(default_factory=list)
    warnings: list[ValidationIssue] = field(default_factory=list)

    @property
    def valid(self) -> bool:
        return not self.errors

    def add_error(self, *, section: str, path: str, code: str, message: str) -> None:
        self.errors.append(
            ValidationIssue(section=section, path=path, code=code, message=message)
        )

    def add_warning(
        self, *, section: str, path: str, code: str, message: str
    ) -> None:
        self.warnings.append(
            ValidationIssue(section=section, path=path, code=code, message=message)
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "valid": self.valid,
            "errors": [issue.to_dict() for issue in self.errors],
            "warnings": [issue.to_dict() for issue in self.warnings],
        }


def _warn_unknown_keys(
    block: Mapping[str, Any], *, path: str, section: str,
    allowed: set[str], report: ValidationReport,
) -> None:
    for key in block:
        if key not in allowed:
            key_path = f"{path}.{key}"
            report.add_warning(
                section=section, path=key_path, code="unknown_key",
                message=f"{key_path} is not recognized and will be ignored",
            )


def validate_config_document(config: Mapping[str, Any] | None) -> ValidationReport:
    report = ValidationReport()
    if not isinstance(config, Mapping):
        report.add_error(
            section="root",
            path="config",
            code="invalid_type",
            message="config must be an object",
        )
        return report

    _validate_retired_visualization(config, report)
    _validate_energy_nodes_config(config, report)
    _validate_data_and_learning_config(config, report)
    _validate_controllables_config(config, report)
    _validate_automation_config(config, report)
    return report


def _validate_retired_visualization(
    config: Mapping[str, Any],
    report: ValidationReport,
) -> None:
    """Refuse ``visualization`` (retired in v32) and every spelling of its keys.

    Save refuses them: a hand-edited document that still has them is named
    rather than silently ignored.
    """
    section = "data_and_learning"
    if "visualization" in config:
        report.add_error(
            section=section,
            path="visualization",
            code="relocated_config_key",
            message=(
                "'visualization' was retired; the recent power history settings "
                "moved under data_and_learning.recent_power_history, the group "
                "display flags are set on each Helman card"
            ),
        )
    for old_path, new_path in _RELOCATED_RECENT_POWER_HISTORY_KEYS.items():
        if _has_dotted_path(config, old_path):
            report.add_error(
                section=section,
                path=old_path,
                code="relocated_config_key",
                message=f"{old_path!r} moved; write it as {new_path}",
            )
    for old_path in _RETIRED_DISPLAY_FLAGS:
        if _has_dotted_path(config, old_path):
            report.add_error(
                section=section,
                path=old_path,
                code="retired_config_key",
                message=(
                    f"{old_path!r} is no longer a config key; configure it on "
                    "the Lovelace card"
                ),
            )
    _report_retired_ui_texts(config, "", RETIRED_UI_TEXT_KEYS, section, report)


def _has_dotted_path(config: Mapping[str, Any], path: str) -> bool:
    *parents, key = path.split(".")
    container: Any = config
    for part in parents:
        container = container.get(part) if isinstance(container, Mapping) else None
    return isinstance(container, Mapping) and key in container


def _validate_energy_nodes_config(
    config: Mapping[str, Any],
    report: ValidationReport,
) -> None:
    """The inverter, house, solar, battery and grid blocks, under ``energy_nodes``.

    The four flow nodes moved here in v24, the inverter in v28.

    Save refuses the old ``power_devices`` spelling by name.
    """
    if "power_devices" in config:
        report.add_error(
            section="energy_nodes",
            path="power_devices",
            code="relocated_config_key",
            message="'power_devices' was renamed to 'energy_nodes'",
        )

    raw_energy_nodes = config.get("energy_nodes")
    if raw_energy_nodes is None:
        return
    if not isinstance(raw_energy_nodes, Mapping):
        report.add_error(
            section="energy_nodes",
            path="energy_nodes",
            code="invalid_type",
            message="energy_nodes must be an object",
        )
        return

    for node, raw_node in raw_energy_nodes.items():
        if isinstance(raw_node, Mapping):
            _report_retired_ui_texts(
                raw_node,
                f"energy_nodes.{node}.",
                RETIRED_ENERGY_NODE_TEXT_KEYS,
                "energy_nodes",
                report,
            )
    _validate_inverter_config(config, raw_energy_nodes.get("inverter"), report)
    _validate_house_config(raw_energy_nodes.get("house"), report)
    _validate_solar_config(config, raw_energy_nodes.get("solar"), report)
    _validate_battery_config(config, raw_energy_nodes.get("battery"), report)
    _validate_grid_config(config, raw_energy_nodes.get("grid"), report)


def _validate_inverter_config(
    config: Mapping[str, Any], raw_inverter: Any, report: ValidationReport
) -> None:
    """``energy_nodes.inverter``: the site's one battery inverter, since v28.

    Its id and kind are implied by where it lives, so the mapping holds only
    ``controls`` and ``profile`` (the latter judged by the vendor resolver). It
    is not a consumer: it moves energy rather than drawing it, never nests, is
    always schedulable, belongs to no group, serves no area, is wired to no
    house phase and has no breaker.
    """
    section = "energy_nodes"
    path = "energy_nodes.inverter"
    if raw_inverter is None:
        return
    inverter = _require_mapping(raw_inverter, path, section, report)
    if inverter is None:
        return
    _report_relocated_vendor(inverter, path, section, report)
    for key in ("id", "kind", "name"):
        if key in inverter:
            report.add_error(
                section=section,
                path=f"{path}.{key}",
                code="retired_config_key",
                message=(
                    f"{path}.{key} is not a config key; the inverter's location "
                    "implies its id, kind and name"
                ),
            )
    for key in ("consumption", "children", "schedulable", "groups", "phase", "off_in_modes", "extra_areas", "rest_area", *_BREAKER_KEYS):
        if inverter.get(key) is not None:
            report.add_error(
                section=section,
                path=f"{path}.{key}",
                code=f"{key}_not_allowed",
                message=f"the inverter is not a consumer and takes no {key}",
            )
    _validate_inverter_controllable(config, inverter, path, section, report)


def _report_relocated_vendor(
    device: Mapping[str, Any], path: str, section: str, report: ValidationReport
) -> None:
    """A device's pre-v29 ``vendor`` key, renamed to ``profile``.

    Save refuses the old spelling by name.
    """
    if "vendor" in device:
        report.add_error(
            section=section,
            path=f"{path}.vendor",
            code="relocated_config_key",
            message=(
                f"{path}.vendor was renamed to {path}.{PROFILE_KEY}, its "
                "profile key to id"
            ),
        )


def _report_retired_ui_texts(
    block: Mapping[str, Any],
    prefix: str,
    keys: tuple[str, ...],
    section: str,
    report: ValidationReport,
) -> None:
    """Refuse the card texts v27 retired; see ``RETIRED_UI_TEXT_KEYS``."""
    for key in keys:
        if key in block:
            report.add_error(
                section=section,
                path=f"{prefix}{key}",
                code="retired_config_key",
                message=_RETIRED_UI_TEXT_MESSAGE,
            )


def _validate_data_and_learning_config(
    config: Mapping[str, Any],
    report: ValidationReport,
) -> None:
    """The history-window settings (relocated in v14), under
    ``data_and_learning.solar_bias`` the solar bias correction settings (v19),
    and under ``data_and_learning.recent_power_history`` the live power
    sampling settings (v32).

    A peer of ``energy_nodes``, not nested under it -- these settings are
    read by several entities' history rather than owned by one, which is the
    whole reason they moved. The section was ``training`` until v32, which
    renamed it after the editor tab. The save path refuses their old paths.
    """
    section = "data_and_learning"
    if "training" in config:
        report.add_error(
            section=section,
            path="training",
            code="relocated_config_key",
            message="'training' was renamed to 'data_and_learning'",
        )
    if "training_time" in config:
        report.add_error(
            section=section,
            path="training_time",
            code="relocated_config_key",
            message=(
                "'training_time' moved under 'data_and_learning'; write it as "
                "data_and_learning.training_time"
            ),
        )

    raw_section = config.get("data_and_learning")
    if raw_section is None:
        return
    data_and_learning = _require_mapping(raw_section, "data_and_learning", section, report)
    if data_and_learning is None:
        return
    _warn_unknown_keys(data_and_learning, path="data_and_learning", section=section,
                       allowed={"training_time", "house_consumption", "solar_bias",
                                "recent_power_history"}, report=report)

    _validate_training_time(data_and_learning.get("training_time"), report)

    house_consumption = data_and_learning.get("house_consumption")
    if house_consumption is not None:
        house_consumption_map = _require_mapping(
            house_consumption,
            "data_and_learning.house_consumption",
            section,
            report,
        )
        if house_consumption_map is not None:
            _warn_unknown_keys(house_consumption_map, path="data_and_learning.house_consumption",
                               section=section, allowed={"min_history_days", "training_window_days"}, report=report)
            _validate_optional_positive_int(
                report,
                section,
                "data_and_learning.house_consumption.min_history_days",
                house_consumption_map.get("min_history_days"),
            )
            _validate_optional_positive_int(
                report,
                section,
                "data_and_learning.house_consumption.training_window_days",
                house_consumption_map.get("training_window_days"),
            )
            _validate_window_covers_minimum(
                report,
                section,
                minimum=house_consumption_map.get("min_history_days"),
                minimum_path="data_and_learning.house_consumption.min_history_days",
                window=house_consumption_map.get("training_window_days"),
                window_path="data_and_learning.house_consumption.training_window_days",
            )
            if "modes" in house_consumption_map:
                report.add_error(
                    section=section,
                    path="data_and_learning.house_consumption.modes",
                    code="retired_config_key",
                    message=(
                        "'data_and_learning.house_consumption.modes' moved to "
                        "'energy_nodes.house.modes'"
                    ),
                )

    solar_bias = data_and_learning.get("solar_bias")
    if solar_bias is not None:
        solar_bias_map = _require_mapping(
            solar_bias,
            "data_and_learning.solar_bias",
            section,
            report,
        )
        if solar_bias_map is not None:
            _warn_unknown_keys(solar_bias_map, path="data_and_learning.solar_bias", section=section,
                               allowed={"min_history_days", "max_training_window_days", "min_valid_slot_days",
                                        "enabled", "total_energy_entity_id", "clamp_min", "clamp_max",
                                        "aggregation_method", "max_interpolated_consecutive_slots",
                                        "slot_invalidation", "live_day_ratio", "snow_cover"}, report=report)
            for key in (
                "min_history_days",
                "max_training_window_days",
                "min_valid_slot_days",
            ):
                value = solar_bias_map.get(key)
                if value is None:
                    continue
                path = f"data_and_learning.solar_bias.{key}"
                if isinstance(value, bool) or not isinstance(value, int) or not (
                    1 <= value <= 365
                ):
                    report.add_error(
                        section=section,
                        path=path,
                        code="invalid_range",
                        message=f"{path} must be an integer between 1 and 365",
                    )
            _validate_window_covers_minimum(
                report,
                section,
                minimum=solar_bias_map.get("min_history_days"),
                minimum_path="data_and_learning.solar_bias.min_history_days",
                window=solar_bias_map.get("max_training_window_days"),
                window_path="data_and_learning.solar_bias.max_training_window_days",
            )
            _validate_solar_bias_correction(config, solar_bias_map, report)

    recent_power_history = data_and_learning.get("recent_power_history")
    if recent_power_history is not None:
        history_map = _require_mapping(
            recent_power_history,
            "data_and_learning.recent_power_history",
            section,
            report,
        )
        if history_map is not None:
            _warn_unknown_keys(history_map, path="data_and_learning.recent_power_history",
                               section=section, allowed={"sampling_interval_seconds", "samples"},
                               report=report)
            for key in ("sampling_interval_seconds", "samples"):
                _validate_optional_positive_int(
                    report,
                    section,
                    f"data_and_learning.recent_power_history.{key}",
                    history_map.get(key),
                )


def _validate_window_covers_minimum(
    report: ValidationReport,
    section: str,
    *,
    minimum: object,
    minimum_path: str,
    window: object,
    window_path: str,
) -> None:
    """A minimum a trainer can never reach is a silent no-op, so refuse it.

    The window is the ceiling on what the trainer *asks* the recorder for; the
    minimum is the floor on what it will *trust*. Because no fetch returns rows
    older than the window, a minimum above it can never be met -- the house
    trainer would report ``insufficient_history`` on every run and the solar
    one would omit every slot, both for as long as the config stood. Each value
    is legitimate on its own, which is why nothing else here catches it.

    Only a relation between two integers is judged. Either one absent (the
    default applies), or non-integer (already reported by the per-value check),
    leaves this quiet rather than piling a second error onto the same field.
    """
    if not isinstance(minimum, int) or isinstance(minimum, bool):
        return
    if not isinstance(window, int) or isinstance(window, bool):
        return
    if minimum <= window:
        return
    report.add_error(
        section=section,
        path=minimum_path,
        code="invalid_relation",
        message=(
            f"{minimum_path} ({minimum}) must not exceed {window_path} ({window}); "
            "the trainer never sees history older than its window, so a higher "
            "minimum can never be met"
        ),
    )


def _validate_house_modes(raw: object, section: str, report: ValidationReport) -> None:
    """The house modes besides normal: an id that periods refer to, a name and a look."""
    path = "energy_nodes.house.modes"
    if raw is None:
        return
    if not isinstance(raw, list):
        report.add_error(
            section=section, path=path, code="invalid_type", message=f"{path} must be a list"
        )
        return
    seen: dict[str, set[str]] = {"id": {HOUSE_MODE_NORMAL}, "name": set()}
    for index, raw_mode in enumerate(raw):
        mode_path = f"{path}[{index}]"
        mode = _require_mapping(raw_mode, mode_path, section, report)
        if mode is None:
            continue
        _warn_unknown_keys(
            mode,
            path=mode_path,
            section=section,
            allowed={"id", "name", "icon", "color", "own_forecast", "also_off_from"},
            report=report,
        )
        for key, pattern, wanted in (
            ("icon", r"mdi:[a-z0-9-]+", "an mdi: icon name"),
            ("color", r"#[0-9a-fA-F]{6}", "a colour as #rrggbb"),
        ):
            value = mode.get(key)
            if value is not None and not (
                isinstance(value, str) and re.fullmatch(pattern, value)
            ):
                report.add_error(
                    section=section,
                    path=f"{mode_path}.{key}",
                    code="invalid_format",
                    message=f"{mode_path}.{key} must be {wanted}",
                )
        if not isinstance(mode.get("own_forecast", False), bool):
            report.add_error(
                section=section,
                path=f"{mode_path}.own_forecast",
                code="invalid_type",
                message=f"{mode_path}.own_forecast must be true or false",
            )
        for key, taken in seen.items():
            value = mode.get(key)
            if not _is_non_empty_string(value):
                report.add_error(
                    section=section,
                    path=f"{mode_path}.{key}",
                    code="required",
                    message=f"{mode_path}.{key} must be a non-empty string",
                )
            elif value.strip() in taken:
                report.add_error(
                    section=section,
                    path=f"{mode_path}.{key}",
                    code=f"duplicate_house_mode_{key}",
                    message=(
                        f"'{value}' is reserved for the built-in mode"
                        if key == "id" and value == HOUSE_MODE_NORMAL
                        else f"two house modes have the {key} '{value}'"
                    ),
                )
            else:
                taken.add(value.strip())
    _validate_house_mode_links(raw, path, section, report)


def _validate_house_mode_links(
    raw: list[object], path: str, section: str, report: ValidationReport
) -> None:
    """Each mode's optional ``also_off_from``: other modes, never in a circle."""
    modes = [(f"{path}[{i}]", mode) for i, mode in enumerate(raw) if isinstance(mode, Mapping)]
    ids = [mode.get("id") for _mode_path, mode in modes]
    for mode_path, mode in modes:
        links_path = f"{mode_path}.also_off_from"
        links = mode.get("also_off_from")
        if links is None:
            continue
        if not isinstance(links, list) or not all(isinstance(link, str) for link in links):
            report.add_error(
                section=section,
                path=links_path,
                code="invalid_type",
                message=f"{links_path} must be a list of house mode ids",
            )
            continue
        for link in links:
            if link == HOUSE_MODE_NORMAL:
                problem = "cannot name the built-in mode; it turns no device off"
            elif link == mode.get("id"):
                problem = "cannot name the mode itself"
            elif link not in ids:
                problem = f"names no house mode: {link!r}"
            else:
                continue
            report.add_error(
                section=section,
                path=links_path,
                code="unknown_house_mode",
                message=f"{links_path} {problem}",
            )

    if any(issue.path.startswith(path) for issue in report.errors):
        return
    known = read_house_modes({"energy_nodes": {"house": {"modes": raw}}})
    for (mode_path, _mode), mode in zip(modes, known.values(), strict=True):
        takers = expand_off_modes([mode.id], known)
        if any(link in takers for link in mode.also_off_from):
            report.add_error(
                section=section,
                path=f"{mode_path}.also_off_from",
                code="house_mode_loop",
                message=f"{mode_path}.also_off_from makes the modes take from each other in a circle",
            )


def _validate_house_config(raw_house: object, report: ValidationReport) -> None:
    section = "energy_nodes"
    if raw_house is None:
        return
    house = _require_mapping(raw_house, "energy_nodes.house", section, report)
    if house is None:
        return

    entities = house.get("entities")
    if entities is not None:
        entity_map = _require_mapping(
            entities, "energy_nodes.house.entities", section, report
        )
        if entity_map is not None:
            _validate_optional_entity_id(
                report,
                section,
                "energy_nodes.house.entities.power",
                entity_map.get("power"),
            )
            _validate_power_polarity(report, section, "house", entity_map)

    if "unmeasured_power_title" in house:
        report.add_error(
            section=section,
            path="energy_nodes.house.unmeasured_power_title",
            code="retired_config_key",
            message="the Unmeasured rows use a fixed label; remove this key",
        )

    _validate_house_modes(house.get("modes"), section, report)
    for key in ("mode_switch_delay_ms", "mode_switch_off_pause_s", "mode_switch_on_pause_s"):
        _validate_optional_number(
            report,
            section,
            f"energy_nodes.house.{key}",
            house.get(key),
            integer=True,
            ge=0,
        )

    forecast = house.get("forecast")
    if forecast is None:
        return
    forecast_map = _require_mapping(
        forecast,
        "energy_nodes.house.forecast",
        section,
        report,
    )
    if forecast_map is None:
        return

    _validate_optional_entity_id(
        report,
        section,
        "energy_nodes.house.forecast.total_energy_entity_id",
        forecast_map.get("total_energy_entity_id"),
    )
    for retired_key, new_path in (
        ("min_history_days", "data_and_learning.house_consumption.min_history_days"),
        ("training_window_days", "data_and_learning.house_consumption.training_window_days"),
    ):
        if retired_key in forecast_map:
            report.add_error(
                section=section,
                path=f"energy_nodes.house.forecast.{retired_key}",
                code="retired_config_key",
                message=(
                    f"'energy_nodes.house.forecast.{retired_key}' moved to "
                    f"'{new_path}'"
                ),
            )
    if "deferrable_consumers" in forecast_map:
        report.add_error(
            section=section,
            path="energy_nodes.house.forecast.deferrable_consumers",
            code="retired_config_key",
            message=(
                "'deferrable_consumers' is no longer a config key; a device's "
                "energy is carved out of the house baseline when the device is "
                "'schedulable'"
            ),
        )


def _validate_solar_config(
    config: Mapping[str, Any],
    raw_solar: object,
    report: ValidationReport,
) -> None:
    section = "energy_nodes"
    if raw_solar is None:
        return
    solar = _require_mapping(raw_solar, "energy_nodes.solar", section, report)
    if solar is None:
        return

    entities = solar.get("entities")
    if entities is not None:
        entity_map = _require_mapping(
            entities, "energy_nodes.solar.entities", section, report
        )
        if entity_map is not None:
            _validate_optional_entity_id(
                report,
                section,
                "energy_nodes.solar.entities.power",
                entity_map.get("power"),
            )
            _validate_power_polarity(report, section, "solar", entity_map)
            _validate_optional_entity_id(
                report,
                section,
                "energy_nodes.solar.entities.today_energy",
                entity_map.get("today_energy"),
            )

    forecast = solar.get("forecast")
    if forecast is None:
        return
    forecast_map = _require_mapping(
        forecast,
        "energy_nodes.solar.forecast",
        section,
        report,
    )
    if forecast_map is None:
        return

    _validate_optional_entity_id(
        report,
        section,
        "energy_nodes.solar.forecast.total_energy_entity_id",
        forecast_map.get("total_energy_entity_id"),
    )
    _validate_entity_id_list(
        report,
        section,
        "energy_nodes.solar.forecast.daily_energy_entity_ids",
        forecast_map.get("daily_energy_entity_ids"),
    )
    # The snow cover's one input (#796): hourly precipitation, temperature and
    # condition.
    _validate_optional_entity_id(
        report,
        section,
        "energy_nodes.solar.forecast.weather_entity_id",
        forecast_map.get("weather_entity_id"),
        allowed_domains=("weather",),
    )

    # The correction settings moved into training.solar_bias in v19 (now
    # data_and_learning.solar_bias); save refuses the old block.
    if "bias_correction" in forecast_map:
        report.add_error(
            section=section,
            path="energy_nodes.solar.forecast.bias_correction",
            code="relocated_config_key",
            message=(
                "'energy_nodes.solar.forecast.bias_correction' moved; write its "
                "keys directly under data_and_learning.solar_bias"
            ),
        )


def _validate_solar_bias_correction(
    config: Mapping[str, Any],
    bias_map: Mapping[str, Any],
    report: ValidationReport,
) -> None:
    """The correction settings of ``data_and_learning.solar_bias`` (flattened in v19)."""
    section = "data_and_learning"
    base_path = "data_and_learning.solar_bias"
    _validate_optional_bool(
        report, section, f"{base_path}.enabled", bias_map.get("enabled")
    )
    _validate_optional_entity_id(
        report,
        section,
        f"{base_path}.total_energy_entity_id",
        bias_map.get("total_energy_entity_id"),
    )
    for key, bounds in (
        ("clamp_min", {"ge": 0, "le": 1}),
        ("clamp_max", {"ge": 1, "le": 10}),
    ):
        _validate_optional_number(
            report, section, f"{base_path}.{key}", bias_map.get(key), **bounds
        )

    aggregation_method = bias_map.get("aggregation_method")
    if aggregation_method is not None:
        if not isinstance(aggregation_method, str):
            report.add_error(
                section=section,
                path=f"{base_path}.aggregation_method",
                code="invalid_type",
                message=f"{base_path}.aggregation_method must be a string",
            )
        elif aggregation_method not in SOLAR_BIAS_AGGREGATION_METHODS:
            report.add_error(
                section=section,
                path=f"{base_path}.aggregation_method",
                code="invalid_choice",
                message=f"{base_path}.aggregation_method must be one of {', '.join(SOLAR_BIAS_AGGREGATION_METHODS)}",
            )

    # Keep the historic code for this field while sharing numeric validation.
    numeric_report = ValidationReport()
    _validate_optional_number(
        numeric_report,
        section,
        f"{base_path}.max_interpolated_consecutive_slots",
        bias_map.get("max_interpolated_consecutive_slots"),
        integer=True,
        ge=0,
        le=24,
    )
    if numeric_report.errors:
        report.add_error(
            section=section,
            path=f"{base_path}.max_interpolated_consecutive_slots",
            code="invalid_value",
            message=f"{base_path}.max_interpolated_consecutive_slots must be an integer between 0 and 24",
        )

    slot_invalidation = bias_map.get("slot_invalidation")
    if slot_invalidation is not None:
        slot_path = f"{base_path}.slot_invalidation"
        slot_map = _require_mapping(slot_invalidation, slot_path, section, report)
        if slot_map is not None:
            _warn_unknown_keys(slot_map, path=slot_path, section=section,
                               allowed={"max_battery_soc_percent", "curtailment_max_export_w",
                                        "data_glitch_max_slot_wh", "data_glitch_min_neighbour_forecast_wh",
                                        "curtailment_max_actual_forecast_ratio", "data_glitch_backfill_max_minutes"},
                               report=report)
            max_soc_present = _has_value(slot_map.get("max_battery_soc_percent"))
            for key, bounds in (
                ("max_battery_soc_percent", {"gt": 0, "le": 100}),
                ("curtailment_max_export_w", {"ge": 0}),
                ("data_glitch_max_slot_wh", {"ge": 0}),
                ("data_glitch_min_neighbour_forecast_wh", {"ge": 0}),
                ("curtailment_max_actual_forecast_ratio", {"gt": 0, "le": 1}),
                ("data_glitch_backfill_max_minutes", {"ge": 0}),
            ):
                value = slot_map.get(key)
                if key != "max_battery_soc_percent" or max_soc_present:
                    _validate_optional_number(
                        report, section, f"{slot_path}.{key}", value, **bounds
                    )
            if max_soc_present and not _has_grid_power_entity(config):
                report.add_error(
                    section=section,
                    path=f"{slot_path}.max_battery_soc_percent",
                    code="missing_prerequisite",
                    message=f"{slot_path}.max_battery_soc_percent requires energy_nodes.grid.entities.power",
                )

            if not _has_battery_capacity_entity(config):
                report.add_error(
                    section=section,
                    path=slot_path,
                    code="missing_prerequisite",
                    message=f"{slot_path} requires energy_nodes.battery.entities.capacity",
                )

    live_day_ratio = bias_map.get("live_day_ratio")
    if live_day_ratio is not None:
        live_path = f"{base_path}.live_day_ratio"
        live_map = _require_mapping(live_day_ratio, live_path, section, report)
        if live_map is not None:
            _warn_unknown_keys(live_map, path=live_path, section=section,
                               allowed={"enabled", "full_confidence_share", "min_ratio", "max_ratio"},
                               report=report)
            _validate_optional_bool(
                report, section, f"{live_path}.enabled", live_map.get("enabled")
            )
            for key, bounds in (
                ("full_confidence_share", {"ge": 0.05, "le": 1}),
                ("min_ratio", {"ge": 0.05, "le": 1}),
                ("max_ratio", {"ge": 1, "le": 5}),
            ):
                _validate_optional_number(
                    report, section, f"{live_path}.{key}", live_map.get(key), **bounds
                )
            # min_ratio <= 1 <= max_ratio, so the ranges already keep them ordered.

    snow_cover = bias_map.get("snow_cover")
    if snow_cover is not None:
        snow_path = f"{base_path}.snow_cover"
        snow_map = _require_mapping(snow_cover, snow_path, section, report)
        if snow_map is not None:
            _warn_unknown_keys(snow_map, path=snow_path, section=section,
                               allowed={"enabled", "snow_temperature_c", "full_cover_snowfall_mm",
                                        "melt_per_degree_hour", "clearing_per_sun_hour"},
                               report=report)
            _validate_optional_bool(
                report, section, f"{snow_path}.enabled", snow_map.get("enabled")
            )
            for key, bounds in (
                ("snow_temperature_c", {"ge": -10, "le": 5}),
                ("full_cover_snowfall_mm", {"gt": 0, "le": 50}),
                ("melt_per_degree_hour", {"ge": 0, "le": 1}),
                ("clearing_per_sun_hour", {"ge": 0, "le": 5}),
            ):
                _validate_optional_number(
                    report, section, f"{snow_path}.{key}", snow_map.get(key), **bounds
                )

    clamp_min = bias_map.get("clamp_min")
    clamp_max = bias_map.get("clamp_max")
    if (
        isinstance(clamp_min, (int, float))
        and isinstance(clamp_max, (int, float))
        and not clamp_min < clamp_max
    ):
        report.add_error(
            section=section,
            path=base_path,
            code="invalid_relation",
            message="clamp_min must be less than clamp_max",
        )


def _validate_battery_config(
    config: Mapping[str, Any],
    raw_battery: object,
    report: ValidationReport,
) -> None:
    section = "energy_nodes"
    if raw_battery is None:
        return
    battery = _require_mapping(raw_battery, "energy_nodes.battery", section, report)
    if battery is None:
        return

    entities = battery.get("entities")
    if entities is not None:
        entity_map = _require_mapping(
            entities, "energy_nodes.battery.entities", section, report
        )
        if entity_map is not None:
            _validate_optional_entity_id(
                report,
                section,
                "energy_nodes.battery.entities.power",
                entity_map.get("power"),
            )
            _validate_power_polarity(report, section, "battery", entity_map)
            quartet_fields = (
                "remaining_energy",
                "capacity",
                "min_soc",
                "max_soc",
            )
            if any(_has_value(entity_map.get(field_name)) for field_name in quartet_fields):
                issue = describe_battery_entity_config_issue(dict(config))
                if issue is not None:
                    report.add_error(
                        section=section,
                        path="energy_nodes.battery.entities",
                        code="incomplete_battery_entities",
                        message=issue,
                    )
                for field_name in quartet_fields:
                    _validate_optional_entity_id(
                        report,
                        section,
                        f"energy_nodes.battery.entities.{field_name}",
                        entity_map.get(field_name),
                    )
            # Either charge/discharge meter is useful on its own, so unlike the
            # quartet above they carry no completeness requirement.
            for field_name in ("today_charge_energy", "today_discharge_energy"):
                _validate_optional_entity_id(
                    report,
                    section,
                    f"energy_nodes.battery.entities.{field_name}",
                    entity_map.get(field_name),
                )

    forecast = battery.get("forecast")
    if forecast is None:
        return
    forecast_map = _require_mapping(
        forecast,
        "energy_nodes.battery.forecast",
        section,
        report,
    )
    if forecast_map is None:
        return

    _warn_unknown_keys(forecast_map, path="energy_nodes.battery.forecast", section=section,
                       allowed={"charge_efficiency", "discharge_efficiency", "max_charge_power_w",
                                "max_discharge_power_w"}, report=report)

    _validate_optional_probability(
        report,
        section,
        "energy_nodes.battery.forecast.charge_efficiency",
        forecast_map.get("charge_efficiency"),
    )
    _validate_optional_probability(
        report,
        section,
        "energy_nodes.battery.forecast.discharge_efficiency",
        forecast_map.get("discharge_efficiency"),
    )
    max_charge_present = _has_value(forecast_map.get("max_charge_power_w"))
    max_discharge_present = _has_value(forecast_map.get("max_discharge_power_w"))
    if max_charge_present != max_discharge_present:
        report.add_error(
            section=section,
            path="energy_nodes.battery.forecast",
            code="incomplete_battery_forecast",
            message=(
                "energy_nodes.battery.forecast.max_charge_power_w and "
                "energy_nodes.battery.forecast.max_discharge_power_w must be "
                "configured together"
            ),
        )
    _validate_optional_positive_number(
        report,
        section,
        "energy_nodes.battery.forecast.max_charge_power_w",
        forecast_map.get("max_charge_power_w"),
    )
    _validate_optional_positive_number(
        report,
        section,
        "energy_nodes.battery.forecast.max_discharge_power_w",
        forecast_map.get("max_discharge_power_w"),
    )


def _validate_grid_config(
    config: Mapping[str, Any],
    raw_grid: object,
    report: ValidationReport,
) -> None:
    section = "energy_nodes"
    _validate_max_allowed_export_power(
        config, raw_grid if isinstance(raw_grid, Mapping) else {}, report
    )
    if raw_grid is None:
        return
    grid = _require_mapping(raw_grid, "energy_nodes.grid", section, report)
    if grid is None:
        return

    entities = grid.get("entities")
    if entities is not None:
        entity_map = _require_mapping(
            entities, "energy_nodes.grid.entities", section, report
        )
        if entity_map is not None:
            for key in ("power", "today_import", "today_export"):
                _validate_optional_entity_id(
                    report,
                    section,
                    f"energy_nodes.grid.entities.{key}",
                    entity_map.get(key),
                )
            _validate_power_polarity(report, section, "grid", entity_map)

    forecast = grid.get("forecast")
    if forecast is None:
        return
    forecast_map = _require_mapping(
        forecast,
        "energy_nodes.grid.forecast",
        section,
        report,
    )
    if forecast_map is None:
        return

    _validate_optional_entity_id(
        report,
        section,
        "energy_nodes.grid.forecast.sell_price_entity_id",
        forecast_map.get("sell_price_entity_id"),
    )

    if any(
        key in forecast_map for key in ("import_price_unit", "import_price_windows")
    ):
        try:
            read_grid_import_price_config({"energy_nodes": {"grid": {"forecast": forecast_map}}})
        except GridImportPriceConfigError as err:
            report.add_error(
                section=section,
                path="energy_nodes.grid.forecast",
                code="invalid_import_price_config",
                message=str(err),
            )


def _validate_max_allowed_export_power(
    config: Mapping[str, Any], grid: Mapping[str, Any], report: ValidationReport
) -> None:
    """The export cap of the user's grid contract, in W.

    A site fact, so it has no default anywhere. Required when the inverter's
    hardware profile has a mode table, whose mode select restores the export
    limit to it after ``stop_export``; otherwise optional and unused.
    """
    path = "energy_nodes.grid.max_allowed_export_power"
    value = grid.get("max_allowed_export_power")
    if value is None:
        stored = find_inverter_device(config).get(PROFILE_KEY)
        profile_id = stored.get("id") if isinstance(stored, Mapping) else None
        profile = (
            VENDOR_PROFILES.get(profile_id) if isinstance(profile_id, str) else None
        )
        if profile is not None and profile.modes:
            report.add_error(
                section="energy_nodes",
                path=path,
                code="required",
                message=(
                    f"{path} is required with the {profile.label} profile: its "
                    "mode select restores the inverter's export limit to it"
                ),
            )
        return
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value < 0:
        report.add_error(
            section="energy_nodes",
            path=path,
            code="invalid_non_negative_number",
            message=f"{path} must be a number >= 0",
        )


def _validate_controllables_config(
    config: Mapping[str, Any],
    report: ValidationReport,
) -> None:
    """One walk over the ``devices:`` tree, covering every kind and every level.

    Walks through :func:`~.controllables.config.iter_device_paths`, the same
    generator every runtime reader flattens the tree with, so the validator and
    the readers cannot disagree about what is in it. Reported under the
    ``devices`` section, which is the editor tab the devices live on.

    Per device: its kind, its id (unique across the tree, because optimizers
    target by id through one namespace; ``inverter`` is reserved), its
    ``consumption`` block, and — only when it is schedulable — the per-kind
    runtime reader. Per parent: the rules that relate a device to its children
    (see :func:`_validate_device_children`). Across the tree: a meter belongs to
    exactly one device.

    Since config version 25 ``devices`` is a section object: the ``consumers``
    tree beside the device-level settings. The old spellings, the pre-v25
    ``items`` list, a bare ``devices`` list and the pre-v28 ``system`` list
    (the inverter, now ``energy_nodes.inverter``), are refused by name.
    """
    section = "devices"
    for retired_key in _RETIRED_CONFIG_KEYS:
        if retired_key in config:
            report.add_error(
                section=section,
                path=retired_key,
                code="retired_config_key",
                message=(
                    f"{retired_key!r} is no longer a config key; devices are "
                    "configured under 'devices', the inverter under "
                    "'energy_nodes.inverter'"
                ),
            )

    for old_path, new_path in _RELOCATED_DEVICE_KEYS.items():
        if _has_dotted_path(config, old_path):
            report.add_error(
                section=section,
                path=old_path,
                code="relocated_config_key",
                message=f"{old_path!r} moved under 'devices'; write it as {new_path}",
            )

    raw_section = config.get("devices")
    if raw_section is None:
        return
    if isinstance(raw_section, list):
        report.add_error(
            section=section,
            path="devices",
            code="relocated_config_key",
            message=(
                "devices is now an object; put the devices under "
                "devices.consumers and the inverter under energy_nodes.inverter"
            ),
        )
        return
    if not isinstance(raw_section, Mapping):
        report.add_error(
            section=section,
            path="devices",
            code="invalid_type",
            message="devices must be an object",
        )
        return
    for key in raw_section:
        if key == "items":
            report.add_error(
                section=section,
                path="devices.items",
                code="relocated_config_key",
                message=(
                    "devices.items split into devices.consumers and "
                    "energy_nodes.inverter"
                ),
            )
        elif key == "system":
            # The inverter moved out in v28; save refuses the old spelling.
            report.add_error(
                section=section,
                path="devices.system",
                code="relocated_config_key",
                message="the inverter moved from devices.system to energy_nodes.inverter",
            )
        elif key not in _DEVICES_SECTION_KEYS:
            report.add_error(
                section=section,
                path=f"devices.{key}",
                code="unknown_key",
                message=f"devices.{key} is not a config key",
            )
    _validate_name_cleaner_regex(raw_section.get("name_cleaner_regex"), report)
    _validate_optional_bool(
        report,
        section,
        "devices.energy_dashboard_sync",
        raw_section.get("energy_dashboard_sync"),
    )

    known_groups = _validate_groupings(read_groupings(config), report)
    known_boxes = read_distribution_boxes(config)
    _validate_distribution_boxes(
        raw_section.get("distribution_boxes"), known_boxes, report
    )

    raw_consumers = raw_section.get("consumers")
    if raw_consumers is not None and not isinstance(raw_consumers, list):
        report.add_error(
            section=section,
            path="devices.consumers",
            code="invalid_type",
            message="devices.consumers must be a list",
        )

    # Broken modes are reported on their own; no device can be checked against them.
    known_modes = (
        None
        if any(issue.path.startswith("energy_nodes.house.modes") for issue in report.errors)
        else read_house_modes(config)
    )
    # entity id -> the first device with it and the modes that device is off in.
    mode_controls: dict[str, tuple[str, set[str]]] = {}
    seen_ids: set[str] = set()
    meter_owners: dict[str, list[str]] = {}
    share_slugs: dict[str, str] = {}
    for path, raw_device, parent in iter_device_paths(config):
        if not isinstance(raw_device, Mapping):
            report.add_error(
                section=section,
                path=path,
                code="invalid_type",
                message=f"{path} must be an object",
            )
            continue

        _report_relocated_vendor(raw_device, path, section, report)
        kind = peek_controllable_kind(raw_device)
        if kind is None:
            report.add_error(
                section=section,
                path=f"{path}.kind",
                code="required",
                message=f"{path}.kind must be a non-empty string",
            )
            continue

        if kind == CONTROLLABLE_KIND_INVERTER:
            report.add_error(
                section=section,
                path=path,
                code="inverter_not_a_consumer",
                message="the inverter belongs under energy_nodes.inverter",
            )
            continue

        if parent is not None and own_meter(raw_device) is None:
            # A meterless child's share sensor is named after its slugified
            # id, so two ids that slugify alike (``ac-room``, ``ac_room``)
            # would publish into one entity. Checked before any kind is
            # skipped: every meterless child gets a share sensor.
            slug = share_sensor_slug(peek_controllable_id(raw_device) or "")
            if slug in share_slugs:
                report.add_error(
                    section=section,
                    path=f"{path}.id",
                    code="share_sensor_collision",
                    message=(
                        f"{path}.id names the same share sensor as "
                        f"{share_slugs[slug]}; choose an id that differs in "
                        "more than punctuation or case"
                    ),
                )
            else:
                share_slugs[slug] = path

        # Membership is kind-independent, so a preserved unknown kind is
        # checked too.
        _validate_device_groups(raw_device.get("groups"), path, known_groups, report)
        _validate_device_phase(raw_device.get("phase"), path, report)
        _validate_device_breaker(raw_device, path, parent, known_boxes, report)
        _validate_device_areas(raw_device, path, report)
        _validate_device_off_in_modes(raw_device, path, known_modes, mode_controls, report)

        if kind not in KNOWN_CONTROLLABLE_KINDS:
            report.add_warning(
                section=section,
                path=path,
                code="unsupported_kind",
                message=(
                    f"Device kind {kind!r} is preserved but not editable in "
                    "this version"
                ),
            )
            continue

        if not _validate_controllable_id(
            raw_device, path=path, seen_ids=seen_ids, report=report
        ):
            continue

        _validate_device_consumption(
            raw_device,
            path=path,
            is_child=parent is not None,
            meter_owners=meter_owners,
            report=report,
        )

        schedulable = raw_device.get("schedulable")
        if schedulable is not None and not isinstance(schedulable, bool):
            report.add_error(
                section=section,
                path=f"{path}.schedulable",
                code="invalid_type",
                message=f"{path}.schedulable must be true or false",
            )

        _validate_device_children(raw_device, path=path, report=report)

        has_cover = False
        controls = raw_device.get("controls")
        if isinstance(controls, Mapping):
            switch_ctrl = controls.get("switch")
            cover_ctrl = controls.get("cover")
            if switch_ctrl is not None and cover_ctrl is not None:
                report.add_error(
                    section=section,
                    path=f"{path}.controls",
                    code="conflicting_controls",
                    message=(
                        f"{path}.controls cannot configure both switch and cover; "
                        "choose one"
                    ),
                )
            if isinstance(cover_ctrl, Mapping):
                has_cover = True
                _validate_optional_entity_id(
                    report,
                    section,
                    f"{path}.controls.cover.entity_id",
                    cover_ctrl.get("entity_id"),
                    allowed_domains=("cover",),
                )
                if is_schedulable(raw_device):
                    report.add_error(
                        section=section,
                        path=f"{path}.schedulable",
                        code="cover_not_schedulable",
                        message=(
                            f"{path} uses a cover control, which cannot be scheduled; "
                            "set schedulable to false or omit it"
                        ),
                    )
            if not is_schedulable(raw_device) and isinstance(switch_ctrl, Mapping):
                _validate_optional_entity_id(
                    report,
                    section,
                    f"{path}.controls.switch.entity_id",
                    switch_ctrl.get("entity_id"),
                    allowed_domains=SWITCH_CONTROL_DOMAINS,
                )

        if parent is not None and own_meter(raw_device) is None:
            if running_signal(raw_device) is None:
                report.add_error(
                    section=section,
                    path=f"{path}.controls",
                    code="running_signal_required",
                    message=(
                        f"{path} draws from its parent's meter, so it needs a "
                        "switch/light/media_player/fan, climate, cover or EV charge control to tell when it runs"
                    ),
                )

        if has_cover or not is_schedulable(raw_device):
            continue
        try:
            read_device_appliance(raw_device, parent, path=path)
        except ApplianceConfigError as err:
            report.add_error(
                section=section,
                path=err.path,
                code="invalid_appliance",
                message=str(err),
            )

    for entity_id, paths in meter_owners.items():
        for path in paths[1:]:
            report.add_error(
                section=section,
                path=f"{path}.consumption.energy_entity_id",
                code="duplicate_meter",
                message=(
                    f"energy meter {entity_id!r} already belongs to {paths[0]}; "
                    "a meter belongs to exactly one device — put the devices "
                    "behind it under that device as children without a meter"
                ),
            )
    # A device's learned record is keyed by its meter, or by its id when it has
    # none (the card's deviceKey), so one string must not name both.
    for entity_id, paths in meter_owners.items():
        if entity_id in seen_ids:
            report.add_error(
                section=section,
                path=f"{paths[0]}.consumption.energy_entity_id",
                code="meter_is_device_id",
                message=(
                    f"energy meter {entity_id!r} is also a device id; a device "
                    "id must not be a meter's entity id"
                ),
            )


def _validate_groupings(
    raw_groupings: Any, report: ValidationReport
) -> dict[str, set[str]]:
    """``devices.groupings``: each grouping and its groups, with unique ids.

    Returns ``grouping id -> its group ids`` for the ones whose id is valid,
    which is what a device's ``groups`` may name.
    """
    section = "devices"
    known: dict[str, set[str]] = {}
    if raw_groupings is None:
        return known
    if not isinstance(raw_groupings, list):
        report.add_error(
            section=section,
            path="devices.groupings",
            code="invalid_type",
            message="devices.groupings must be a list",
        )
        return known
    for index, grouping in enumerate(raw_groupings):
        path = f"devices.groupings[{index}]"
        if not isinstance(grouping, Mapping):
            report.add_error(
                section=section,
                path=path,
                code="invalid_type",
                message=f"{path} must be an object",
            )
            continue
        group_ids = _validate_grouping_entries(grouping.get("groups"), path, report)
        _validate_required_string(report, f"{path}.name", grouping.get("name"))
        grouping_id = grouping.get("id")
        if not _validate_required_string(report, f"{path}.id", grouping_id):
            continue
        if grouping_id in known:
            report.add_error(
                section=section,
                path=f"{path}.id",
                code="duplicate_grouping_id",
                message=f"grouping id {grouping_id!r} is used more than once",
            )
            continue
        known[grouping_id] = group_ids
    return known


def _validate_grouping_entries(
    raw_groups: Any, path: str, report: ValidationReport
) -> set[str]:
    """One grouping's ``groups`` list; returns the valid, unique group ids."""
    group_ids: set[str] = set()
    if not isinstance(raw_groups, list):
        report.add_error(
            section="devices",
            path=f"{path}.groups",
            code="invalid_type",
            message=f"{path}.groups must be a list",
        )
        return group_ids
    for index, group in enumerate(raw_groups):
        group_path = f"{path}.groups[{index}]"
        if not isinstance(group, Mapping):
            report.add_error(
                section="devices",
                path=group_path,
                code="invalid_type",
                message=f"{group_path} must be an object",
            )
            continue
        for key in ("name", "short_name"):
            _validate_required_string(report, f"{group_path}.{key}", group.get(key))
        group_id = group.get("id")
        if not _validate_required_string(report, f"{group_path}.id", group_id):
            continue
        if group_id in group_ids:
            report.add_error(
                section="devices",
                path=f"{group_path}.id",
                code="duplicate_group_id",
                message=f"group id {group_id!r} is used more than once in {path}",
            )
            continue
        group_ids.add(group_id)
    return group_ids


def _validate_required_string(report: ValidationReport, path: str, value: Any) -> bool:
    """A non-empty string at ``path`` under ``devices``; reports and returns ``False`` if not."""
    if _is_non_empty_string(value):
        return True
    report.add_error(
        section="devices",
        path=path,
        code="required",
        message=f"{path} must be a non-empty string",
    )
    return False


def _validate_device_groups(
    raw_groups: Any,
    path: str,
    known_groups: Mapping[str, set[str]],
    report: ValidationReport,
) -> None:
    """A device's ``groups``: grouping id -> one group of that grouping."""
    if raw_groups is None:
        return
    section = "devices"
    if not isinstance(raw_groups, Mapping):
        report.add_error(
            section=section,
            path=f"{path}.groups",
            code="invalid_type",
            message=f"{path}.groups must be an object of grouping id -> group id",
        )
        return
    for grouping_id, group_id in raw_groups.items():
        group_path = f"{path}.groups.{grouping_id}"
        if grouping_id not in known_groups:
            report.add_error(
                section=section,
                path=group_path,
                code="unknown_grouping",
                message=f"{group_path} names no grouping in devices.groupings",
            )
        elif not isinstance(group_id, str) or group_id not in known_groups[grouping_id]:
            report.add_error(
                section=section,
                path=group_path,
                code="unknown_group",
                message=f"{group_path} names no group of grouping {grouping_id!r}",
            )


def _validate_device_phase(raw_phase: Any, path: str, report: ValidationReport) -> None:
    """A device's optional ``phase``: the house wiring it is on.

    Absent is unassigned, which is always allowed: the house detail shows the
    unassigned share rather than asking for a mapping.
    """
    if raw_phase is None or raw_phase in DEVICE_PHASES:
        return
    report.add_error(
        section="devices",
        path=f"{path}.phase",
        code="invalid_phase",
        message=f"{path}.phase must be one of {', '.join(DEVICE_PHASES)}",
    )


def _validate_distribution_boxes(
    raw_boxes: Any,
    known_boxes: Mapping[str, Mapping[str, Any]],
    report: ValidationReport,
) -> None:
    """``devices.distribution_boxes``: unique ids, and feeds that lead to a line or stop.

    A box's ``area`` is checked by type only, for the reason in
    :func:`_validate_device_areas`.
    """
    section = "devices"
    if raw_boxes is None:
        return
    if not isinstance(raw_boxes, list):
        report.add_error(
            section=section,
            path="devices.distribution_boxes",
            code="invalid_type",
            message="devices.distribution_boxes must be a list",
        )
        return
    for index, box in enumerate(raw_boxes):
        path = f"devices.distribution_boxes[{index}]"
        if not isinstance(box, Mapping):
            report.add_error(
                section=section,
                path=path,
                code="invalid_type",
                message=f"{path} must be an object",
            )
            continue
        for key in ("name", "fed_by"):
            _validate_optional_string(report, section, f"{path}.{key}", box.get(key))
        area = box.get("area")
        if area is not None and not isinstance(area, str):
            report.add_error(
                section=section,
                path=f"{path}.area",
                code="invalid_type",
                message=f"{path}.area must be an area id",
            )
        box_id = box.get("id")
        if not _validate_required_string(report, f"{path}.id", box_id):
            continue
        if box_id in DISTRIBUTION_LINES:
            report.add_error(
                section=section,
                path=f"{path}.id",
                code="reserved_distribution_box_id",
                message=f"{path}.id: {box_id!r} is the name of a line; choose another id",
            )
            continue
        if known_boxes[box_id] is not box:
            report.add_error(
                section=section,
                path=f"{path}.id",
                code="duplicate_distribution_box_id",
                message=f"distribution box id {box_id!r} is used more than once",
            )
            continue
        fed_by = box.get("fed_by")
        if not _is_non_empty_string(fed_by):
            continue
        if fed_by not in DISTRIBUTION_LINES and fed_by not in known_boxes:
            report.add_error(
                section=section,
                path=f"{path}.fed_by",
                code="unknown_distribution_box",
                message=(
                    f"{path}.fed_by must be {' or '.join(DISTRIBUTION_LINES)} "
                    f"or the id of another box, not {fed_by!r}"
                ),
            )
        elif box_id in distribution_box_feeds(box_id, known_boxes):
            report.add_error(
                section=section,
                path=f"{path}.fed_by",
                code="distribution_box_loop",
                message=f"{path}.fed_by: the box feeds itself in a circle",
            )


def _validate_device_breaker(
    raw_device: Mapping[str, Any],
    path: str,
    parent: Mapping[str, Any] | None,
    known_boxes: Mapping[str, Mapping[str, Any]],
    report: ValidationReport,
) -> None:
    """A device's optional ``distribution_box``, ``breaker`` and ``room_circuit``.

    Only a top-level device has them: everything under it is behind its breaker.
    """
    section = "devices"
    if parent is not None:
        for key in _BREAKER_KEYS:
            if raw_device.get(key) is not None:
                report.add_error(
                    section=section,
                    path=f"{path}.{key}",
                    code=f"{key}_not_allowed",
                    message=f"{path}.{key}: only a top-level device takes it",
                )
        return
    box_id = raw_device.get("distribution_box")
    if box_id is not None and not (isinstance(box_id, str) and box_id in known_boxes):
        report.add_error(
            section=section,
            path=f"{path}.distribution_box",
            code="unknown_distribution_box",
            message=f"{path}.distribution_box names no box in devices.distribution_boxes",
        )
    _validate_optional_bool(report, section, f"{path}.breaker", raw_device.get("breaker"))
    circuits = raw_device.get("room_circuit")
    if circuits is None:
        return
    if (
        not isinstance(circuits, list)
        or any(circuit not in ROOM_CIRCUITS for circuit in circuits)
        or len(set(circuits)) < len(circuits)
    ):
        report.add_error(
            section=section,
            path=f"{path}.room_circuit",
            code="invalid_room_circuit",
            message=(
                f"{path}.room_circuit must be a list of {' and '.join(ROOM_CIRCUITS)}, "
                "each at most once"
            ),
        )
    if raw_device.get("breaker") is not True:
        report.add_error(
            section=section,
            path=f"{path}.room_circuit",
            code="room_circuit_without_breaker",
            message=f"{path}.room_circuit needs {path}.breaker: true",
        )


def _validate_device_areas(
    raw_device: Mapping[str, Any], path: str, report: ValidationReport
) -> None:
    """A device's optional ``extra_areas`` and ``rest_area``: their types only.

    An id that is no longer an area is ignored at runtime, not refused here:
    deleting an area in Home Assistant must not make the config fail to save.
    """
    extra_areas = raw_device.get("extra_areas")
    if extra_areas is not None and not (
        isinstance(extra_areas, list)
        and all(isinstance(area_id, str) for area_id in extra_areas)
    ):
        report.add_error(
            section="devices",
            path=f"{path}.extra_areas",
            code="invalid_type",
            message=f"{path}.extra_areas must be a list of area ids",
        )
    rest_area = raw_device.get("rest_area")
    if rest_area is not None and not isinstance(rest_area, str):
        report.add_error(
            section="devices",
            path=f"{path}.rest_area",
            code="invalid_type",
            message=f"{path}.rest_area must be an area id",
        )


def _validate_device_off_in_modes(
    raw_device: Mapping[str, Any],
    path: str,
    known_modes: Mapping[str, HouseMode] | None,
    mode_controls: dict[str, tuple[str, set[str]]],
    report: ValidationReport,
) -> None:
    """A device's optional ``off_in_modes``: the house modes it is off in.

    Devices sharing a control entity must be off in the same modes, through
    other modes included, as one command switches both.
    """
    path = f"{path}.off_in_modes"
    raw_modes = raw_device.get("off_in_modes")
    if raw_modes is not None and not (
        isinstance(raw_modes, list) and all(isinstance(mode, str) for mode in raw_modes)
    ):
        report.add_error(
            section="devices",
            path=path,
            code="invalid_type",
            message=f"{path} must be a list of house mode ids",
        )
        return
    modes = set(raw_modes or [])

    if known_modes is not None:
        for mode in sorted(modes.difference(known_modes)):
            report.add_error(
                section="devices",
                path=path,
                code="unknown_house_mode",
                message=(
                    f"{path} cannot name the built-in mode; an assigned device is on in it"
                    if mode == HOUSE_MODE_NORMAL
                    else f"{path} names no house mode: {mode!r}"
                ),
            )
    if modes and is_schedulable(raw_device):
        report.add_error(
            section="devices",
            path=path,
            code="off_in_modes_schedulable",
            message=f"{path}: house modes cannot switch a schedulable device",
        )
    elif modes and mode_control_entity(raw_device) is None:
        report.add_error(
            section="devices",
            path=path,
            code="off_in_modes_without_control",
            message=(
                f"{path} needs a switch/light/media_player/fan, climate or EV charge "
                "control to switch the device with"
            ),
        )

    signal = running_signal(raw_device)
    if signal is None:
        return
    if known_modes is not None:
        modes = set(expand_off_modes(modes, known_modes))
    first_path, first_modes = mode_controls.setdefault(signal[0], (path, modes))
    if first_modes != modes:
        report.add_error(
            section="devices",
            path=path,
            code="off_in_modes_conflict",
            message=(
                f"{path} must give the same modes as {first_path}: "
                f"both devices are switched by {signal[0]!r}"
            ),
        )


def _validate_device_children(
    raw_device: Mapping[str, Any],
    *,
    path: str,
    report: ValidationReport,
) -> None:
    """The rules that relate a device to its direct children.

    * Only a meter owner can have children, so a meterless device is always a
      leaf and its parent always owns a meter.
    * A schedulable device is a leaf: its projection would count its children
      again, and its training would read their energy.
    * The live split needs power: a parent with meterless children, and each of
      its metered children, names ``consumption.power_entity_id``.
    """
    section = "devices"
    raw_children = raw_device.get("children")
    if raw_children is None:
        return
    if not isinstance(raw_children, list):
        report.add_error(
            section=section,
            path=f"{path}.children",
            code="invalid_type",
            message=f"{path}.children must be a list",
        )
        return
    children = device_children(raw_device)
    if not children:
        return

    if own_meter(raw_device) is None:
        report.add_error(
            section=section,
            path=f"{path}.children",
            code="children_without_meter",
            message=(
                f"{path} has children but no energy meter; only a device that "
                "owns a meter can have children"
            ),
        )
    if is_schedulable(raw_device):
        report.add_error(
            section=section,
            path=f"{path}.children",
            code="schedulable_with_children",
            message=(
                f"{path} is schedulable, so it cannot have children; a "
                "schedulable device is a leaf"
            ),
        )

    meterless = [child for child in children if own_meter(child) is None]
    if not meterless:
        return
    for power_path, device in [
        (path, raw_device),
        *(
            (f"{path}.children[{index}]", child)
            for index, child in enumerate(raw_children)
            if isinstance(child, Mapping) and own_meter(child) is not None
        ),
    ]:
        consumption = device.get("consumption")
        power = (
            consumption.get("power_entity_id")
            if isinstance(consumption, Mapping)
            else None
        )
        if not _is_non_empty_string(power):
            report.add_error(
                section=section,
                path=f"{power_path}.consumption.power_entity_id",
                code="power_entity_required",
                message=(
                    f"{power_path} needs a power sensor: the live power of the "
                    f"children of {path} without a meter is split from it"
                ),
            )


def _validate_device_consumption(
    raw_device: Mapping[str, Any],
    *,
    path: str,
    is_child: bool,
    meter_owners: dict[str, list[str]],
    report: ValidationReport,
) -> None:
    """The ``consumption`` block: the meter, the power sensor, and who may declare one.

    The per-kind appliance readers already check the shape of
    ``consumption.projection`` on a schedulable device. What only this function
    sees is everything outside them: the meter is required on every consuming
    device except a child that draws from its parent's, who owns each meter —
    collected into ``meter_owners`` so a meter named twice is reported once
    every device has been seen.
    """
    section = "devices"

    if "projection" in raw_device:
        report.add_error(
            section=section,
            path=f"{path}.projection",
            code="retired_config_key",
            message=(
                f"{path}.projection moved to {path}.consumption.projection, and its "
                "'history_average.energy_entity_id' to "
                f"{path}.consumption.energy_entity_id"
            ),
        )

    raw_consumption = raw_device.get("consumption")
    if raw_consumption is not None and not isinstance(raw_consumption, Mapping):
        report.add_error(
            section=section,
            path=f"{path}.consumption",
            code="invalid_type",
            message=f"{path}.consumption must be an object",
        )
        return
    consumption = raw_consumption or {}

    if "deferrable" in consumption:
        report.add_error(
            section=section,
            path=f"{path}.consumption.deferrable",
            code="unknown_key",
            message=(
                f"{path}.consumption.deferrable is not a config key; the "
                "baseline carve-out follows 'schedulable'"
            ),
        )

    _validate_optional_entity_id(
        report,
        section,
        f"{path}.consumption.power_entity_id",
        consumption.get("power_entity_id"),
        allowed_domains=("sensor",),
    )

    # How far a parent caps its meterless children above their learned power;
    # absent hands them all its own power. See ``read_shared_meters``. A null
    # is the editor's cleared field: configured wrong, not absent.
    tolerance = consumption.get("children_tolerance_percent")
    if "children_tolerance_percent" in consumption and (
        isinstance(tolerance, bool)
        or not isinstance(tolerance, (int, float))
        or tolerance < 0
    ):
        report.add_error(
            section=section,
            path=f"{path}.consumption.children_tolerance_percent",
            code="invalid_non_negative_number",
            message=f"{path}.consumption.children_tolerance_percent must be a number >= 0",
        )

    energy_entity_id = consumption.get("energy_entity_id")
    if energy_entity_id is None:
        if not is_child:
            report.add_error(
                section=section,
                path=f"{path}.consumption.energy_entity_id",
                code="required",
                message=(
                    f"{path} needs an energy meter; only a child can draw from "
                    "its parent's instead"
                ),
            )
        return

    _validate_optional_entity_id(
        report,
        section,
        f"{path}.consumption.energy_entity_id",
        energy_entity_id,
        allowed_domains=("sensor",),
    )
    if not _is_non_empty_string(energy_entity_id):
        return

    meter_owners.setdefault(energy_entity_id.strip(), []).append(path)


def _validate_controllable_id(
    raw_controllable: Mapping[str, Any],
    *,
    path: str,
    seen_ids: set[str],
    report: ValidationReport,
) -> bool:
    """Presence, uniqueness across the tree, and the one reserved id.

    ``False`` stops further checks.

    Every device must name itself: the id is the persistent key for schedules,
    optimizer targets and training, passive devices included. ``inverter`` is
    the id ``energy_nodes.inverter`` is targeted by, so no device may take it.
    """
    section = "devices"
    raw_id = raw_controllable.get("id")
    if not _is_non_empty_string(raw_id):
        report.add_error(
            section=section,
            path=f"{path}.id",
            code="required",
            message=f"{path}.id must be a non-empty string",
        )
        return False

    controllable_id = raw_id.strip()
    if controllable_id == CONTROLLABLE_ID_INVERTER:
        report.add_error(
            section=section,
            path=f"{path}.id",
            code="reserved_controllable_id",
            message=(
                f"device id {CONTROLLABLE_ID_INVERTER!r} is reserved for the "
                "inverter"
            ),
        )
        return False

    if controllable_id in seen_ids:
        report.add_error(
            section=section,
            path=f"{path}.id",
            code="duplicate_controllable_id",
            message=f"duplicate device id {controllable_id!r}",
        )
        return False

    seen_ids.add(controllable_id)
    return True


def _validate_inverter_controllable(
    config: Mapping[str, Any],
    raw_controllable: Mapping[str, Any],
    path: str,
    section: str,
    report: ValidationReport,
) -> None:
    raw_controls = raw_controllable.get("controls")
    if raw_controls is None:
        return
    controls = _require_mapping(raw_controls, f"{path}.controls", section, report)
    if controls is None:
        return

    raw_mode = controls.get("mode")
    if raw_mode is None:
        return
    mode = _require_mapping(raw_mode, f"{path}.controls.mode", section, report)
    if mode is None:
        return

    raw_options = mode.get("options")
    if raw_options is not None:
        options = _require_mapping(
            raw_options, f"{path}.controls.mode.options", section, report
        )
        if options is not None:
            for key in _INVERTER_ACTION_OPTIONS:
                _validate_optional_string(
                    report,
                    section,
                    f"{path}.controls.mode.options.{key}",
                    options.get(key),
                )

    # Reads the document, through the same reader the runtime resolves the
    # inverter with.
    issue = describe_schedule_control_config_issue(config)
    if issue is not None:
        report.add_error(
            section=section,
            path=f"{path}.controls.mode",
            code="invalid_inverter_control",
            message=issue,
        )

    _validate_optional_entity_id(
        report,
        section,
        f"{path}.controls.mode.entity_id",
        mode.get("entity_id"),
        allowed_domains=("input_select", "select"),
    )


def _validate_automation_config(
    config: Mapping[str, Any],
    report: ValidationReport,
) -> None:
    if "automation" not in config:
        return

    try:
        reject_unknown_automation_keys(config)
        automation_config = read_automation_config(config)
    except AutomationConfigError as err:
        report.add_error(
            section="automation",
            path=err.path,
            code=err.code,
            message=str(err),
        )
        return

    appliance_registry = build_appliances_runtime_registry(config)
    battery_issue = describe_battery_entity_config_issue(config)
    controllable_kinds_by_id = read_controllable_kinds_by_id(config)
    schedulable_ids = read_schedulable_ids(config)
    ev_charger_power_ids = ev_charger_power_entity_ids(config)
    # `enabled_*_optimizers` drops the disabled ones, so its index is not the
    # index the path has to address — and the two differ exactly when a
    # disabled optimizer exists, which is when
    # `required_appliance_optimizer_disabled` fires. Ids are unique across both
    # buckets (`_read_optimizer_buckets` rejects duplicates), so they carry the
    # mapping to the bucket and document index a finding's path must address.
    document_index_by_optimizer_id = {
        optimizer.id: (bucket_key, document_index)
        for bucket_key, optimizers in (
            ("appliance_optimizers", automation_config.appliance_optimizers),
            ("system_optimizers", automation_config.system_optimizers),
        )
        for document_index, optimizer in enumerate(optimizers)
    }
    # Positions within the appliance bucket only: that is the order both
    # appliance phases walk (per P2's future design), and a `requires_appliance`
    # provider is always an appliance, so no cross-bucket comparison arises.
    earliest_appliance_planner_index = _earliest_planner_index_by_controllable(
        automation_config.enabled_appliance_optimizers
    )
    controllables_planned_by_disabled = _controllables_planned_by_disabled_optimizer(
        automation_config
    )

    for bucket_key, enabled_optimizers in (
        ("appliance_optimizers", automation_config.enabled_appliance_optimizers),
        ("system_optimizers", automation_config.enabled_system_optimizers),
    ):
        seen_export_price = False
        seen_ev_solar_charging = False
        # Enabled optimizers only, deliberately: a disabled optimizer with a
        # broken group is a config the user parked, not an error to surface.
        for index, optimizer in enumerate(enabled_optimizers):
            _, document_index = document_index_by_optimizer_id[optimizer.id]
            path = f"automation.{bucket_key}[{document_index}]"
            if optimizer.kind in _BATTERY_DEPENDENT_KINDS and battery_issue is not None:
                report.add_error(
                    section="automation",
                    path=path,
                    code="battery_required",
                    message=(
                        f"{optimizer.kind} optimizer {optimizer.id!r} requires a "
                        f"configured battery: {battery_issue}"
                    ),
                )
            if not _validate_optimizer_target(
                optimizer,
                controllable_kinds_by_id,
                schedulable_ids,
                path=path,
                report=report,
            ):
                # Building would fail again on the same id, in the appliance
                # registry's words this time. One finding per fault.
                continue

            if optimizer.kind == "battery_hold_while_ev_charging":
                _validate_ev_chargers(
                    optimizer,
                    controllable_kinds_by_id=controllable_kinds_by_id,
                    ev_charger_power_ids=ev_charger_power_ids,
                    path=path,
                    report=report,
                )
                _validate_solar_threshold_sensor(
                    optimizer, config=config, path=path, report=report
                )
            elif optimizer.kind == EV_SOLAR_CHARGING_KIND:
                if seen_ev_solar_charging:
                    report.add_error(
                        section="automation",
                        path=path,
                        code="duplicate_ev_solar_charging",
                        message=(
                            f"optimizer {optimizer.id!r} is a second enabled "
                            f"{EV_SOLAR_CHARGING_KIND}; two chargers would both "
                            "claim the same solar surplus"
                        ),
                    )
                seen_ev_solar_charging = True
                _validate_ev_solar_sensors(
                    optimizer,
                    config=config,
                    ev_charger_power_ids=ev_charger_power_ids,
                    path=path,
                    report=report,
                )

            _validate_requires_appliance(
                optimizer,
                index=index,
                controllable_kinds_by_id=controllable_kinds_by_id,
                earliest_planner_index=earliest_appliance_planner_index,
                controllables_planned_by_disabled=controllables_planned_by_disabled,
                path=path,
                report=report,
            )

            # Building is the validation: the generic reader has already checked
            # the declared schema, so what is left is the runtime resolution
            # (appliance lookups, authorable modes) that only a builder can do.
            # One build per member, as the pipeline runs it; the builder only
            # knows the single-target shape, so its target paths are re-rooted
            # onto the member they came from.
            for member_index, member_config in enumerate(optimizer.member_configs()):
                try:
                    build_optimizer(
                        member_config,
                        control_config=None,
                        appliance_registry=appliance_registry,
                        path=path,
                    )
                except AutomationConfigError as err:
                    error_path = err.path
                    if error_path.startswith(f"{path}.target."):
                        error_path = _member_target_path(
                            optimizer, member_index, path=path
                        ) + error_path[len(f"{path}.target") :]
                    report.add_error(
                        section="automation",
                        path=error_path,
                        code=err.code,
                        message=str(err),
                    )

            if optimizer.kind == "export_price":
                seen_export_price = True
            elif optimizer.kind == "charge_hold" and seen_export_price:
                report.add_warning(
                    section="automation",
                    path=path,
                    code="charge_hold_after_export_price",
                    message=(
                        f"charge_hold optimizer {optimizer.id!r} is ordered after "
                        "an export_price optimizer; export_price's stop_export "
                        "will win shared inverter slots. Place charge_hold first."
                    ),
                )


def _earliest_planner_index_by_controllable(
    enabled_appliance_optimizers: Any,
) -> dict[str, int]:
    """For each appliance, the earliest enabled appliance optimizer that plans it.

    Indices are positions within the appliance bucket, since that is the order
    both appliance phases walk (per P2's future design), and a
    ``requires_appliance`` provider is always an appliance — no other bucket's
    order could answer this question.
    """
    earliest: dict[str, int] = {}
    for index, optimizer in enumerate(enabled_appliance_optimizers):
        for controllable_id in optimizer.controllable_ids:
            earliest.setdefault(controllable_id, index)
    return earliest


def _controllables_planned_by_disabled_optimizer(
    automation_config: Any,
) -> frozenset[str]:
    """Appliances whose only optimizer is switched off.

    A ``requires_appliance`` provider is always an appliance, so only the
    appliance bucket needs checking. Reads the *full* appliance bucket rather
    than the enabled-only one, which is enabled-only by design: a disabled
    optimizer is exactly what this has to see. An appliance that also has an
    enabled optimizer is not in here — the ordering check owns that case.
    """
    enabled_ids = {
        controllable_id
        for optimizer in automation_config.enabled_appliance_optimizers
        for controllable_id in optimizer.controllable_ids
    }
    return frozenset(
        controllable_id
        for optimizer in automation_config.appliance_optimizers
        if not optimizer.enabled
        for controllable_id in optimizer.controllable_ids
        if controllable_id not in enabled_ids
    )


def _validate_requires_appliance(
    optimizer: Any,
    *,
    index: int,
    controllable_kinds_by_id: Mapping[str, str],
    earliest_planner_index: Mapping[str, int],
    controllables_planned_by_disabled: frozenset[str],
    path: str,
    report: ValidationReport,
) -> None:
    """Can the ``requires_appliance`` mask see the plan it depends on?

    The mask reads the *schedule* and never looks at ``setBy``, so a provider
    scheduled by hand works and needs no optimizer at all — that case is silent
    here on purpose. What it cannot see is an automation-owned lane that does
    not exist yet when it runs, and there are two ways to arrange that:

    * The provider's optimizer sits *after* this one. Every run strips all
      automation-owned actions and re-plans in order, so its lane is empty at
      the moment this mask reads it.
    * The provider's only optimizer is *disabled*. The strip is blanket, so its
      lane is wiped and never rewritten.

    Both are warnings, not errors: they do not prove the dependent is dead, only
    that the automation-owned half of the provider's plan is invisible. A config
    that hand-schedules the provider and parks its optimizer is working as
    intended. Naming a controllable that does not exist, is not an appliance, or
    is one of this optimizer's own targets is an error — none of those can ever
    plan anything for this mask to read. Any member counts as "own": every
    member's lane is stripped at the start of the phase, not just the first's.
    """
    appliance_kinds = appliance_controllable_kinds()
    for group in optimizer.conditions:
        provider_id = group.condition_values.get("requires_appliance")
        if not isinstance(provider_id, str):
            continue
        group_path = f"{path}.conditions[{group.index}].requires_appliance"

        if provider_id in optimizer.controllable_ids:
            report.add_error(
                section="automation",
                path=group_path,
                code="self_referential_required_appliance",
                message=(
                    f"optimizer {optimizer.id!r} requires appliance "
                    f"{provider_id!r}, which is one of its own targets; an "
                    "appliance cannot depend on itself"
                ),
            )
            continue

        kind = controllable_kinds_by_id.get(provider_id)
        if kind is None or kind not in appliance_kinds:
            report.add_error(
                section="automation",
                path=group_path,
                code="unknown_required_appliance",
                message=(
                    f"optimizer {optimizer.id!r} requires appliance "
                    f"{provider_id!r}, which is not a configured appliance"
                ),
            )
            continue

        planner_index = earliest_planner_index.get(provider_id)
        if planner_index is not None and planner_index > index:
            report.add_warning(
                section="automation",
                path=group_path,
                code="required_appliance_planned_later",
                message=(
                    f"optimizer {optimizer.id!r} requires appliance "
                    f"{provider_id!r}, which is planned by a later optimizer; "
                    "its planned slots are invisible here. Move that optimizer "
                    "first, or schedule the appliance manually."
                ),
            )
        elif provider_id in controllables_planned_by_disabled:
            report.add_warning(
                section="automation",
                path=group_path,
                code="required_appliance_optimizer_disabled",
                message=(
                    f"optimizer {optimizer.id!r} requires appliance "
                    f"{provider_id!r}, whose only optimizer is disabled; its "
                    "planned slots are cleared every run and are invisible "
                    "here. Enable that optimizer, or schedule the appliance "
                    "manually."
                ),
            )


def _validate_ev_chargers(
    optimizer: Any,
    *,
    controllable_kinds_by_id: Mapping[str, str],
    ev_charger_power_ids: Mapping[str, str],
    path: str,
    report: ValidationReport,
) -> None:
    """Does every listed charger exist, once, with a power sensor of its own?

    The current slot follows the charger's measured draw, so a charger without
    its own ``consumption.power_entity_id`` -- none at all, or only Helman's
    estimated share of a parent's meter -- could never show a manual start.
    """
    seen: set[str] = set()
    for charger_index, charger in enumerate(optimizer.params["ev_chargers"]):
        controllable_id = charger["controllable_id"]
        charger_path = f"{path}.params.ev_chargers[{charger_index}].controllable_id"
        kind = controllable_kinds_by_id.get(controllable_id)
        if controllable_id in seen:
            code, message = "duplicate_controllable", "is listed more than once"
        elif kind is None:
            code, message = "unknown_controllable", "is not configured"
        elif kind != CONTROLLABLE_KIND_EV_CHARGER:
            code, message = "not_an_ev_charger", f"is a {kind!r}, not an EV charger"
        elif controllable_id not in ev_charger_power_ids:
            code, message = (
                "ev_charger_power_sensor_required",
                "has no measured power sensor of its own; it needs a "
                "consumption.power_entity_id and, under a parent device, an "
                "energy meter of its own -- a charger whose consumption is "
                "estimated from its parent's meter cannot show a charge",
            )
        else:
            code = None
        seen.add(controllable_id)
        if code is None:
            continue
        report.add_error(
            section="automation",
            path=charger_path,
            code=code,
            message=(
                f"optimizer {optimizer.id!r} holds the battery for EV charger "
                f"{controllable_id!r}, which {message}"
            ),
        )


def _validate_solar_threshold_sensor(
    optimizer: Any,
    *,
    config: Mapping[str, Any],
    path: str,
    report: ValidationReport,
) -> None:
    """Does a ``when_solar_below_w`` threshold have a live solar sensor to read?

    The current slot's solar check reads the live solar power only, and an
    unknown reading holds -- so without the sensor the threshold would hold
    the current slot in full sun.
    """
    if solar_power_entity_id(config) is not None:
        return
    for group_index, group in enumerate(optimizer.conditions):
        if group.condition_values.get("when_solar_below_w") is None:
            continue
        report.add_error(
            section="automation",
            path=f"{path}.conditions[{group_index}].when_solar_below_w",
            code="solar_power_entity_required",
            message=(
                f"optimizer {optimizer.id!r} holds the battery only below a "
                "solar power threshold, which needs a live solar power sensor "
                "at energy_nodes.solar.entities.power"
            ),
        )


def _validate_ev_solar_sensors(
    optimizer: Any,
    *,
    config: Mapping[str, Any],
    ev_charger_power_ids: Mapping[str, str],
    path: str,
    report: ValidationReport,
) -> None:
    """Can the live solar surplus be measured: solar - (house - charger)?"""
    charger_id = optimizer.target["controllable_id"]
    for present, error_path, code, sensor in (
        (
            charger_id in ev_charger_power_ids,
            f"{path}.target.controllable_id",
            "ev_charger_power_sensor_required",
            f"a measured power sensor of its own on EV charger {charger_id!r}",
        ),
        (
            solar_power_entity_id(config) is not None,
            path,
            "solar_power_entity_required",
            "a live solar power sensor at energy_nodes.solar.entities.power",
        ),
        (
            house_power_entity_id(config) is not None,
            path,
            "house_power_entity_required",
            "a live house power sensor at energy_nodes.house.entities.power",
        ),
    ):
        if present:
            continue
        report.add_error(
            section="automation",
            path=error_path,
            code=code,
            message=(
                f"optimizer {optimizer.id!r} measures the solar surplus, which "
                f"needs {sensor}"
            ),
        )


def _validate_optimizer_target(
    optimizer: Any,
    controllable_kinds_by_id: Mapping[str, str],
    schedulable_ids: set[str],
    *,
    path: str,
    report: ValidationReport,
) -> bool:
    """Does this optimizer name a controllable its kind can actually drive?

    Two findings, both of which used to be silence. An id naming nothing was
    caught only for appliance targets, and only when the builder ran; an
    optimizer pointed at a controllable of the wrong kind was caught for no
    target at all — a ``charge_hold`` aimed at a boiler was accepted and then
    did nothing useful, because the kinds decide which schedule domain gets
    written and a boiler's domain takes no inverter action.

    The compatible kinds come from ``CONTROLLABLE_SPECS``' ``optimizer_kinds``
    via :attr:`OptimizerSpec.controllable_kinds`, so this is the enforcement of
    a declaration rather than a second list to keep in step. ``ev_charger``
    accepts only ``ev_solar_charging``, so an ``appliance_runtime`` aimed at a charger
    lands here as ``incompatible_target`` — the same rejection
    ``resolve_appliance_target`` already made at build time, moved to where the
    user can see it against the field they typed.

    A third: the target must be ``schedulable``. Helman neither plans nor
    executes a passive device, so an optimizer aimed at one would plan nothing
    — and unsetting ``schedulable`` on a targeted device is refused here rather
    than silently dropping the optimizer's target.
    """
    valid = True
    seen: set[str] = set()
    for member_index, controllable_id in enumerate(optimizer.controllable_ids):
        member_path = _member_target_path(optimizer, member_index, path=path)
        id_path = f"{member_path}.controllable_id"
        if controllable_id in seen:
            # The second occurrence would plan against a lane the first already
            # filled, and read as a phantom extra device.
            report.add_error(
                section="automation",
                path=id_path,
                code="duplicate_controllable",
                message=(
                    f"optimizer {optimizer.id!r} lists controllable "
                    f"{controllable_id!r} more than once"
                ),
            )
            valid = False
            continue
        seen.add(controllable_id)
        valid = (
            _validate_target_member(
                optimizer,
                controllable_id,
                controllable_kinds_by_id,
                schedulable_ids,
                path=id_path,
                report=report,
            )
            and valid
        )
    return valid


def _validate_target_member(
    optimizer: Any,
    controllable_id: str,
    controllable_kinds_by_id: Mapping[str, str],
    schedulable_ids: set[str],
    *,
    path: str,
    report: ValidationReport,
) -> bool:
    kind = controllable_kinds_by_id.get(controllable_id)
    if kind is None:
        report.add_error(
            section="automation",
            path=path,
            code="unknown_controllable",
            message=(
                f"optimizer {optimizer.id!r} targets controllable "
                f"{controllable_id!r}, which is not configured"
            ),
        )
        return False

    if controllable_id not in schedulable_ids:
        report.add_error(
            section="automation",
            path=path,
            code="target_not_schedulable",
            message=(
                f"optimizer {optimizer.id!r} targets device "
                f"{controllable_id!r}, which is not schedulable; set "
                "'schedulable: true' on it or retarget the optimizer"
            ),
        )
        return False

    allowed = OPTIMIZER_SPECS[optimizer.kind].controllable_kinds
    if kind not in allowed:
        report.add_error(
            section="automation",
            path=path,
            code="incompatible_target",
            message=(
                f"{optimizer.kind} optimizer {optimizer.id!r} cannot drive "
                f"controllable {controllable_id!r} of kind {kind!r}; "
                + (
                    f"it drives: {', '.join(allowed)}"
                    if allowed
                    else "no controllable kind accepts this optimizer kind"
                )
            ),
        )
        return False
    return True


def _member_target_path(optimizer: Any, member_index: int, *, path: str) -> str:
    """Where one member's target lives: indexed for a group, flat otherwise."""
    if "controllables" in optimizer.target:
        return f"{path}.target.controllables[{member_index}]"
    return f"{path}.target"


#: Kinds that need a *battery entity* configured. Deliberately not folded into
#: the capability gate above: that one asks which controllable a kind may drive,
#: and every inverter kind may drive the inverter. This asks something else
#: — whether the battery these kinds reason about is wired up at all — and
#: ``export_price``, which drives the same inverter, does not need it.
_BATTERY_DEPENDENT_KINDS = frozenset(
    {"charge_hold", "battery_reserve", EV_SOLAR_CHARGING_KIND}
)


def _validate_training_time(value: object, report: ValidationReport) -> None:
    """``data_and_learning.training_time``: an HH:MM local-time string.

    Under ``training`` since v18, ``data_and_learning`` since v32 — it schedules the whole nightly training
    batch, not just solar bias training.
    """
    if value is None:
        return
    section = "data_and_learning"
    path = "data_and_learning.training_time"
    if not _is_non_empty_string(value):
        report.add_error(
            section=section,
            path=path,
            code="invalid_type",
            message=f"{path} must be an HH:MM string",
        )
        return
    match = re.match(r"^(\d{2}):(\d{2})$", value.strip())
    if not match:
        report.add_error(
            section=section,
            path=path,
            code="invalid_format",
            message=f"{path} must be an HH:MM string",
        )
    elif not (0 <= int(match.group(1)) <= 23 and 0 <= int(match.group(2)) <= 59):
        report.add_error(
            section=section,
            path=path,
            code="invalid_value",
            message=f"{path} must be a valid time",
        )


def _validate_entity_id_list(
    report: ValidationReport,
    section: str,
    path: str,
    value: object,
    *,
    allowed_domains: tuple[str, ...] | None = None,
) -> None:
    if value is None:
        return
    if not isinstance(value, list):
        report.add_error(
            section=section,
            path=path,
            code="invalid_type",
            message=f"{path} must be a list",
        )
        return

    for index, item in enumerate(value):
        _validate_optional_entity_id(
            report,
            section,
            f"{path}[{index}]",
            item,
            allowed_domains=allowed_domains,
        )


def _validate_optional_entity_id(
    report: ValidationReport,
    section: str,
    path: str,
    value: object,
    *,
    allowed_domains: tuple[str, ...] | None = None,
) -> None:
    if value is None:
        return
    if not _is_non_empty_string(value):
        report.add_error(
            section=section,
            path=path,
            code="invalid_entity_id",
            message=f"{path} must be a non-empty entity id string",
        )
        return

    entity_id = value.strip()
    domain, separator, object_id = entity_id.partition(".")
    if not separator or not object_id:
        report.add_error(
            section=section,
            path=path,
            code="invalid_entity_id",
            message=f"{path} must be a valid entity id",
        )
        return

    if allowed_domains is not None and domain not in allowed_domains:
        formatted_domains = ", ".join(repr(item) for item in allowed_domains)
        report.add_error(
            section=section,
            path=path,
            code="invalid_domain",
            message=f"{path} must use one of {formatted_domains} domains",
        )


def _validate_optional_number(
    report: ValidationReport,
    section: str,
    path: str,
    value: object,
    *,
    integer: bool = False,
    ge: float | None = None,
    gt: float | None = None,
    le: float | None = None,
) -> None:
    """Validate an optional numeric leaf, leaving relations to its caller."""
    if value is None:
        return
    if isinstance(value, bool) or not isinstance(
        value, int if integer else (int, float)
    ):
        kind = "an integer" if integer else "a number"
        report.add_error(
            section=section,
            path=path,
            code="invalid_type",
            message=f"{path} must be {kind}",
        )
        return
    bounds = []
    if ge is not None:
        bounds.append((value >= ge, f">= {ge}"))
    if gt is not None:
        bounds.append((value > gt, f"> {gt}"))
    if le is not None:
        bounds.append((value <= le, f"<= {le}"))
    if not all(valid for valid, _ in bounds):
        report.add_error(
            section=section,
            path=path,
            code="invalid_range",
            message=f"{path} must be "
            + " and ".join(description for _, description in bounds),
        )


def _validate_optional_positive_int(
    report: ValidationReport, section: str, path: str, value: object
) -> None:
    numeric_report = ValidationReport()
    _validate_optional_number(numeric_report, section, path, value, integer=True, gt=0)
    if numeric_report.errors:
        report.add_error(
            section=section,
            path=path,
            code="invalid_positive_int",
            message=f"{path} must be a positive integer",
        )


def _validate_optional_positive_number(
    report: ValidationReport,
    section: str,
    path: str,
    value: object,
) -> None:
    if value is None:
        return
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value <= 0:
        report.add_error(
            section=section,
            path=path,
            code="invalid_positive_number",
            message=f"{path} must be a positive number",
        )


def _validate_optional_probability(
    report: ValidationReport, section: str, path: str, value: object
) -> None:
    numeric_report = ValidationReport()
    _validate_optional_number(numeric_report, section, path, value, gt=0, le=1)
    if numeric_report.errors:
        report.add_error(section=section, path=path, code="invalid_probability", message=f"{path} must be a number greater than 0 and at most 1")


def _validate_name_cleaner_regex(value: object, report: ValidationReport) -> None:
    """``devices.name_cleaner_regex``: optional, and a pattern ``re`` compiles."""
    path = "devices.name_cleaner_regex"
    if value is None:
        return
    if not _is_non_empty_string(value):
        report.add_error(
            section="devices",
            path=path,
            code="invalid_type",
            message=f"{path} must be a non-empty string",
        )
        return
    try:
        re.compile(value.strip())
    except re.error as err:
        report.add_error(
            section="devices",
            path=path,
            code="invalid_regex",
            message=f"{path} is invalid: {err}",
        )


def _validate_optional_string(
    report: ValidationReport,
    section: str,
    path: str,
    value: object,
) -> None:
    if value is None:
        return
    if not _is_non_empty_string(value):
        report.add_error(
            section=section,
            path=path,
            code="invalid_type",
            message=f"{path} must be a non-empty string",
        )


def _validate_power_polarity(
    report: ValidationReport,
    section: str,
    device: str,
    entity_map: Mapping[str, Any],
) -> None:
    """Check ``power_polarity`` against the device's own vocabulary.

    Each device offers a different pair, so a value that is perfectly valid on
    the battery is meaningless on the grid. Rejecting it by name is the point:
    silently ignoring it would leave the user with a config that reads as
    configured and behaves as if it were not.
    """
    path = f"energy_nodes.{device}.entities.{POWER_POLARITY_KEY}"
    value = entity_map.get(POWER_POLARITY_KEY)
    if value is None:
        return
    options = POWER_POLARITY_OPTIONS[device]
    if not isinstance(value, str):
        report.add_error(
            section=section,
            path=path,
            code="invalid_type",
            message=f"{path} must be a string",
        )
    elif value not in options:
        report.add_error(
            section=section,
            path=path,
            code="invalid_choice",
            message=f"{path} must be one of {', '.join(options)}",
        )


def _validate_optional_bool(
    report: ValidationReport,
    section: str,
    path: str,
    value: object,
) -> None:
    if value is None:
        return
    if not isinstance(value, bool):
        report.add_error(
            section=section,
            path=path,
            code="invalid_type",
            message=f"{path} must be a boolean",
        )


def _require_mapping(
    value: object,
    path: str,
    section: str,
    report: ValidationReport,
) -> Mapping[str, Any] | None:
    if not isinstance(value, Mapping):
        report.add_error(
            section=section,
            path=path,
            code="invalid_type",
            message=f"{path} must be an object",
        )
        return None
    return value


def _is_non_empty_string(value: object) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _has_value(value: object) -> bool:
    if value is None:
        return False
    if isinstance(value, str):
        return bool(value.strip())
    return True


def _has_battery_capacity_entity(config: Mapping[str, Any]) -> bool:
    return _has_device_entity(config, "battery", "capacity")


def _has_grid_power_entity(config: Mapping[str, Any]) -> bool:
    return _has_device_entity(config, "grid", "power")


def _has_device_entity(
    config: Mapping[str, Any],
    device: str,
    entity_key: str,
) -> bool:
    energy_nodes = config.get("energy_nodes")
    if not isinstance(energy_nodes, Mapping):
        return False

    device_config = energy_nodes.get(device)
    if not isinstance(device_config, Mapping):
        return False

    entities = device_config.get("entities")
    if not isinstance(entities, Mapping):
        return False

    return _has_value(entities.get(entity_key))
