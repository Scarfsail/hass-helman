from __future__ import annotations

import asyncio
import importlib
from datetime import datetime
from types import SimpleNamespace

import pytest
from _fakes import DummyStore as _DummyStore

models = importlib.import_module("custom_components.helman.solar_bias_correction.models")
service_mod = importlib.import_module("custom_components.helman.solar_bias_correction.service")

NOW = datetime.fromisoformat("2026-04-24T10:00:00+02:00")


@pytest.fixture(autouse=True)
def _stub_training_inputs(monkeypatch):
    async def empty_window(*args, **kwargs):
        return None

    async def empty_day(*args, **kwargs):
        return {}

    async def empty_points(*args, **kwargs):
        return []

    for name, replacement in (
        ("load_actuals_window", empty_window),
        ("load_trainer_samples", empty_points),
    ):
        monkeypatch.setattr(service_mod, name, replacement)


def _make_cfg(
    *,
    slot_invalidation_max_battery_soc_percent: float | None = None,
    live_day_ratio_enabled: bool = True,
) -> models.BiasConfig:
    return models.BiasConfig(
        enabled=True,
        min_history_days=2,
        training_time="03:00",
        clamp_min=0.3,
        clamp_max=2.0,
        aggregation_method="ratio_of_sums",
        daily_energy_entity_ids=[],
        total_energy_entity_id=None,
        slot_invalidation_max_battery_soc_percent=(
            slot_invalidation_max_battery_soc_percent
        ),
        max_training_window_days=90,
        live_day_ratio_enabled=live_day_ratio_enabled,
    )


def _make_hass():
    """A hass whose executor runs inline, so a test sees the fit's real result."""

    async def _executor_job(func, *args):
        return func(*args)

    return SimpleNamespace(
        bus=SimpleNamespace(async_fire=lambda *args, **kwargs: None),
        async_add_executor_job=_executor_job,
    )


def test_training_failed_with_preserved_profile_keeps_adjusted_variant():
    service = service_mod.SolarBiasCorrectionService(
        _make_hass(),
        _DummyStore(),
        _make_cfg(),
     )
    service._profile = models.SolarBiasProfile(factors={"12:00": 2.0}, omitted_slots=[])
    service._metadata = models.SolarBiasMetadata(
        trained_at="2026-04-24T03:00:00+02:00",
        training_config_fingerprint=service_mod.compute_fingerprint(_make_cfg()),
        usable_days=12,
        dropped_days=[],
        factor_min=2.0,
        factor_max=2.0,
        factor_median=2.0,
        omitted_slot_count=0,
        last_outcome="training_failed",
        error_reason="boom",
    )

    result = service.build_adjustment_result(
        [{"timestamp": "2026-04-24T12:00:00+02:00", "value": 10.0}],
        NOW,
        [],
    )

    assert result.status == "training_failed"
    assert result.effective_variant == "adjusted"
    assert result.adjusted_points[0]["value"] == 20.0
    assert result.explainability.error == "boom"


_LIVE_RAW = [
    {"timestamp": f"2026-04-24T{hhmm}:00+02:00", "value": 10.0}
    for hhmm in ("09:00", "09:15", "10:00", "10:15")
]
# Half of the day's forecast has elapsed at half the forecast.
_LIVE_ACTUAL = [
    {"timestamp": f"2026-04-24T{hhmm}:00+02:00", "value": 5.0}
    for hhmm in ("09:00", "09:15")
]


def _make_applied_service(cfg: models.BiasConfig, *, last_outcome="profile_trained"):
    service = service_mod.SolarBiasCorrectionService(_make_hass(), _DummyStore(), cfg)
    service._profile = models.SolarBiasProfile(factors={}, omitted_slots=[])
    service._metadata = models.SolarBiasMetadata(
        trained_at="2026-04-24T03:00:00+02:00",
        training_config_fingerprint=service_mod.compute_fingerprint(cfg),
        usable_days=12,
        dropped_days=[],
        factor_min=1.0,
        factor_max=1.0,
        factor_median=1.0,
        omitted_slot_count=0,
        last_outcome=last_outcome,
    )
    return service


