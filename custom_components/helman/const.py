from .slot_grid import SLOT_MINUTES

DOMAIN = "helman"
NAME = "Helman Energy"
CUSTOM_COMPONENTS = "custom_components"
STORAGE_VERSION = 1
STORAGE_KEY = f"{DOMAIN}.config"
FORECAST_SNAPSHOT_STORAGE_KEY = f"{DOMAIN}.forecast_snapshot"
FORECAST_SNAPSHOT_STORAGE_VERSION = 1
SCHEDULE_STORAGE_KEY = f"{DOMAIN}.schedule"
SCHEDULE_STORAGE_VERSION = 1
DAY_CONTEXT_STORAGE_KEY = f"{DOMAIN}.day_context"
# v2 (#264): the freeze store became a hysteresis store, keyed by local date
# *and* optimizer instance id. v1 records carry no optimizer key and are dropped
# on load rather than migrated.
DAY_CONTEXT_STORAGE_VERSION = 2
EV_SESSIONS_STORAGE_KEY = f"{DOMAIN}.ev_sessions"
# v1 segments followed the run mode, v2 the charge power: an older store is
# dropped and rebuilt by backfill rather than merged.
EV_SESSIONS_STORAGE_VERSION = 2
DAY_CLASSIFICATION_SURPLUS = "surplus"
DAY_CLASSIFICATION_TIGHT = "tight"
DAY_CLASSIFICATION_DEFICIT = "deficit"

# Fired whenever something a helman card draws has been rewritten: the schedule
# document, the plan, the config, the solar bias model, or a training job's
# result (once per finished job, never on start). Deliberately coarse —
# the payload's ``kind`` is advisory, and a subscriber is expected to reload
# everything it renders regardless of which kind arrived. One event type means a
# new write path cannot be added that forgets to announce itself.
EVENT_DATA_CHANGED = f"{DOMAIN}_data_changed"
DATA_CHANGED_KIND_SCHEDULE = "schedule"
DATA_CHANGED_KIND_PLAN = "plan"
DATA_CHANGED_KIND_CONFIG = "config"
DATA_CHANGED_KIND_SOLAR_BIAS = "solar_bias"
DATA_CHANGED_KIND_TRAINING = "training"

# Dispatcher signals from the coordinator to its own entities, each suffixed
# with the config entry id by `entry_signal`. ``SIGNAL_FORECAST_PUBLISHED``
# carries the refresh reason: the forecast and price sensors read their value
# off the coordinator, so a publish only tells them to write their state now.
# ``SIGNAL_LIVE_TICK`` carries one tick's computed values, keyed by the default
# entity id of the sensor each belongs to.
SIGNAL_FORECAST_PUBLISHED = f"{DOMAIN}_forecast_published"
SIGNAL_LIVE_TICK = f"{DOMAIN}_live_tick"


def entry_signal(signal: str, entry_id: str) -> str:
    """``signal`` scoped to one config entry."""
    return f"{signal}_{entry_id}"


#: The forecast refresh ``reason`` for the quarter-hour timer tick, the one
#: rebuild that lands on a :00/:15/:30/:45 boundary. The five battery/grid
#: current-slot sensors gate their *republish* on this: an off-beat rebuild that
#: still produced a full first slot would otherwise re-write the same value
#: mid-slot, and HA's time-weighted hourly ``mean`` -- what a purged day reads
#: back -- shifts with every such write.
#:
#: This gate does *not* stop a partial value: it guards only the publish signal,
#: and Home Assistant writes a sensor's state by other routes too
#: (``async_add_entities``, ``homeassistant.update_entity``, a registry rename),
#: each reading the accessor directly. The partial-value guard is in
#: :meth:`HelmanCoordinator.get_battery_forecast_current`, which refuses a first
#: entry whose ``durationHours`` is short of a full slot.
SLOT_ALIGNED_REFRESH_REASON = "slot_refresh"

