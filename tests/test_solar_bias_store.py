from __future__ import annotations

import asyncio
from datetime import datetime

import pytest
from _fakes import DummyStore, FakeHass, write_stored_document

from custom_components.helman import storage as storage_mod
from custom_components.helman.const import SOLAR_BIAS_STORAGE_KEY
from custom_components.helman.solar_bias_correction import models as models_mod
from custom_components.helman.solar_bias_correction import service as service_mod


@pytest.fixture
def hass(tmp_path):
    """Home Assistant over a temporary config directory, so the store is the real one."""
    return FakeHass(config_dir=str(tmp_path))


def _loaded(hass):
    async def _load():
        store = storage_mod.SolarBiasCorrectionStore(hass)
        await store.async_load()
        return store

    return asyncio.run(_load())


V1_PAYLOAD = {
    "version": 1,
    "profile": {"08:00": 1.12},
    "metadata": {
        "trained_at": "2026-04-24T03:00:04+02:00",
        "training_config_fingerprint": "sha256:deadbeef",
        "usable_days": 12,
        "dropped_days": [],
        "omitted_slot_count": 0,
        "last_outcome": "profile_trained",
    },
}


def test_initial_profile_is_none_after_load(hass):
    assert _loaded(hass).profile is None


def test_save_and_reload_roundtrip(hass):
    payload = {
        "version": 1,
        "profile": {"08:00": 1.12},
        "metadata": {
            "trained_at": "2026-04-24T03:00:04+02:00",
            "training_config_fingerprint": "sha256:deadbeef",
            "usable_days": 12,
        },
    }

    async def _save():
        await storage_mod.SolarBiasCorrectionStore(hass).async_save(payload)

    asyncio.run(_save())

    # A new instance reads the persisted data.
    assert _loaded(hass).profile == payload


def test_load_accepts_v1_payload(hass):
    write_stored_document(hass, SOLAR_BIAS_STORAGE_KEY, V1_PAYLOAD, version=2)

    assert _loaded(hass).profile == V1_PAYLOAD


def test_load_migrates_outer_store_version_1_to_2(hass):
    write_stored_document(hass, SOLAR_BIAS_STORAGE_KEY, V1_PAYLOAD, version=1)

    assert _loaded(hass).profile == V1_PAYLOAD


def test_unsupported_version_is_treated_as_no_profile(hass):
    write_stored_document(
        hass,
        SOLAR_BIAS_STORAGE_KEY,
        {"version": 999, "profile": {"08:00": 0.5}, "metadata": {}},
        version=2,
    )

    assert _loaded(hass).profile is None


def _make_cfg():
    return models_mod.BiasConfig(
        enabled=True,
        min_history_days=2,
        training_time="03:00",
        clamp_min=0.3,
        clamp_max=2.0,
        daily_energy_entity_ids=[],
        total_energy_entity_id=None,
        max_training_window_days=90,
    )


def _service_over(stored: dict):
    """A bias service that loaded ``stored`` out of its store."""
    store = DummyStore()
    store.profile = stored
    service = service_mod.SolarBiasCorrectionService(FakeHass(), store, _make_cfg())
    service.load_stored_profile()
    return service


def _metadata(**fields) -> dict:
    return {
        "trained_at": "2026-04-24T03:00:04+02:00",
        "training_config_fingerprint": "sha256:deadbeef",
        "usable_days": 12,
        "dropped_days": [],
        "factor_min": 0.8,
        "factor_max": 1.2,
        "factor_median": 1.0,
        "omitted_slot_count": 3,
        "last_outcome": "profile_trained",
        "error_reason": None,
        **fields,
    }


def _explainability_of(snapshot):
    return _service_over(
        {"version": 2, "profile": None, "metadata": _metadata(), "trainingExplainability": snapshot}
    ).explainability


def test_metadata_from_dict_defaults_missing_invalidation_fields():
    metadata = _service_over({"version": 2, "profile": None, "metadata": _metadata()}).metadata

    assert metadata is not None
    assert metadata.invalidated_slots_by_date == {}
    assert metadata.invalidated_slot_count == 0


def test_metadata_from_dict_reads_invalidation_fields():
    metadata = _service_over(
        {
            "version": 2,
            "profile": None,
            "metadata": _metadata(
                invalidated_slots_by_date={
                    "2026-04-20": ["10:00", "10:15"],
                    "2026-04-21": ["11:30"],
                },
                invalidated_slot_count=3,
            ),
        }
    ).metadata

    assert metadata is not None
    assert metadata.invalidated_slots_by_date == {
        "2026-04-20": ["10:00", "10:15"],
        "2026-04-21": ["11:30"],
    }
    assert metadata.invalidated_slot_count == 3