def test_live_day_ratio_scales_the_rest_of_today_when_adjusted_and_enabled():
    service = _make_applied_service(_make_cfg())

    result = service.build_adjustment_result(_LIVE_RAW, NOW, _LIVE_ACTUAL)

    assert result.effective_variant == "adjusted"
    assert [p["value"] for p in result.adjusted_points] == [10.0, 10.0, 5.0, 5.0]
    gauge = result.today_gauge
    assert gauge.at == NOW
    assert (gauge.raw_so_far, gauge.corrected_so_far, gauge.actual_so_far) == (
        20.0,
        20.0,
        10.0,
    )
    # The rest of today is the live-scaled one; the correction caught up fully.
    assert (gauge.raw_rest, gauge.final_rest) == (20.0, 10.0)
    assert gauge.trust == pytest.approx(1.0)
    assert gauge.direction is None


# Snow cover (#796): half the array covered on all four slots.
_SNOW = {
    datetime.fromisoformat(point["timestamp"]): 0.5 for point in _LIVE_RAW
}


def test_snow_applies_before_the_live_day_ratio_so_a_snow_day_is_not_cut_twice():
    service = _make_applied_service(_make_cfg())

    result = service.build_adjustment_result(_LIVE_RAW, NOW, _LIVE_ACTUAL, _SNOW)

    # The elapsed half made 5 of a snow-aware 5: the live ratio is 1, and the
    # rest of today carries the snow alone.
    assert [p["value"] for p in result.adjusted_points] == [10.0, 10.0, 5.0, 5.0]
    assert result.today_gauge.corrected_so_far == pytest.approx(10.0)
    assert result.snow_cover_applied is True


def test_snow_applies_without_a_profile():
    service = service_mod.SolarBiasCorrectionService(_make_hass(), _DummyStore(), _make_cfg())

    result = service.build_adjustment_result(_LIVE_RAW, NOW, _LIVE_ACTUAL, _SNOW)

    assert result.effective_variant == "raw"
    assert [p["value"] for p in result.adjusted_points] == [10.0, 10.0, 5.0, 5.0]
    assert result.snow_cover_applied is True


def test_snow_leaves_elapsed_slots_and_the_raw_points_unchanged():
    service = _make_applied_service(_make_cfg(live_day_ratio_enabled=False))
    raw = [dict(point) for point in _LIVE_RAW]

    result = service.build_adjustment_result(raw, NOW, _LIVE_ACTUAL, _SNOW)

    assert [p["value"] for p in result.adjusted_points[:2]] == [10.0, 10.0]
    assert raw == _LIVE_RAW


def test_snow_ahead_keeps_the_forecast_before_snow_beside_it():
    service = _make_applied_service(_make_cfg())

    result = service.build_adjustment_result(_LIVE_RAW, NOW, _LIVE_ACTUAL, _SNOW)

    # The forecast without the snow cut (#798); the live ratio is 1 here.
    assert [p["value"] for p in result.snow_free_points] == [10.0] * 4


def test_the_forecast_without_snow_keeps_the_live_day_ratio():
    service = _make_applied_service(_make_cfg())
    snow_ahead_only = {slot: cover for slot, cover in _SNOW.items() if slot >= NOW}

    result = service.build_adjustment_result(
        _LIVE_RAW, NOW, _LIVE_ACTUAL, snow_ahead_only
    )

    # The clear morning ran at half its forecast: the live ratio 0.5 scales
    # both lines, so the gap between them is the snow's alone.
    assert [p["value"] for p in result.adjusted_points] == [10.0, 10.0, 2.5, 2.5]
    assert [p["value"] for p in result.snow_free_points] == [10.0, 10.0, 5.0, 5.0]


def test_snow_only_on_elapsed_slots_has_no_forecast_before_snow():
    service = _make_applied_service(_make_cfg())
    elapsed_only = {slot: cover for slot, cover in _SNOW.items() if slot < NOW}

    result = service.build_adjustment_result(_LIVE_RAW, NOW, _LIVE_ACTUAL, elapsed_only)

    assert result.snow_cover_applied is True
    assert result.snow_free_points is None