# Version of the stored config document. Bumped when a stored shape changes in
# a way that needs migrating on load; absent means version 1 (pre-unification).
CONFIG_DOCUMENT_VERSION = 32

# The card texts config version 27 retired, under ``visualization`` and under
# each ``energy_nodes`` block: the card localizes them. The migration drops
# them on load and validation refuses them on save.
RETIRED_UI_TEXT_KEYS = (
    "sources_title",
    "consumers_title",
    "groups_title",
    "others_group_label",
)
RETIRED_ENERGY_NODE_TEXT_KEYS = ("source_name", "consumption_name")

DAY_CLASSIFICATIONS = (
    DAY_CLASSIFICATION_SURPLUS,
    DAY_CLASSIFICATION_TIGHT,
    DAY_CLASSIFICATION_DEFICIT,
)
DAY_CONTEXT_DEFAULT_DEFICIT_BELOW_RATIO = 0.7
DAY_CONTEXT_DEFAULT_SURPLUS_ABOVE_RATIO = 1.3
IMPORT_BAND_LEVEL_CHEAP = "cheap"
IMPORT_BAND_LEVEL_EXPENSIVE = "expensive"
SCHEDULE_SLOT_MINUTES = SLOT_MINUTES
SCHEDULE_HORIZON_HOURS = 48
SCHEDULE_ACTION_EMPTY = "empty"
SCHEDULE_ACTION_NORMAL = "normal"
SCHEDULE_ACTION_CHARGE_TO_TARGET_SOC = "charge_to_target_soc"
SCHEDULE_ACTION_DISCHARGE_TO_TARGET_SOC = "discharge_to_target_soc"
SCHEDULE_ACTION_STOP_CHARGING = "stop_charging"
SCHEDULE_ACTION_STOP_DISCHARGING = "stop_discharging"
SCHEDULE_ACTION_STOP_EXPORT = "stop_export"
SCHEDULE_ACTION_KINDS = {
    SCHEDULE_ACTION_EMPTY,
    SCHEDULE_ACTION_NORMAL,
    SCHEDULE_ACTION_CHARGE_TO_TARGET_SOC,
    SCHEDULE_ACTION_DISCHARGE_TO_TARGET_SOC,
    SCHEDULE_ACTION_STOP_CHARGING,
    SCHEDULE_ACTION_STOP_DISCHARGING,
    SCHEDULE_ACTION_STOP_EXPORT,
}
SCHEDULE_EXECUTOR_INTERVAL_SECONDS = 30
# Freshness window for the pre-execution reality check: when the current plan is
# younger than this, the executor trusts its condition_met stamps as-is. Only
# when the plan is older does the executor re-evaluate conditions and, if any
# result differs from the plan, defer execution and re-plan first. Must comfort-
# ably exceed a re-plan's duration so the re-plan -> execute hop settles inside
# the window and does not bounce back and forth.
AUTOMATION_CONDITION_PLAN_FRESHNESS_SECONDS = 30
#: The consumer-side total: house + battery charging + grid export. It sat on
#: ``house_consumption_power`` until config entry version 3 moved it here.
CONSUMPTION_TOTAL_ENTITY_ID = "sensor.helman_consumer_total_power"
#: Measured house consumption, the sum of the per-phase sensors below.
HOUSE_CONSUMPTION_ENTITY_ID = "sensor.helman_house_consumption_power"


def house_consumption_phase_entity_id(phase: int) -> str:
    """The measured house consumption sensor of one phase (1-3)."""
    return f"{HOUSE_CONSUMPTION_ENTITY_ID}_l{phase}"


