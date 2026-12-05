"""Today's running sum of the solar forecast's correction layers (#805)."""

from __future__ import annotations

import importlib
import unittest
from datetime import datetime
from unittest.mock import AsyncMock, patch

from homeassistant.util import dt as dt_util

from _fakes import FakeStorage, forecast_response_builders, make_forecast_service, stored_house_snapshot

from custom_components.helman.solar_bias_correction.correction_layers import (
    TodayCorrectionLayers,
    correction_layers_payload,
)

forecast_service_mod = importlib.import_module("custom_components.helman.forecast.service")
HOUSE_CONFIG = {"energy_nodes": {"house": {"forecast": {"total_energy_entity_id": "sensor.house_total"}}}}


def _at(iso: str) -> datetime:
    return datetime.fromisoformat(iso)


def _layers(raw, profiled, snow_aware, final):
    return {"raw": raw, "profiled": profiled, "snow_aware": snow_aware, "final": final}


def _points(values_by_iso: dict[str, float]):
    return [{"timestamp": iso, "value": value} for iso, value in values_by_iso.items()]


#: Today's 10:00 has elapsed; 10:30 is the slot in progress at NOW, 10:45 and
#: 11:00 are the rest of today and the next day's 00:00 is not today.
NOW = _at("2026-04-25T10:31:00+02:00")
SNAPSHOT = {
    "rawPoints": _points(
        {
            "2026-04-25T10:00:00+02:00": 999.0,
            "2026-04-25T10:30:00+02:00": 999.0,
            "2026-04-25T10:45:00+02:00": 100.0,
            "2026-04-25T11:00:00+02:00": 100.0,
            "2026-04-26T00:00:00+02:00": 999.0,
        }
    ),
    "profilePoints": _points(
        {"2026-04-25T10:45:00+02:00": 200.0, "2026-04-25T11:00:00+02:00": 200.0}
    ),
    "snowAwarePoints": _points(
        {"2026-04-25T10:45:00+02:00": 100.0, "2026-04-25T11:00:00+02:00": 100.0}
    ),
    "correctedPoints": _points(
        {"2026-04-25T10:45:00+02:00": 50.0, "2026-04-25T11:00:00+02:00": 50.0}
    ),
}


class TodayCorrectionLayersTests(unittest.TestCase):
    def test_recorded_slots_plus_the_snapshot_rest_of_today(self):
        layers = TodayCorrectionLayers()
        layers.record(_at("2026-04-25T10:00:00+02:00"), _layers(10.0, 20.0, 15.0, 12.0))
        layers.record(_at("2026-04-25T10:30:00+02:00"), _layers(10.0, 20.0, 15.0, 12.0))

        totals = layers.totals(SNAPSHOT, NOW)

        # Elapsed slots from the record, the rest of today from the snapshot.
        self.assertEqual(totals, _layers(220.0, 440.0, 230.0, 124.0))

    def test_a_slot_counts_once_at_its_first_publication(self):
        layers = TodayCorrectionLayers()
        slot = _at("2026-04-25T10:30:00+02:00")
        layers.record(slot, _layers(10.0, 20.0, 15.0, 12.0))
        # A mid-slot republication is the revision the archive avoids too.
        layers.record(slot, _layers(99.0, 99.0, 99.0, 99.0))

        totals = layers.totals({}, NOW)

        self.assertEqual(totals, _layers(10.0, 20.0, 15.0, 12.0))

    def test_the_sums_reset_at_local_midnight(self):
        layers = TodayCorrectionLayers()
        layers.record(_at("2026-04-24T23:45:00+02:00"), _layers(10.0, 20.0, 15.0, 12.0))

        totals = layers.totals({}, _at("2026-04-25T00:05:00+02:00"))

        self.assertEqual(totals, _layers(0.0, 0.0, 0.0, 0.0))

    def test_a_seed_fills_the_elapsed_slots_the_record_missed(self):
        layers = TodayCorrectionLayers()
        current = _at("2026-04-25T10:30:00+02:00")
        layers.record(current, _layers(1.0, 1.0, 1.0, 1.0))
        archived = {
            layer: _points(
{"2026-04-25T10:00:00+02:00": value})
            for layer, value in _layers(10.0, 20.0, 15.0, 12.0).items()
        }
        # A slot only raw and final were recorded for: the missing layers carry
        # the one before them, as the inspector reads them.
        archived["raw"] += _points({"2026-04-25T09:45:00+02:00": 7.0})
        archived["final"] += _points({"2026-04-25T09:45:00+02:00": 5.0})
        # A slot without a raw value is left out.
        archived["final"] += _points({"2026-04-25T09:30:00+02:00": 3.0})

        layers.seed(current.date(), current, archived)

        self.assertEqual(layers.totals({}, NOW), _layers(18.0, 28.0, 23.0, 18.0))

    def test_a_restart_mid_slot_keeps_the_slots_archived_first_publication(self):
        layers = TodayCorrectionLayers()
        current = _at("2026-04-25T10:30:00+02:00")
        # Published live after the restart, a revision of the slot.
        layers.record(current, _layers(99.0, 99.0, 99.0, 99.0))
        archived = {
            layer: _points({"2026-04-25T10:30:00+02:00": value})
            for layer, value in _layers(10.0, 20.0, 15.0, 12.0).items()
        }

        layers.seed(current.date(), current, archived)
        # A later republication in the slot does not displace it either.
        layers.record(current, _layers(98.0, 98.0, 98.0, 98.0))

        self.assertEqual(layers.totals({}, NOW), _layers(10.0, 20.0, 15.0, 12.0))

    def test_a_seed_without_the_slot_in_progress_keeps_the_live_record(self):
        layers = TodayCorrectionLayers()
        current = _at("2026-04-25T10:30:00+02:00")
        layers.record(current, _layers(1.0, 2.0, 3.0, 4.0))
        archived = {
            layer: _points({"2026-04-25T10:00:00+02:00": 10.0})
            for layer in ("raw", "profiled", "snow_aware", "final")
        }

        layers.seed(current.date(), current, archived)

        self.assertEqual(layers.totals({}, NOW), _layers(11.0, 12.0, 13.0, 14.0))

    def test_a_seed_for_a_day_already_over_is_dropped(self):
        layers = TodayCorrectionLayers()
        layers.record(_at("2026-04-25T00:00:00+02:00"), _layers(1.0, 1.0, 1.0, 1.0))

        layers.seed(
            _at("2026-04-24T23:00:00+02:00").date(),
            _at("2026-04-24T23:00:00+02:00"),
            {"raw": _points({"2026-04-24T22:00:00+02:00": 5.0})},
        )

        self.assertEqual(
            layers.totals({}, _at("2026-04-25T00:05:00+02:00")), _layers(1.0, 1.0, 1.0, 1.0)
        )

    def test_payload_names_each_layer(self):
        self.assertEqual(
            correction_layers_payload(_layers(1.234, 2.0, 3.0, 4.0)),
            {"rawWh": 1.23, "profiledWh": 2.0, "snowAwareWh": 3.0, "finalWh": 4.0},
        )