def test_no_snow_cover_is_the_forecast_as_before():
    service = _make_applied_service(_make_cfg())

    assert service.build_adjustment_result(
        _LIVE_RAW, NOW, _LIVE_ACTUAL, {}
    ).adjusted_points == service.build_adjustment_result(
        _LIVE_RAW, NOW, _LIVE_ACTUAL
    ).adjusted_points


def _values(points):
    return [p["value"] for p in points]


def test_the_result_keeps_every_correction_layer():
    # #805: raw x the slot profile, then x (1 - snow cover) from the current
    # slot on, then the live day ratio on the rest of today.
    service = _make_applied_service(_make_cfg())
    service._profile = models.SolarBiasProfile(
        factors={"10:00": 2.0, "10:15": 2.0}, omitted_slots=[]
    )
    snow_ahead_only = {slot: cover for slot, cover in _SNOW.items() if slot >= NOW}

    result = service.build_adjustment_result(
        _LIVE_RAW, NOW, _LIVE_ACTUAL, snow_ahead_only
    )

    assert _values(result.profile_points) == [10.0, 10.0, 20.0, 20.0]
    assert _values(result.snow_aware_points) == [10.0, 10.0, 10.0, 10.0]
    # The morning ran at half its forecast, so the live ratio halves the rest.
    assert _values(result.adjusted_points) == [10.0, 10.0, 5.0, 5.0]


def test_without_a_profile_the_profiled_layer_is_raw():
    service = service_mod.SolarBiasCorrectionService(_make_hass(), _DummyStore(), _make_cfg())

    result = service.build_adjustment_result(_LIVE_RAW, NOW, _LIVE_ACTUAL, _SNOW)

    assert result.profile_points == _LIVE_RAW
    assert result.profile_points is not _LIVE_RAW
    assert _values(result.snow_aware_points) == [10.0, 10.0, 5.0, 5.0]


def test_without_snow_the_snow_aware_layer_is_the_profiled_one():
    service = _make_applied_service(_make_cfg())

    result = service.build_adjustment_result(_LIVE_RAW, NOW, _LIVE_ACTUAL)

    assert result.snow_aware_points == result.profile_points
    assert _values(result.adjusted_points) == [10.0, 10.0, 5.0, 5.0]


def test_disabled_live_day_ratio_leaves_the_profile_only_forecast():
    enabled = _make_applied_service(_make_cfg())
    disabled = _make_applied_service(_make_cfg(live_day_ratio_enabled=False))

    result = disabled.build_adjustment_result(_LIVE_RAW, NOW, _LIVE_ACTUAL)

    assert result.adjusted_points == enabled.build_adjustment_result(
        _LIVE_RAW, NOW, []
    ).adjusted_points
    assert [p["value"] for p in result.adjusted_points] == [10.0] * 4
    # Still measured for the gauge: the whole miss is left uncorrected.
    gauge = result.today_gauge
    assert gauge.final_rest == 20.0
    assert gauge.trust == pytest.approx(0.5)
    assert gauge.direction == "lower"
    assert (gauge.likely_low, gauge.likely_high) == pytest.approx((10.0, 10.0))


def test_no_gauge_on_the_raw_variant():
    service = _make_applied_service(_make_cfg(), last_outcome="insufficient_history")

    result = service.build_adjustment_result(_LIVE_RAW, NOW, _LIVE_ACTUAL)

    assert result.effective_variant == "raw"
    assert result.today_gauge is None
    assert result.adjusted_points == _LIVE_RAW


def test_training_failed_without_profile_falls_back_to_raw():
    service = service_mod.SolarBiasCorrectionService(
        _make_hass(),
        _DummyStore(),
        _make_cfg(),
     )
    service._metadata = models.SolarBiasMetadata(
        trained_at="2026-04-24T03:00:00+02:00",
        training_config_fingerprint=service_mod.compute_fingerprint(_make_cfg()),
        usable_days=0,
        dropped_days=[],
        factor_min=None,
        factor_max=None,
        factor_median=None,
        omitted_slot_count=0,
        last_outcome="training_failed",
        error_reason="boom",
    )

    result = service.build_adjustment_result(
        [{"timestamp": "2026-04-24T12:00:00+02:00", "value": 10.0}],
        NOW,
        [],
    )

    assert result.status == "training_failed"
    assert result.effective_variant == "raw"
    assert result.adjusted_points[0]["value"] == 10.0