PRODUCTION_TOTAL_ENTITY_ID = "sensor.helman_house_supply_power"
BATTERY_TIME_TO_FULL_ENTITY_ID = "sensor.helman_battery_time_to_full"
BATTERY_TIME_TO_EMPTY_ENTITY_ID = "sensor.helman_battery_time_to_empty"
#: The import rate Helman itself publishes so the recorder archives it. Nothing
#: else records what a kilowatt-hour cost, because the rate is computed from the
#: window config rather than read off an entity; once a slot elapses, this
#: sensor's history is the only record that it applied. The inspector reads it
#: back by this id, so it is pinned here rather than left to entity-id slugging.
GRID_IMPORT_PRICE_ENTITY_ID = "sensor.helman_grid_import_price"
#: The export rate Helman mirrors so the recorder archives it. The rate itself
#: comes from a third-party spot-price entity, which typically declares no
#: ``state_class`` and therefore has no long-term statistics at all -- so the
#: aggregate views, which price history hour by hour off statistics, had nothing
#: to value an export with. Mirroring it into an entity Helman owns hands that
#: archiving to the recorder for good, whatever the upstream integration decides
#: to declare. Pinned here for the same reason as the import id: the inspector
#: reads it back by name.
GRID_EXPORT_PRICE_ENTITY_ID = "sensor.helman_grid_export_price"
#: The bias-corrected "how much is still to come today" figure Helman derives
#: from the solar forecast and publishes itself. It used to be a configurable
#: entity id, which only ever pointed back at this very sensor -- a setting
#: whose single correct value was Helman's own output. The card reads it back
#: by this id, so it is pinned here rather than left to entity-id slugging.
SOLAR_REMAINING_TODAY_ENERGY_ENTITY_ID = "sensor.helman_solar_forecast_today_remaining"
#: Helman's own inverter mode select, created when the inverter's hardware
#: profile carries a mode table. The profile points ``controls.mode`` at it,
#: found in the registry by this unique id (a renamed entity id still
#: resolves), and by the suggested id before it is first registered.
INVERTER_MODE_UNIQUE_ID = "helman_inverter_mode"
INVERTER_MODE_ENTITY_ID = "select.helman_inverter_mode"

#: Helman's EV charging switch, one per device whose hardware profile has
#: ``charging``: its unique id is this prefix and the device's id.
EV_CHARGING_UNIQUE_ID_PREFIX = "helman_ev_charging_"