class ForecastServiceCorrectionLayersTests(unittest.IsolatedAsyncioTestCase):
    """The layers as ``get_forecast`` reports them, beside the bias correction."""

    def _service(self):
        snapshot = {
            "status": "available",
            "generatedAt": NOW.isoformat(),
            "biasCorrection": {"status": "applied", "effectiveVariant": "adjusted"},
            "rawPoints": _points({"2026-04-25T10:30:00+02:00": 10.0}),
            "profilePoints": _points({"2026-04-25T10:30:00+02:00": 20.0}),
            "snowAwarePoints": _points({"2026-04-25T10:30:00+02:00": 15.0}),
            "correctedPoints": _points({"2026-04-25T10:30:00+02:00": 12.0}),
        }
        return make_forecast_service(
            storage=FakeStorage(
                config=HOUSE_CONFIG,
                forecast_snapshot=stored_house_snapshot(HOUSE_CONFIG),
                solar_forecast_snapshot=snapshot,
            )
        )

    @staticmethod
    async def _layers_today(service) -> dict:
        """Today's layer totals in the forecast payload, read at NOW."""
        with patch.object(dt_util, "now", return_value=NOW), forecast_response_builders():
            result = await service.get_forecast()
        return result["solar"]["biasCorrection"]["correctionLayers"]

    async def test_publishing_records_the_current_slot_once(self):
        service = self._service()
        nothing_archived = AsyncMock(return_value={})

        with patch.object(dt_util, "now", return_value=NOW), patch.object(
            forecast_service_mod, "load_archived_forecast_layers", nothing_archived
        ):
            service.publish_forecast_entities(reason="slot_aligned")
            service.publish_forecast_entities(reason="solar_bias_changed")
            totals = await self._layers_today(service)

        # The slot in progress counts once, from its sensors' publication.
        self.assertEqual(totals, correction_layers_payload(_layers(10.0, 20.0, 15.0, 12.0)))

    async def test_the_recorder_seeds_today_once_after_a_restart(self):
        service = self._service()
        archived = {
            layer: _points({"2026-04-25T10:00:00+02:00": value})
            for layer, value in _layers(10.0, 20.0, 15.0, 12.0).items()
        }
        load = AsyncMock(return_value=archived)

        with patch.object(forecast_service_mod, "load_archived_forecast_layers", load):
            await self._layers_today(service)
            totals = await self._layers_today(service)

        load.assert_awaited_once()
        # The slot in progress only from a row of its own, never held forward.
        self.assertEqual(
            load.await_args.kwargs,
            {"hold_until": _at("2026-04-25T10:30:00+02:00"), "strict": True},
        )
        self.assertEqual(totals, correction_layers_payload(_layers(10.0, 20.0, 15.0, 12.0)))

    async def test_a_failed_seed_is_logged_and_tried_again(self):
        service = self._service()
        archived = {"raw": _points({"2026-04-25T10:00:00+02:00": 10.0})}
        load = AsyncMock(side_effect=[RuntimeError("recorder down"), archived])

        with patch.object(forecast_service_mod, "load_archived_forecast_layers", load):
            with self.assertLogs(forecast_service_mod.__name__, "WARNING") as logs:
                await self._layers_today(service)
            totals = await self._layers_today(service)

        self.assertEqual(load.await_count, 2)
        # One line per retry, no traceback: the dashboard polls while it lasts.
        (record,) = logs.records
        self.assertEqual(record.levelname, "WARNING")
        self.assertIsNone(record.exc_info)
        self.assertIn("recorder down", record.getMessage())
        self.assertEqual(totals, correction_layers_payload(_layers(10.0, 10.0, 10.0, 10.0)))


if __name__ == "__main__":
    unittest.main()