def test_training_explainability_from_dict_parses_valid_snapshot():
    parsed = _explainability_of(
        {
            "trainedAt": "2026-04-25T03:00:00+02:00",
            "aggregationMethod": "ratio_of_sums",
            "slots": {
                "12:00": {
                    "factor": 1.34,
                    "rawRatio": 1.34,
                    "clamped": False,
                    "forecastSumWh": 1500,
                    "actualSumWh": 2010,
                    "rows": [
                        {
                            "date": "2026-04-21",
                            "forecastWh": 520,
                            "actualWh": 610,
                            "ratio": 1.1730769231,
                            "status": "included",
                            "reason": None,
                        }
                    ],
                }
            },
        }
    )

    assert parsed is not None
    assert parsed.trained_at == "2026-04-25T03:00:00+02:00"
    assert parsed.aggregation_method == "ratio_of_sums"
    assert parsed.slots["12:00"].rows[0].status == "included"


def test_training_explainability_from_dict_preserves_interpolation_metadata():
    parsed = _explainability_of(
        {
            "trainedAt": "2026-04-25T03:00:00+02:00",
            "aggregationMethod": "ratio_of_sums",
            "slots": {
                "16:00": {
                    "factor": 1.054,
                    "rawRatio": None,
                    "clamped": False,
                    "forecastSumWh": 0,
                    "actualSumWh": 0,
                    "interpolated": True,
                    "interpolationAnchors": {"left": "14:00", "right": "16:15"},
                    "rows": [
                        {
                            "date": "",
                            "forecastWh": None,
                            "actualWh": None,
                            "ratio": None,
                            "status": "interpolated",
                            "reason": "left=14:00,right=16:15",
                        }
                    ],
                }
            },
        }
    )

    assert parsed is not None
    slot = parsed.slots["16:00"]
    assert slot.interpolated is True
    assert slot.interpolation_anchors == ("14:00", "16:15")


def test_training_explainability_from_dict_returns_none_for_missing_snapshot():
    assert _explainability_of(None) is None


def test_async_train_saves_version_2_payload(freeze_now, monkeypatch):
    async def _inner():
        class _DummyStore:
            profile = None

            def __init__(self):
                self.saved_payloads = []

            async def async_save(self, payload):
                self.saved_payloads.append(payload)

        cfg = models_mod.BiasConfig(
            enabled=True,
            min_history_days=2,
            training_time="03:00",
            clamp_min=0.3,
            clamp_max=2.0,
            daily_energy_entity_ids=[],
            total_energy_entity_id=None,
            max_training_window_days=90,
        )
        store = _DummyStore()
        hass = type(
            "Hass",
            (),
            {"bus": type("Bus", (), {"async_fire": lambda *args, **kwargs: None})()},
        )()
        service = service_mod.SolarBiasCorrectionService(hass, store, cfg)

        async def _samples(*args, **kwargs):
            return ["sample"]

        async def _actuals(*args, **kwargs):
            return object()

        monkeypatch.setattr(service_mod, "load_trainer_samples", _samples)
        monkeypatch.setattr(service_mod, "load_actuals_window", _actuals)
        freeze_now(datetime.fromisoformat("2026-04-24T03:00:04+02:00"))
        outcome = models_mod.TrainingOutcome(
            profile=models_mod.SolarBiasProfile(
                factors={"08:00": 1.12},
                omitted_slots=["08:15"],
            ),
            metadata=models_mod.SolarBiasMetadata(
                trained_at="2026-04-24T03:00:04+02:00",
                training_config_fingerprint="sha256:deadbeef",
                usable_days=12,
                dropped_days=[],
                factor_min=0.8,
                factor_max=1.2,
                factor_median=1.0,
                omitted_slot_count=1,
                last_outcome="profile_trained",
                invalidated_slots_by_date={"2026-04-20": ["08:00"]},
                invalidated_slot_count=1,
                error_reason=None,
            ),
        )
        monkeypatch.setattr(service_mod, "train", lambda *args, **kwargs: outcome)
        await service.async_train()

        assert store.saved_payloads[-1]["version"] == 2

    asyncio.run(_inner())