#: Single source of truth for the sensor-platform entity registry migration
#: (``__init__.async_migrate_entry``) run when a config entry upgrades from
#: version 1 to version 2. Each row is
#: ``(old_unique_id_suffix, new_suffix, migrate_entity_id)`` where ``new_suffix``
#: is what both the new ``unique_id`` (``f"{entry_id}_{new_suffix}"``) and, when
#: ``migrate_entity_id`` is true, the new entity id
#: (``f"sensor.helman_{new_suffix}"``) are built from -- the same rule
#: ``sensor.py`` itself follows, so migrated and freshly-created entities always
#: land on the same ids. ``migrate_entity_id`` is false only for the battery
#: time-to-full/empty sensors: their *entity* id was already right, and only
#: their ``unique_id`` (missing the ``time_`` segment) needed the fix.
#: The dynamically-created unmeasured-power sensors are not listed here --
#: they are migrated by pattern, since their ids are only known from the tree
#: at runtime -- see ``async_migrate_entry``.
SENSOR_UNIQUE_ID_MIGRATIONS: tuple[tuple[str, str, bool], ...] = (
    ("battery_to_full", "battery_time_to_full", False),
    ("battery_to_empty", "battery_time_to_empty", False),
    ("consumption_total", "house_consumption_power", True),
    ("production_total", "house_supply_power", True),
    ("energy_production_today", "solar_forecast_today", True),
    ("energy_production_tomorrow", "solar_forecast_tomorrow", True),
    ("energy_production_d2", "solar_forecast_d2", True),
    ("energy_production_d3", "solar_forecast_d3", True),
    ("energy_production_d4", "solar_forecast_d4", True),
    ("energy_production_d5", "solar_forecast_d5", True),
    ("energy_production_d6", "solar_forecast_d6", True),
    ("energy_production_d7", "solar_forecast_d7", True),
    ("energy_production_today_remaining", "solar_forecast_today_remaining", True),
)
#: The version 2 -> 3 rows, same shape as above: the consumer-side total moves
#: off ``house_consumption_power`` so the measured house consumption sensor can
#: take that id with a clean history.
SENSOR_UNIQUE_ID_MIGRATIONS_V3: tuple[tuple[str, str, bool], ...] = (
    ("house_consumption_power", "consumer_total_power", True),
)
#: Suffix that marks a unique id as an unmeasured-power sensor under the old
#: scheme (``f"{entry_id}_{node_id}_unmeasured_power"``), for the migration's
#: pattern-based branch.
UNMEASURED_POWER_UNIQUE_ID_SUFFIX = "_unmeasured_power"
HOUSE_FORECAST_DEFAULT_MIN_HISTORY_DAYS = 14
HOUSE_FORECAST_DEFAULT_TRAINING_WINDOW_DAYS = 56
HOUSE_FORECAST_DEFAULT_MIN_SLOT_POINTS = 2
HOUSE_FORECAST_LOWER_PERCENTILE = 0.10
HOUSE_FORECAST_UPPER_PERCENTILE = 0.90
HOUSE_FORECAST_MODEL_ID = "hour_of_week_winsorized_mean"
FORECAST_CANONICAL_GRANULARITY_MINUTES = SLOT_MINUTES
DEFAULT_FORECAST_DAYS = 7
MAX_FORECAST_DAYS = 14
# When the forecast payload starts reporting itself as stale. The rebuild runs
# every 15 minutes, so a slow run or one missed tick lands around 30 minutes —
# jitter, not a fault. An hour means four consecutive failures.
FORECAST_STALE_AFTER_SECONDS = 3600
BATTERY_CAPACITY_FORECAST_CACHE_TTL_SECONDS = 300
BATTERY_CAPACITY_FORECAST_DEFAULT_CHARGE_EFFICIENCY = 0.95
BATTERY_CAPACITY_FORECAST_DEFAULT_DISCHARGE_EFFICIENCY = 0.95
BATTERY_CAPACITY_FORECAST_MODEL_ID = "battery_net_load_fractional_hour_v1"
#: The power each energy node's flow is drawn at full scale when its config
#: names no ``max_power``, W.
SOLAR_DEFAULT_MAX_POWER_W = 5000
BATTERY_DEFAULT_MAX_POWER_W = 5000
GRID_DEFAULT_MAX_POWER_W = 11500
DEFAULT_APPLIANCE_ICON = "mdi:lightning-bolt"
#: How far back an appliance's energy history is read when its config names
#: no ``lookback_days``, and a shared meter's window when no member names one.
DEFAULT_HISTORY_LOOKBACK_DAYS = 30

# Compiled frontend (card + config editor), served as static files
FRONTEND_COMPILED_FOLDER = "frontend_compiled"
FRONTEND_URL_BASE = "/helman_frontend"
CARD_FILENAME = "helman-card.js"
CARD_URL = f"{FRONTEND_URL_BASE}/{CARD_FILENAME}"

PANEL_FILENAME = "helman-config-editor.js"
PANEL_URL = f"/api/panel_custom/{DOMAIN}-config"
PANEL_TITLE = f"{NAME} Config"
PANEL_ICON = "mdi:home-lightning-bolt-outline"
PANEL_NAME = "helman-config-editor-panel"
PANEL_FRONTEND_URL_PATH = f"{DOMAIN}-config"