def test_missing_profile_is_not_usable():
    service = service_mod.SolarBiasCorrectionService(
        _make_hass(),
        _DummyStore(),
        _make_cfg(),
     )
    service._metadata = models.SolarBiasMetadata(
        trained_at="2026-04-24T03:00:00+02:00",
        training_config_fingerprint=service_mod.compute_fingerprint(_make_cfg()),
        usable_days=0,
        dropped_days=[],
        factor_min=None,
        factor_max=None,
        factor_median=None,
        omitted_slot_count=0,
        last_outcome="training_failed",
        error_reason="boom",
    )

    assert service._profile is None


def test_insufficient_history_profile_is_not_usable():
    service = service_mod.SolarBiasCorrectionService(
        _make_hass(),
        _DummyStore(),
        _make_cfg(),
     )
    service._profile = models.SolarBiasProfile(
        factors={},
        omitted_slots=["00:00", "00:15"],
    )
    service._metadata = models.SolarBiasMetadata(
        trained_at="2026-04-24T03:00:00+02:00",
        training_config_fingerprint=service_mod.compute_fingerprint(_make_cfg()),
        usable_days=0,
        dropped_days=[],
        factor_min=None,
        factor_max=None,
        factor_median=None,
        omitted_slot_count=96,
        last_outcome="insufficient_history",
        error_reason=None,
    )

    assert not service._has_usable_profile()


def test_runtime_profile_is_usable():
    service = service_mod.SolarBiasCorrectionService(
        _make_hass(),
        _DummyStore(),
        _make_cfg(),
     )
    service._profile = models.SolarBiasProfile(
        factors={"12:00": 2.0},
        omitted_slots=["11:30"],
    )
    service._metadata = models.SolarBiasMetadata(
        trained_at="2026-04-24T03:00:00+02:00",
        training_config_fingerprint=service_mod.compute_fingerprint(_make_cfg()),
        usable_days=12,
        dropped_days=[],
        factor_min=2.0,
        factor_max=2.0,
        factor_median=2.0,
        omitted_slot_count=1,
        last_outcome="profile_trained",
        error_reason=None,
    )

    assert service._has_usable_profile()
    assert service._profile.factors == {"12:00": 2.0}
    assert service._profile.omitted_slots == ["11:30"]


def test_get_status_payload_includes_invalidated_slot_count():
    service = service_mod.SolarBiasCorrectionService(
        _make_hass(),
        _DummyStore(),
        _make_cfg(),
     )
    service._metadata = models.SolarBiasMetadata(
        trained_at="2026-04-24T03:00:00+02:00",
        training_config_fingerprint=service_mod.compute_fingerprint(_make_cfg()),
        usable_days=12,
        dropped_days=[],
        factor_min=2.0,
        factor_max=2.0,
        factor_median=2.0,
        omitted_slot_count=1,
        last_outcome="profile_trained",
        invalidated_slot_count=4,
        error_reason=None,
    )

    old_now = service_mod.dt_util.now
    try:
        from datetime import datetime

        service_mod.dt_util.now = lambda: datetime.fromisoformat(
            "2026-04-24T03:00:00+02:00"
        )
        assert service.get_status_payload()["invalidatedSlotCount"] == 4
    finally:
        service_mod.dt_util.now = old_now


def test_get_status_payload_reports_slot_invalidation_enabled():
    service = service_mod.SolarBiasCorrectionService(
        _make_hass(),
        _DummyStore(),
        _make_cfg(
            slot_invalidation_max_battery_soc_percent=97.0,
        ),
        
    )

    old_now = service_mod.dt_util.now
    try:
        from datetime import datetime

        service_mod.dt_util.now = lambda: datetime.fromisoformat(
            "2026-04-24T03:00:00+02:00"
        )
        payload = service.get_status_payload()
    finally:
        service_mod.dt_util.now = old_now

    assert payload["slotInvalidationEnabled"] is True


