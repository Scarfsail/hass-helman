"""What each optimizer kind accepts — one declaration per kind, read by everyone.

The config reader, the config validator and the schema served to the visual
editor all walk this registry, so "what the editor lets you build" and "what the
reader accepts" cannot drift. Adding a sixth kind is an entry here plus its
decision logic; it is a *declaration*, not five parallel implementations.

The registry exists because five concrete kinds were duplicating the same ten
helpers — it is extracted from real duplication. No plugin loading, no dynamic
registration, no user-defined condition types.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Any

from ..appliances.climate_appliance import SUPPORTED_CLIMATE_MODES
from ..const import DAY_CLASSIFICATIONS, EV_SOLAR_CHARGING_KIND
from ..controllables.config import CONTROLLABLE_ID_INVERTER
from ..controllables.spec import (
    appliance_controllable_kinds,
    controllable_kinds_for_optimizer_kind,
)
from . import fields as F
from .conditions.types import CONDITION_TYPES, ConditionType, Scope
from .fields import Field, OptimizerConfigError

#: The two config buckets an optimizer kind can fall into. See
#: :attr:`OptimizerSpec.bucket`.
OPTIMIZER_BUCKET_APPLIANCE = "appliance"
OPTIMIZER_BUCKET_SYSTEM = "system"

@dataclass(frozen=True)
class OptimizerSpec:
    """The config surface and write behaviour of one optimizer kind."""

    kind: str
    #: Identity — what this optimizer acts on. Never overridable by a group.
    target: tuple[Field, ...] = ()
    #: Master defaults. Every key is overridable per condition group.
    params: tuple[Field, ...] = ()
    #: Condition types this kind accepts, in the order the editor offers them.
    condition_types: tuple[str, ...] = ()
    #: Optional titled sections the editor groups :attr:`condition_types` into,
    #: as ``(section key, condition-type keys)`` pairs covering every condition
    #: type exactly once, in order. Empty renders the conditions as one list.
    condition_sections: tuple[tuple[str, tuple[str, ...]], ...] = ()
    #: The granularity at which this kind resolves *params* — independent of the
    #: scope of its conditions. A DAY- or RUN-scoped kind may accept SLOT-scoped
    #: conditions, in which case different slots of one day can match different
    #: groups; :meth:`~.conditions.Eligibility.for_day` resolves that to the
    #: first group in config order, deterministically. What such a kind must not
    #: do is place actions on slots its own group does not own — see
    #: ``appliance_runtime``, which intersects its window with the resolved group's
    #: slots before ranking.
    param_scope: Scope = Scope.SLOT
    #: Whether phase 1 plans this kind to estimate its demand for the system
    #: optimizers. ``False`` for a kind whose demand must not shape the inverter
    #: plan: the car takes only the solar surplus the battery leaves, so the
    #: battery is planned as if the car were not there.
    estimates_demand: bool = True
    #: Cross-field checks over *resolved* params (master merged with a group's
    #: override), so a group cannot produce a combination no single pass sees.
    #: Called as ``validate(params, condition_values, path=…)``; the second
    #: argument is ``None`` at master level, where no group is in scope yet, and
    #: the group's resolved condition values otherwise.
    validate: Callable[..., None] | None = None
    #: What "Add <kind>" seeds in the editor. Lives beside the schema so adding
    #: a kind stays one Python declaration — required fields have no schema
    #: default to fall back on, and a blank window helps nobody.
    new_draft: dict[str, Any] = field(default_factory=dict)
    condition_type_list: tuple[ConditionType, ...] = field(init=False)

    def __post_init__(self) -> None:
        object.__setattr__(
            self,
            "condition_type_list",
            tuple(CONDITION_TYPES[key] for key in self.condition_types),
        )

    @property
    def controllable_kinds(self) -> tuple[str, ...]:
        """Controllable kinds this optimizer may target, from the other registry.

        Derived, never declared here: :data:`..controllables.spec.CONTROLLABLE_SPECS`
        owns "what may drive me" per kind, and stating the inverse a second time
        is how the editor's picker and the validator would come to disagree.
        """
        return controllable_kinds_for_optimizer_kind(self.kind)

    @property
    def bucket(self) -> str:
        """Which config bucket this kind belongs to: ``appliance`` or ``system``.

        Derived from :attr:`controllable_kinds`, never declared here: an
        optimizer is an appliance optimizer exactly when every controllable
        kind it may drive is itself an appliance kind (one whose
        ``affects_consumption`` marks it as having demand of its own — see
        :func:`..controllables.spec.appliance_controllable_kinds`). A kind no
        controllable accepts returns ``system``, matching the existing "empty
        tuple reads as nothing may be targeted" convention. This is the one
        place *config-level* bucket membership is decided — parsing,
        migration, validation and the editor all read this property, never a
        literal kind list. ``pipeline.py``'s three-phase run
        (:func:`..pipeline.run_optimizer_loop_pure`) reads the config's own
        ``AutomationConfig.enabled_appliance_optimizers`` /
        ``enabled_system_optimizers`` (#271, P1) rather than this property
        directly, but those are themselves built from it.
        """
        appliance_kinds = appliance_controllable_kinds()
        controllable_kinds = self.controllable_kinds
        if controllable_kinds and all(
            kind in appliance_kinds for kind in controllable_kinds
        ):
            return OPTIMIZER_BUCKET_APPLIANCE
        return OPTIMIZER_BUCKET_SYSTEM

    def to_dict(self) -> dict[str, Any]:
        """Serialise for ``helman/get_optimizer_schema``."""
        return {
            "kind": self.kind,
            "target": [f.to_dict() for f in self.target],
            "params": [f.to_dict() for f in self.params],
            "conditionTypes": [
                {
                    "key": condition.key,
                    "scope": condition.scope.value,
                    "field": condition.field.to_dict(),
                }
                for condition in self.condition_type_list
            ],
            "conditionSections": [
                {"key": key, "conditionTypes": list(condition_keys)}
                for key, condition_keys in self.condition_sections
            ],
            "controllableKinds": list(self.controllable_kinds),
            "bucket": self.bucket,
            "newDraft": self.new_draft,
        }


def _validate_battery_reserve(
    params: Mapping[str, Any],
    condition_values: Mapping[str, Any] | None,
    *,
    path: str,
) -> None:
    if condition_values is None:
        return
    dip_floor = condition_values.get("solar_dip_floor_soc")
    if dip_floor is not None:
        if dip_floor > condition_values["reserve_floor_soc"]:
            # The hook is handed the group's `.params` path; the dip floor is a
            # key of the group itself.
            raise OptimizerConfigError(
                path=f"{path.removesuffix('.params')}.solar_dip_floor_soc",
                code="invalid_value",
                message="Solar dip floor must not exceed the reserve floor",
            )
        dip_buffer = condition_values.get("solar_dip_buffer_pct") or 0
        buffer = condition_values.get("expensive_window_buffer_pct") or 0
        if dip_floor + dip_buffer > condition_values["reserve_floor_soc"] + buffer:
            raise OptimizerConfigError(
                path=f"{path.removesuffix('.params')}.solar_dip_buffer_pct",
                code="invalid_value",
                message=(
                    "Solar dip floor plus its buffer must not exceed the reserve"
                    " plus its buffer"
                ),
            )


def _validate_window(
    params: Mapping[str, Any],
    _condition_values: Mapping[str, Any] | None = None,
    *,
    path: str,
) -> None:
    window = params.get("window") or {}
    if _minutes(window.get("end")) <= _minutes(window.get("start")):
        raise OptimizerConfigError(
            path=f"{path}.window.end",
            code="invalid_value",
            message=f"{path}.window.end must be after {path}.window.start",
        )


def _validate_appliance_runtime(
    params: Mapping[str, Any],
    condition_values: Mapping[str, Any] | None,
    *,
    path: str,
) -> None:
    window = params.get("window")
    daily_minimum = params.get("daily_minimum")
    if window:
        _validate_window(params, path=path)
    if window and daily_minimum:
        window_hours = (_minutes(window.get("end")) - _minutes(window.get("start"))) / 60
        min_hours_per_day = daily_minimum["min_hours_per_day"]
        if window_hours < min_hours_per_day:
            raise OptimizerConfigError(
                path=f"{path}.window",
                code="invalid_value",
                message=(
                    f"{path}.window must be at least "
                    f"{path}.daily_minimum.min_hours_per_day wide "
                    f"({window_hours:g}h < {min_hours_per_day:g}h)"
                ),
            )

    # An uncapped group places on *every* slot it owns, so one that narrows
    # nothing turns the appliance on for the whole horizon. `run_when` carries an
    # all-classifications default, so it only counts when it is narrower than
    # that — otherwise the check could never fire. A self-gating condition
    # contributes an all-true mask *by definition*, so it narrows nothing either
    # and must not be allowed to satisfy the rule on its own; a qualifier is not
    # a test at all, and carries a default, so it would satisfy the rule for
    # every group ever written.
    if daily_minimum is None and condition_values is not None and not window:
        narrows = any(
            not CONDITION_TYPES[key].self_gating
            and not CONDITION_TYPES[key].qualifier
            and (key != "run_when" or set(value) != set(DAY_CLASSIFICATIONS))
            for key, value in condition_values.items()
        )
        if not narrows:
            raise OptimizerConfigError(
                path=path,
                code="invalid_value",
                message=(
                    f"{path} has no daily_minimum and no window, so its condition "
                    "group must narrow the horizon: set a condition, narrow "
                    "run_when, or add a window"
                ),
            )


def _minutes(hhmm: object) -> int:
    hour, _, minute = str(hhmm).partition(":")
    return int(hour) * 60 + int(minute)


#: Every kind names what it acts on the same way: by controllable id. The three
#: inverter kinds used to imply their target from their own ``kind``, which made
#: "which optimizers act on this thing" unanswerable without knowing the
#: kind-to-domain mapping by heart. They now carry the field with the reserved
#: inverter id as its default, so an existing config that omits it keeps meaning
#: what it meant and nothing infers a target from a kind.
_INVERTER_TARGET = (F.string("controllable_id", default=CONTROLLABLE_ID_INVERTER),)

#: An ordered group: list order is priority order. The pipeline expands it into
#: one single-target step per member, so member *k* plans against a snapshot
#: already carrying members *1..k-1* — see ``_run_optimizer_step``.
_APPLIANCE_TARGET = (
    F.obj_list(
        "controllables",
        F.string("controllable_id"),
        F.string("climate_mode", required=False, choices=SUPPORTED_CLIMATE_MODES),
    ),
)


OPTIMIZER_SPECS: dict[str, OptimizerSpec] = {
    spec.kind: spec
    for spec in (
        OptimizerSpec(
            kind="charge_hold",
            target=_INVERTER_TARGET,
            params=(
                F.obj("window", F.time_hhmm("start"), F.time_hhmm("end")),
                F.obj(
                    "battery_first",
                    F.soc("target_soc"),
                    F.soc("min_soc", default=0),
                    F.margin_pct("margin_pct"),
                ),
            ),
            condition_types=("run_when",),
            param_scope=Scope.DAY,
            validate=_validate_window,
            new_draft={
                "target": {"controllable_id": CONTROLLABLE_ID_INVERTER},
                "params": {
                    "window": {"start": "06:00", "end": "14:00"},
                    "battery_first": {
                        "target_soc": 100,
                        "min_soc": 0,
                        "margin_pct": 20,
                    },
                },
                "conditions": [{"run_when": ["surplus"]}],
            },
        ),
        OptimizerSpec(
            kind="export_price",
            target=_INVERTER_TARGET,
            condition_types=("when_price_below",),
            new_draft={
                "target": {"controllable_id": CONTROLLABLE_ID_INVERTER},
                "conditions": [{"when_price_below": 0}],
            },
        ),
        OptimizerSpec(
            kind="appliance_runtime",
            target=_APPLIANCE_TARGET,
            params=(
                # Absent = uncapped: place every eligible slot instead of just
                # enough to cover a deficit. Both members are required inside, so
                # the "skips without a minimum" combination is unrepresentable —
                # and a group cannot introduce the object either, since
                # `max_consecutive_skips` is required and not overridable.
                F.obj(
                    "daily_minimum",
                    F.positive_number("min_hours_per_day"),
                    # Describes a chain of days, so no single day's group can own
                    # it — `_plan_for_day` reads it from master params only.
                    F.non_negative_int("max_consecutive_skips", overridable=False),
                    required=False,
                ),
                F.obj(
                    "window",
                    F.time_hhmm("start"),
                    F.time_hhmm("end"),
                    required=False,
                ),
            ),
            condition_types=(
                "run_when",
                # A structural precondition, so it precedes the thresholds: a
                # slot the provider does not cover is not eligible at any price.
                "requires_appliance",
                "max_run_price",
                "min_soc_pct",
                "min_solar_coverage_pct",
                # Adjacent, and in this order: the budget, then the floor that
                # qualifies it. The editor renders condition fields in this
                # order, and the two are only readable together.
                "ensure_self_sustainability",
                "self_sustainability_margin_pct",
            ),
            param_scope=Scope.DAY,
            validate=_validate_appliance_runtime,
            new_draft={
                "target": {"controllables": [{"controllable_id": ""}]},
                "params": {
                    "daily_minimum": {
                        "min_hours_per_day": 8,
                        "max_consecutive_skips": 1,
                    },
                    "window": {"start": "08:00", "end": "18:00"},
                },
                "conditions": [{"run_when": ["surplus", "tight"]}],
            },
        ),
        OptimizerSpec(
            kind="battery_reserve",
            target=_INVERTER_TARGET,
            params=(
                F.non_negative_int("charge_start_margin_slots", default=2),
                # A grid-charge ceiling below the inverter's own, so a group can
                # leave the top of the battery free for tomorrow's solar.
                # Absent = no cap beyond the inverter's Battery Charge Upper SoC.
                Field(
                    key="max_grid_charge_soc",
                    type="integer",
                    minimum=1,
                    maximum=100,
                    required=False,
                ),
            ),
            condition_types=(
                "reserve_floor_soc",
                "expensive_window_buffer_pct",
                "hold_reserve_in_expensive_windows",
                "solar_dip_floor_soc",
                "solar_dip_buffer_pct",
            ),
            condition_sections=(
                (
                    "outage_reserve",
                    (
                        "reserve_floor_soc",
                        "expensive_window_buffer_pct",
                        "hold_reserve_in_expensive_windows",
                    ),
                ),
                ("solar_dip", ("solar_dip_floor_soc", "solar_dip_buffer_pct")),
            ),
            validate=_validate_battery_reserve,
            param_scope=Scope.RUN,
            new_draft={
                "target": {"controllable_id": CONTROLLABLE_ID_INVERTER},
                "params": {"charge_start_margin_slots": 2},
                "conditions": [{"reserve_floor_soc": 30}],
            },
        ),
        OptimizerSpec(
            kind="battery_hold_while_ev_charging",
            target=_INVERTER_TARGET,
            params=(
                # The chargers, never a vehicle: nothing reliably says which car
                # is plugged in, and both the schedule and the power sensor
                # belong to the charger.
                F.obj_list(
                    "ev_chargers",
                    F.string("controllable_id"),
                    overridable=False,
                ),
                # Describes the sensors rather than a per-slot policy, so no
                # group may override it — and the watcher never resolves params.
                F.non_negative_int(
                    "sensor_grace_seconds", default=60, overridable=False
                ),
            ),
            condition_types=("when_solar_below_w",),
            param_scope=Scope.SLOT,
            new_draft={
                "target": {"controllable_id": CONTROLLABLE_ID_INVERTER},
                "params": {
                    "ev_chargers": [{"controllable_id": ""}],
                    "sensor_grace_seconds": 60,
                },
                "conditions": [{}],
            },
        ),
        OptimizerSpec(
            kind=EV_SOLAR_CHARGING_KIND,
            # The vehicle is identity too: its limits size the expected slots
            # and its charge limit ends the charge.
            target=(F.string("controllable_id"), F.string("vehicle_id")),
            params=(
                # Percentage points of house battery SoC a charge may use to
                # bridge missing sun; 0 is no bridging.
                F.percent("cloud_tolerance_pct", default=5),
                F.soc("battery_target_soc", default=100),
                F.non_negative_int("min_solar_w", default=100),
                # In the import price's unit; may be negative.
                F.number("export_price_margin", default=0),
            ),
            param_scope=Scope.SLOT,
            estimates_demand=False,
            new_draft={
                "target": {"controllable_id": "", "vehicle_id": ""},
                "params": {
                    "cloud_tolerance_pct": 5,
                    "battery_target_soc": 100,
                    "min_solar_w": 100,
                    "export_price_margin": 0,
                },
                "conditions": [{}],
            },
        ),
    )
}

KNOWN_OPTIMIZER_KINDS: frozenset[str] = frozenset(OPTIMIZER_SPECS)