# Solar bias correction storage defaults and keys
SOLAR_BIAS_STORAGE_KEY = f"{DOMAIN}.solar_bias_correction"
SOLAR_BIAS_STORAGE_VERSION = 2
SOLAR_BIAS_SUPPORTED_STORE_VERSION = 2
SOLAR_BIAS_DEFAULT_ENABLED = True
SOLAR_BIAS_DEFAULT_MIN_HISTORY_DAYS = 10
SOLAR_BIAS_DEFAULT_MAX_TRAINING_WINDOW_DAYS = 90
SOLAR_BIAS_DEFAULT_TRAINING_TIME = "03:00"
SOLAR_BIAS_DEFAULT_CLAMP_MIN = 0.0
SOLAR_BIAS_DEFAULT_CLAMP_MAX = 3.0
SOLAR_BIAS_DEFAULT_MIN_VALID_SLOT_DAYS = 5
SOLAR_BIAS_DEFAULT_AGGREGATION_METHOD = "ratio_of_sums"
SOLAR_BIAS_DEFAULT_MAX_INTERPOLATED_CONSECUTIVE_SLOTS = 2
SOLAR_BIAS_AGGREGATION_METHODS = ("ratio_of_sums", "trimmed_mean")
# Curtailment inference: how much export still counts as "nothing went out"
# (a deadband around zero, not a real export), and how far below the day's own
# forecast a slot must land before the shortfall reads as clipping.
SOLAR_BIAS_DEFAULT_CURTAILMENT_MAX_EXPORT_W = 50.0
SOLAR_BIAS_DEFAULT_CURTAILMENT_MAX_ACTUAL_FORECAST_RATIO = 0.8

# Data-glitch inference: how much forecast a neighbouring slot must carry
# before a zero reads as a glitch rather than as night, and how long after a
# gap a backfilled meter reading still counts.
SOLAR_BIAS_DEFAULT_DATA_GLITCH_MIN_NEIGHBOUR_FORECAST_WH = 200.0
SOLAR_BIAS_DEFAULT_DATA_GLITCH_BACKFILL_MAX_MINUTES = 120

# Live day ratio: how much of today's corrected forecast energy must lie in
# elapsed slots before today's realized ratio is trusted in full, and the
# bounds that ratio is clamped to before it scales the rest of today.
SOLAR_BIAS_DEFAULT_LIVE_DAY_RATIO_ENABLED = True
SOLAR_BIAS_DEFAULT_LIVE_DAY_RATIO_FULL_CONFIDENCE_SHARE = 0.5
SOLAR_BIAS_DEFAULT_LIVE_DAY_RATIO_MIN_RATIO = 0.3
SOLAR_BIAS_DEFAULT_LIVE_DAY_RATIO_MAX_RATIO = 2.0

# Snow cover on the panels (#796): the model's four tunable constants, and its
# store. Calibrated on three events from one roof (Jan, Feb and Nov 2026), so
# they are settings; the observation thresholds stay in snow_cover/model.py.
SNOW_COVER_STORAGE_KEY = f"{DOMAIN}.snow_cover"
SNOW_COVER_STORAGE_VERSION = 1
SNOW_COVER_DEFAULT_ENABLED = True
#: Precipitation counts as snow at or below this temperature, °C.
SNOW_COVER_DEFAULT_SNOW_TEMPERATURE_C = 1.0
#: The snowfall that covers the panels fully, mm of water.
SNOW_COVER_DEFAULT_FULL_COVER_SNOWFALL_MM = 1.0
#: Cover melted per degree above freezing per hour.
SNOW_COVER_DEFAULT_MELT_PER_DEGREE_HOUR = 0.004
#: Cover cleared per hour of full sun (raw forecast at the rated power).
SNOW_COVER_DEFAULT_CLEARING_PER_SUN_HOUR = 0.25
SNOW_COVER_SENSOR_ENTITY_ID = "sensor.helman_solar_snow_cover"
SNOW_COVER_SET_BUTTON_ENTITY_ID = "button.helman_solar_snow_set"
SNOW_COVER_CLEAR_BUTTON_ENTITY_ID = "button.helman_solar_snow_clear"