def test_reloaded_insufficient_history_payload_keeps_profile_unavailable():
    async def _inner():
        store = _DummyStore()
        store.profile = {
            "version": 1,
            "profile": {
                "factors": {},
                "omitted_slots": ["00:00", "00:15"],
            },
            "metadata": {
                "trained_at": "2026-04-24T03:00:00+02:00",
                "training_config_fingerprint": service_mod.compute_fingerprint(_make_cfg()),
                "usable_days": 0,
                "dropped_days": [],
                "factor_min": None,
                "factor_max": None,
                "factor_median": None,
                "omitted_slot_count": 96,
                "last_outcome": "insufficient_history",
                "error_reason": None,
            },
        }

        service = service_mod.SolarBiasCorrectionService(
            _make_hass(),
            store,
            _make_cfg(),
         )
        await service.async_setup()

        assert not service._has_usable_profile()

    asyncio.run(_inner())


def test_failed_first_training_does_not_persist_phantom_profile_after_reload():
    class _SavingStore:
        profile = None

        def __init__(self) -> None:
            self.saved_payloads = []

        async def async_save(self, payload):
            self.saved_payloads.append(payload)
            self.profile = payload

    async def _inner():
        store = _SavingStore()
        service = service_mod.SolarBiasCorrectionService(
            _make_hass(),
            store,
            _make_cfg(),
         )

        old_now = service_mod.dt_util.now
        old_samples = service_mod.load_trainer_samples
        old_actuals = service_mod.load_actuals_window
        try:
            from datetime import datetime

            now = datetime.fromisoformat("2026-04-24T03:00:00+02:00")
            service_mod.dt_util.now = lambda: now

            async def _samples(*args, **kwargs):
                return ["sample"]

            async def _actuals(*args, **kwargs):
                raise RuntimeError("boom")

            service_mod.load_trainer_samples = _samples
            service_mod.load_actuals_window = _actuals

            payload = await service.async_train()
        finally:
            service_mod.dt_util.now = old_now
            service_mod.load_trainer_samples = old_samples
            service_mod.load_actuals_window = old_actuals

        reloaded = service_mod.SolarBiasCorrectionService(
            _make_hass(),
            store,
            _make_cfg(),
         )
        await reloaded.async_setup()

        assert store.saved_payloads[-1]["profile"] is None
        assert payload["status"] == "training_failed"
        assert payload["effectiveVariant"] == "raw"
        assert reloaded._profile is None
        service_mod.dt_util.now = lambda: now
        try:
            reloaded_status = reloaded.get_status_payload()
        finally:
            service_mod.dt_util.now = old_now
        assert reloaded_status["status"] == "training_failed"
        assert reloaded_status["effectiveVariant"] == "raw"

    asyncio.run(_inner())


def test_insufficient_history_placeholder_is_not_preserved_after_failed_retrain():
    class _SavingStore:
        profile = None

        def __init__(self) -> None:
            self.saved_payloads = []

        async def async_save(self, payload):
            self.saved_payloads.append(payload)
            self.profile = payload

    async def _inner():
        store = _SavingStore()
        service = service_mod.SolarBiasCorrectionService(
            _make_hass(),
            store,
            _make_cfg(),
         )

        service._profile = models.SolarBiasProfile(
            factors={},
            omitted_slots=["00:00", "00:30"],
        )
        service._metadata = models.SolarBiasMetadata(
            trained_at="2026-04-24T03:00:00+02:00",
            training_config_fingerprint=service_mod.compute_fingerprint(_make_cfg()),
            usable_days=0,
            dropped_days=[],
            factor_min=None,
            factor_max=None,
            factor_median=None,
            omitted_slot_count=48,
            last_outcome="insufficient_history",
            error_reason=None,
        )

        old_now = service_mod.dt_util.now
        old_samples = service_mod.load_trainer_samples
        old_actuals = service_mod.load_actuals_window
        try:
            from datetime import datetime

            now = datetime.fromisoformat("2026-04-25T03:00:00+02:00")
            service_mod.dt_util.now = lambda: now

            async def _samples(*args, **kwargs):
                return ["sample"]

            async def _actuals(*args, **kwargs):
                raise RuntimeError("boom")

            service_mod.load_trainer_samples = _samples
            service_mod.load_actuals_window = _actuals

            payload = await service.async_train()
        finally:
            service_mod.dt_util.now = old_now
            service_mod.load_trainer_samples = old_samples
            service_mod.load_actuals_window = old_actuals

        reloaded = service_mod.SolarBiasCorrectionService(
            _make_hass(),
            store,
            _make_cfg(),
         )
        await reloaded.async_setup()

        assert payload["status"] == "training_failed"
        assert payload["effectiveVariant"] == "raw"
        assert service._profile is None
        assert store.saved_payloads[-1]["profile"] is None
        assert reloaded._profile is None

        service_mod.dt_util.now = lambda: now
        try:
            reloaded_status = reloaded.get_status_payload()
        finally:
            service_mod.dt_util.now = old_now
        assert reloaded_status["status"] == "training_failed"
        assert reloaded_status["effectiveVariant"] == "raw"

    asyncio.run(_inner())


def test_failed_retrain_keeps_original_trained_at_for_preserved_profile():
    class _SavingStore:
        profile = None

        def __init__(self) -> None:
            self.saved_payloads = []

        async def async_save(self, payload):
            self.saved_payloads.append(payload)
            self.profile = payload

    async def _inner():
        store = _SavingStore()
        service = service_mod.SolarBiasCorrectionService(
            _make_hass(),
            store,
            _make_cfg(),
         )
        service._profile = models.SolarBiasProfile(
            factors={"12:00": 2.0},
            omitted_slots=[],
        )
        service._metadata = models.SolarBiasMetadata(
            trained_at="2026-04-20T03:00:00+02:00",
            training_config_fingerprint=service_mod.compute_fingerprint(_make_cfg()),
            usable_days=12,
            dropped_days=[],
            factor_min=2.0,
            factor_max=2.0,
            factor_median=2.0,
            omitted_slot_count=0,
            last_outcome="profile_trained",
            error_reason=None,
        )

        old_now = service_mod.dt_util.now
        old_samples = service_mod.load_trainer_samples
        old_actuals = service_mod.load_actuals_window
        try:
            from datetime import datetime

            now = datetime.fromisoformat("2026-04-25T03:00:00+02:00")
            service_mod.dt_util.now = lambda: now

            async def _samples(*args, **kwargs):
                return ["sample"]

            async def _actuals(*args, **kwargs):
                raise RuntimeError("boom")

            service_mod.load_trainer_samples = _samples
            service_mod.load_actuals_window = _actuals

            payload = await service.async_train()
        finally:
            service_mod.dt_util.now = old_now
            service_mod.load_trainer_samples = old_samples
            service_mod.load_actuals_window = old_actuals

        assert payload["status"] == "training_failed"
        assert payload["effectiveVariant"] == "adjusted"
        assert payload["trainedAt"] == "2026-04-20T03:00:00+02:00"
        assert service.get_status_payload()["trainedAt"] == "2026-04-20T03:00:00+02:00"
        assert store.saved_payloads[-1]["metadata"]["trained_at"] == "2026-04-20T03:00:00+02:00"
        # The attempt is recorded on its own: keeping the profile's trained_at
        # must not make a failing night look like no attempt at all.
        assert payload["lastAttemptAt"] == "2026-04-25T03:00:00+02:00"
        assert (
            store.saved_payloads[-1]["metadata"]["last_attempt_at"]
            == "2026-04-25T03:00:00+02:00"
        )
        reloaded = service_mod.SolarBiasCorrectionService(
            _make_hass(), store, _make_cfg()
        , )
        await reloaded.async_setup()
        reloaded_status = _status_payload(reloaded)
        assert reloaded_status["lastAttemptAt"] == "2026-04-25T03:00:00+02:00"
        assert reloaded_status["trainedAt"] == "2026-04-20T03:00:00+02:00"

    asyncio.run(_inner())


def _status_payload(service):
    """The status payload under a real clock; the stubbed one returns None."""
    from datetime import datetime

    old_now = service_mod.dt_util.now
    service_mod.dt_util.now = lambda: datetime.fromisoformat(
        "2026-04-25T12:00:00+02:00"
    )
    try:
        return service.get_status_payload()
    finally:
        service_mod.dt_util.now = old_now


def test_a_legacy_metadata_document_loads_without_an_attempt_time():
    async def _inner():
        store = _DummyStore()
        store.profile = {
            "version": 2,
            "profile": {"factors": {"12:00": 1.1}, "omitted_slots": []},
            "metadata": {
                "trained_at": "2026-04-20T03:00:00+02:00",
                "training_config_fingerprint": service_mod.compute_fingerprint(
                    _make_cfg()
                ),
                "usable_days": 12,
                "dropped_days": [],
                "omitted_slot_count": 0,
                "last_outcome": "profile_trained",
            },
        }
        service = service_mod.SolarBiasCorrectionService(
            _make_hass(), store, _make_cfg()
        , )
        await service.async_setup()

        status = _status_payload(service)
        assert status["lastAttemptAt"] is None
        assert status["trainedAt"] == "2026-04-20T03:00:00+02:00"

    asyncio.run(_inner())


def _cfg_with_inputs(*, total="sensor.pv_total", daily=("sensor.pv_today", "sensor.pv_tomorrow")):
    cfg = _make_cfg()
    cfg.total_energy_entity_id = total
    cfg.daily_energy_entity_ids = list(daily)
    return cfg


def test_the_fingerprint_covers_the_input_entities_in_configured_order():
    base = service_mod.compute_fingerprint(_cfg_with_inputs())
    changes = {
        "total": _cfg_with_inputs(total="sensor.pv_other"),
        "daily entry": _cfg_with_inputs(daily=("sensor.pv_today", "sensor.pv_d2")),
        # Position is the forecast horizon: swapping two sources changes which
        # one feeds which day, so it must never be sorted away.
        "swap": _cfg_with_inputs(daily=("sensor.pv_tomorrow", "sensor.pv_today")),
    }
    for label, cfg in changes.items():
        assert service_mod.compute_fingerprint(cfg) != base, label


def test_async_train_uses_configured_max_training_window_days_for_actuals():
    class _SavingStore:
        profile = None

        async def async_save(self, payload):
            self.profile = payload

    async def _inner():
        cfg = _make_cfg()
        cfg.max_training_window_days = 12
        service = service_mod.SolarBiasCorrectionService(
            _make_hass(),
            _SavingStore(),
            cfg,
         )

        old_now = service_mod.dt_util.now
        old_samples = service_mod.load_trainer_samples
        old_actuals = service_mod.load_actuals_window
        old_train = service_mod.train
        try:
            from datetime import datetime

            now = datetime.fromisoformat("2026-04-24T03:00:00+02:00")
            service_mod.dt_util.now = lambda: now

            async def _samples(*args, **kwargs):
                return []

            async def _actuals(hass, cfg_arg, days, **kwargs):
                assert days == 12
                return models.SolarActualsWindow(slot_actuals_by_date={})

            def _train(samples, actuals, cfg_arg, now):
                return models.TrainingOutcome(
                    profile=models.SolarBiasProfile(factors={}, omitted_slots=[]),
                    metadata=models.SolarBiasMetadata(
                        trained_at=now.isoformat(),
                        training_config_fingerprint=service_mod.compute_fingerprint(cfg_arg),
                        usable_days=cfg_arg.max_training_window_days,
                        dropped_days=[],
                        factor_min=None,
                        factor_max=None,
                        factor_median=None,
                        omitted_slot_count=0,
                        last_outcome="profile_trained",
                        error_reason=None,
                    ),
                )

            service_mod.load_trainer_samples = _samples
            service_mod.load_actuals_window = _actuals
            service_mod.train = _train

            payload = await service.async_train()
        finally:
            service_mod.dt_util.now = old_now
            service_mod.load_trainer_samples = old_samples
            service_mod.load_actuals_window = old_actuals
            service_mod.train = old_train

        assert payload["usableDays"] == 12

    asyncio.run(_inner())


def test_async_train_save_failure_keeps_previous_profile_active():
    class _FailingThenSavingStore:
        profile = None

        def __init__(self) -> None:
            self.calls = 0
            self.saved_payloads = []

        async def async_save(self, payload):
            self.calls += 1
            if self.calls == 1:
                raise RuntimeError("save failed")
            self.saved_payloads.append(payload)

    async def _inner():
        store = _FailingThenSavingStore()
        service = service_mod.SolarBiasCorrectionService(
            _make_hass(),
            store,
            _make_cfg(),
         )
        service._profile = models.SolarBiasProfile(factors={"12:00": 2.0}, omitted_slots=[])
        service._metadata = models.SolarBiasMetadata(
            trained_at="2026-04-23T03:00:00+02:00",
            training_config_fingerprint=service_mod.compute_fingerprint(_make_cfg()),
            usable_days=11,
            dropped_days=[],
            factor_min=2.0,
            factor_max=2.0,
            factor_median=2.0,
            omitted_slot_count=0,
            last_outcome="profile_trained",
            error_reason=None,
        )

        old_now = service_mod.dt_util.now
        old_samples = service_mod.load_trainer_samples
        old_actuals = service_mod.load_actuals_window
        old_train = service_mod.train
        try:
            from datetime import datetime

            service_mod.dt_util.now = lambda: datetime.fromisoformat(
                "2026-04-24T03:00:00+02:00"
            )

            async def _samples(*args, **kwargs):
                return ["sample"]

            async def _actuals(*args, **kwargs):
                return "actuals"

            def _train(samples, actuals, cfg, now):
                assert samples == ["sample"]
                assert actuals == "actuals"
                return models.TrainingOutcome(
                    profile=models.SolarBiasProfile(
                        factors={"12:00": 5.0},
                        omitted_slots=[],
                    ),
                    metadata=models.SolarBiasMetadata(
                        trained_at=now.isoformat(),
                        training_config_fingerprint=service_mod.compute_fingerprint(cfg),
                        usable_days=20,
                        dropped_days=[],
                        factor_min=5.0,
                        factor_max=5.0,
                        factor_median=5.0,
                        omitted_slot_count=0,
                        last_outcome="profile_trained",
                        error_reason=None,
                    ),
                )

            service_mod.load_trainer_samples = _samples
            service_mod.load_actuals_window = _actuals
            service_mod.train = _train

            payload = await service.async_train()
        finally:
            service_mod.dt_util.now = old_now
            service_mod.load_trainer_samples = old_samples
            service_mod.load_actuals_window = old_actuals
            service_mod.train = old_train

        result = service.build_adjustment_result(
            [{"timestamp": "2026-04-24T12:00:00+02:00", "value": 10.0}],
            NOW,
            [],
        )

        assert payload["status"] == "training_failed"
        assert payload["effectiveVariant"] == "adjusted"
        assert service._profile.factors == {"12:00": 2.0}
        assert service._metadata.last_outcome == "training_failed"
        assert result.adjusted_points[0]["value"] == 20.0
        assert store.calls == 2
        assert store.saved_payloads[-1]["profile"]["factors"] == {"12:00": 2.0}

    asyncio.run(_inner())


def test_async_train_runs_the_fit_on_the_executor():
    """The fit is pure arithmetic and must not hold the event loop (#241)."""

    class _Store:
        profile = None

        async def async_save(self, payload):
            self.profile = payload

    async def _inner():
        executor_jobs = []

        async def _executor_job(func, *args):
            executor_jobs.append(func)
            return func(*args)

        hass = SimpleNamespace(
            bus=SimpleNamespace(async_fire=lambda *args, **kwargs: None),
            async_add_executor_job=_executor_job,
        )
        service = service_mod.SolarBiasCorrectionService(hass, _Store(), _make_cfg(), )

        old_now = service_mod.dt_util.now
        old_samples = service_mod.load_trainer_samples
        old_actuals = service_mod.load_actuals_window
        try:
            from datetime import datetime

            now = datetime.fromisoformat("2026-04-24T03:00:00+02:00")
            service_mod.dt_util.now = lambda: now

            async def _samples(*args, **kwargs):
                return []

            async def _actuals(*args, **kwargs):
                return models.SolarActualsWindow(slot_actuals_by_date={})

            service_mod.load_trainer_samples = _samples
            service_mod.load_actuals_window = _actuals

            payload = await service.async_train()
        finally:
            service_mod.dt_util.now = old_now
            service_mod.load_trainer_samples = old_samples
            service_mod.load_actuals_window = old_actuals

        assert executor_jobs == [service_mod.train]
        assert payload["lastOutcome"] == "insufficient_history"
        assert payload["errorReason"] is None

    asyncio.run(_inner())
