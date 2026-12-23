"""What the day cost and what it earned, priced in the backend.

Money used to be derived in the card, from the *drawn* series -- the ones that
stop at the slot in progress. Every energy total on the same panel is summed
from the undropped points, so on today, mid-slot, the two disagreed: the grid
tile reported energy the money tiles had already dropped. Pricing here removes
the second opinion, and these tests pin both halves of the rule the payload now
follows -- the drawn money series stops at the running slot, the totals count
it -- alongside the pricing properties themselves, which moved here from
``frontend/tests/money-model.spec.ts``.
"""

from __future__ import annotations

import importlib
import unittest
from datetime import datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from zoneinfo import ZoneInfo

import pytest
from _fakes import DummyStore as _DummyStore, inspector_recorder, solar_inspector
from _fakes import FakeInspectorLiveSources, _bias_service_config, frozen_now
from custom_components.helman.const import (
    GRID_EXPORT_PRICE_ENTITY_ID,
    GRID_IMPORT_PRICE_ENTITY_ID,
)
from custom_components.helman.solar_bias_correction.trainer import compute_fingerprint

service_mod = importlib.import_module(
    "custom_components.helman.solar_inspector.service"
)
models = importlib.import_module(
    "custom_components.helman.solar_bias_correction.models"
)


@pytest.fixture(autouse=True)
def _fixed_now(monkeypatch):
    from homeassistant.util import dt as dt_util
    monkeypatch.setattr(dt_util, "now", lambda: datetime.fromisoformat("2026-05-11T10:00:00+02:00"))


PRAGUE = ZoneInfo("Europe/Prague")
#: "Now" for every test here: 10:00 local on 2026-05-11.
TODAY = "2026-05-11"


def _make_cfg():
    return models.BiasConfig(
        enabled=True,
        min_history_days=2,
        training_time="03:00",
        clamp_min=0.3,
        clamp_max=2.0,
        aggregation_method="ratio_of_sums",
        daily_energy_entity_ids=["sensor.solar_today"],
        total_energy_entity_id="sensor.solar_total",
    )


PAST_DAY = "2026-05-10"


def _at(day: str, clock: str) -> datetime:
    return datetime.fromisoformat(f"{day}T{clock}:00+02:00")


def _make_service(*, price_snapshot=None):
    hass = SimpleNamespace(
        config=SimpleNamespace(time_zone="Europe/Prague"),
        bus=SimpleNamespace(async_fire=lambda *a, **kw: None),
        states=SimpleNamespace(get=lambda entity_id: None),
    )
    return solar_inspector(
        hass,
        _DummyStore(),
        _make_cfg(),
        live_sources=FakeInspectorLiveSources(
            grid_price_snapshot=lambda: price_snapshot or {},
        ),
        config=_bias_service_config(
            _make_cfg(),
            grid_import="sensor.grid_import",
            grid_export="sensor.grid_export",
        ),
        profile=models.SolarBiasProfile(factors={}, omitted_slots=[]),
        metadata=models.SolarBiasMetadata(
            trained_at="2026-05-01T03:00:00+02:00",
            training_config_fingerprint=compute_fingerprint(_make_cfg()),
            usable_days=5,
            dropped_days=[],
            factor_min=None,
            factor_max=None,
            factor_median=None,
            omitted_slot_count=0,
            last_outcome="profile_trained",
        ),
    )


async def _payload(
    service,
    target_date: str,
    *,
    imported=None,
    exported=None,
    import_rates=None,
    export_rates=None,
):
    """The day's payload over the grid meters' Wh and the recorded rates.

    Each argument maps a slot start (an aware datetime) to its value; the meters
    take Wh, the rails a rate per kWh.
    """

    def _kwh(wh_by_slot):
        return {slot: wh / 1000.0 for slot, wh in (wh_by_slot or {}).items()}

    with inspector_recorder(
        meters={
            "sensor.grid_import": _kwh(imported),
            "sensor.grid_export": _kwh(exported),
        },
        prices={
            GRID_IMPORT_PRICE_ENTITY_ID: dict(import_rates or {}),
            GRID_EXPORT_PRICE_ENTITY_ID: dict(export_rates or {}),
        },
    ), patch.object(
        service_mod,
        "load_house_forecast_points_for_day",
        AsyncMock(return_value=[]),
    ):
        return await service.async_get_inspector_day(target_date)


def _money(payload) -> dict[str, tuple[float | None, float | None]]:
    return {p["slot"]: (p["cost"], p["gain"]) for p in payload["series"]["moneyActual"]}


class TestPricingOneVintage(unittest.IsolatedAsyncioTestCase):
    """The arithmetic, on an elapsed day whose every slot is drawn."""

    async def _priced(self, *, imported=None, exported=None, import_rates=None, export_rates=None):
        def _on_day(by_clock):
            return {_at(PAST_DAY, clock): value for clock, value in (by_clock or {}).items()}

        return await _payload(
            _make_service(),
            PAST_DAY,
            imported=_on_day(imported),
            exported=_on_day(exported),
            import_rates=_on_day(import_rates),
            export_rates=_on_day(export_rates),
        )

    async def test_each_direction_is_priced_at_its_own_rate(self):
        # The case netting destroys: 2 kWh in at 6, 3 kWh out at 1. Net energy
        # is -1 kWh, and no single rate applied to it yields both 12 and 3.
        payload = await self._priced(
            imported={"10:00": 2000.0},
            exported={"10:00": 3000.0},
            import_rates={"10:00": 6.0},
            export_rates={"10:00": 1.0},
        )

        self.assertEqual(_money(payload), {"10:00": (12.0, 3.0)})

    async def test_a_days_money_is_the_sum_of_its_slots(self):
        # 1 kWh at 10 plus 3 kWh at 2 is 16, where 4 kWh at the mean rate of 6
        # would be 24. Mean-rate accounting flatters exactly the days whose
        # consumption avoided the expensive hours.
        payload = await self._priced(
            imported={"10:00": 1000.0, "10:15": 3000.0},
            import_rates={"10:00": 10.0, "10:15": 2.0},
        )

        self.assertAlmostEqual(payload["totals"]["moneyActual"]["cost"], 16.0, places=6)

    async def test_energy_with_no_rate_contributes_nothing_rather_than_zero(self):
        # A day past the recorder's reach has real exported kWh at an unknown
        # rate. Calling that "earned 0" is a claim the data cannot support, so
        # the slot is left out and the tile above it reads an em dash.
        payload = await self._priced(exported={"10:00": 3000.0})

        self.assertEqual(payload["series"]["moneyActual"], [])
        self.assertIsNone(payload["totals"]["moneyActual"])

    async def test_one_priced_direction_yields_the_slot_and_no_gain(self):
        # The slot survives on its priced side -- a slot that imported at a
        # known rate is not lost because its export rail happens to be empty --
        # but the unpriced side is None, not a zero. Those 2 kWh were exported
        # at a rate nobody knows, and "earned 0.00" is the claim the whole
        # module exists to not make.
        payload = await self._priced(
            imported={"10:00": 1000.0},
            exported={"10:00": 2000.0},
            import_rates={"10:00": 4.0},
        )

        self.assertEqual(_money(payload), {"10:00": (4.0, None)})

    async def test_a_vintage_priced_on_one_side_reports_the_other_unknown(self):
        # The day this issue was filed for: an import rail filled from the
        # configured windows, an export rail from before the sell-price entity
        # existed. The cost tile stands, the gain tile reads an em dash -- and
        # the net follows the gain, since a balance missing one direction is
        # just the import bill under another name.
        payload = await self._priced(
            imported={"10:00": 1000.0, "11:00": 500.0},
            exported={"10:00": 2000.0},
            import_rates={"10:00": 4.0, "11:00": 6.0},
        )

        totals = payload["totals"]["moneyActual"]
        self.assertAlmostEqual(totals["cost"], 7.0, places=6)
        self.assertIsNone(totals["gain"])
        self.assertIsNone(totals["net"])

    async def test_a_direction_priced_in_part_sums_the_slots_it_could_price(self):
        # The approximation the span aggregates already make: a rail that loses
        # its rate at the edge of recorder retention still yields a bill for the
        # hours it covers, which is more use than a hole. Only a direction with
        # no priced slot at all goes unknown.
        payload = await self._priced(
            exported={"10:00": 1000.0, "11:00": 2000.0},
            export_rates={"10:00": 3.0},
        )

        totals = payload["totals"]["moneyActual"]
        self.assertIsNone(totals["cost"])
        self.assertAlmostEqual(totals["gain"], 3.0, places=6)
        self.assertIsNone(totals["net"])

    async def test_a_negative_export_rate_makes_the_gain_negative(self):
        # Paying to export is ordinary here: sign carries the direction of the
        # money, and the reader is told by the number rather than by a colour.
        payload = await self._priced(
            exported={"13:00": 4000.0}, export_rates={"13:00": -0.5}
        )

        self.assertEqual(_money(payload), {"13:00": (None, -2.0)})

    async def test_the_repeated_hour_accumulates_before_pricing(self):
        # The autumn fall-back day lives 02:00 twice; both occurrences share
        # the local label, so their energy is summed and priced at its rate.
        fall_back = "2026-10-25"
        with frozen_now(datetime.fromisoformat("2026-10-26T10:00:00+01:00")):
            payload = await _payload(
                _make_service(),
                fall_back,
                imported={
                    datetime.fromisoformat(f"{fall_back}T02:00:00+02:00"): 500.0,
                    datetime.fromisoformat(f"{fall_back}T02:00:00+01:00"): 1500.0,
                },
                import_rates={datetime.fromisoformat(f"{fall_back}T02:00:00+02:00"): 3.0},
            )

        self.assertEqual(_money(payload), {"02:00": (6.0, None)})

    async def test_net_is_what_the_grid_came_to_on_balance(self):
        payload = await self._priced(
            imported={"10:00": 2000.0},
            exported={"11:00": 5000.0},
            import_rates={"10:00": 6.0},
            export_rates={"11:00": 1.0},
        )

        totals = payload["totals"]["moneyActual"]
        self.assertAlmostEqual(totals["cost"], 12.0, places=6)
        self.assertAlmostEqual(totals["gain"], 5.0, places=6)
        # Positive means the grid took money off you over the span.
        self.assertAlmostEqual(totals["net"], 7.0, places=6)


class TestRunningSlotSplit(unittest.IsolatedAsyncioTestCase):
    """The disagreement this file exists to prevent, at the payload level."""

    async def test_the_totals_count_the_running_slot_the_series_stops_before(self):
        # 09:45 has finished; 10:00 is the slot in progress at the stubbed now.
        # This is the shape of the live observation that opened the issue: all
        # of the day's export sat in the running slot, so the grid tile read
        # 340 Wh while the gain tile read 0.00.
        rates = {_at(TODAY, "09:45"): 5.0, _at(TODAY, "10:00"): 5.0}
        payload = await _payload(
            _make_service(),
            TODAY,
            imported={_at(TODAY, "09:45"): 400.0, _at(TODAY, "10:00"): 200.0},
            exported={_at(TODAY, "10:00"): 340.0},
            import_rates=rates,
            export_rates={slot: 2.0 for slot in rates},
        )

        # Drawn: the running slot is gone, from money and both grid directions.
        for key in ("moneyActual", "gridImportActual", "gridExportActual"):
            self.assertEqual(
                [p["slot"] for p in payload["series"][key]], ["09:45"], key
            )
        # Summed: the running slot counts, exactly as it does for the energy.
        totals = payload["totals"]["moneyActual"]
        self.assertAlmostEqual(totals["cost"], 0.4 * 5.0 + 0.2 * 5.0, places=6)
        self.assertAlmostEqual(totals["gain"], 0.34 * 2.0, places=6)
        self.assertAlmostEqual(totals["net"], 3.0 - 0.68, places=6)
        # The claim that failed live: the money totals and the energy totals now
        # describe the same slots.
        self.assertAlmostEqual(payload["totals"]["gridImportActualWh"], 600.0, places=6)
        self.assertAlmostEqual(payload["totals"]["gridExportActualWh"], 340.0, places=6)

    async def test_the_schedule_prices_the_running_slot_and_not_an_elapsed_gap(self):
        # The elapsed 09:45 has export energy but no recorded rate at any tier;
        # the day-ahead schedule covers it, and must not be allowed to price it,
        # or today's gain would shrink at midnight. The running slot 10:00 is
        # the schedule's to price.
        schedule = {
            "export": {
                "status": "available",
                "unit": "CZK/kWh",
                "points": [
                    {"timestamp": f"{TODAY}T09:45:00+02:00", "value": 2.0},
                    {"timestamp": f"{TODAY}T10:00:00+02:00", "value": 2.0},
                ],
            }
        }

        payload = await _payload(
            _make_service(price_snapshot=schedule),
            TODAY,
            exported={_at(TODAY, "09:45"): 400.0, _at(TODAY, "10:00"): 200.0},
        )

        export_rail = {
            point["slot"]: point["value"] for point in payload["series"]["exportPrice"]
        }
        self.assertNotIn("09:45", export_rail)
        self.assertEqual(export_rail["10:00"], 2.0)
        self.assertAlmostEqual(payload["totals"]["moneyActual"]["gain"], 0.2 * 2.0, places=6)

    async def test_a_day_with_no_rail_prices_nothing(self):
        payload = await _payload(
            _make_service(), TODAY, imported={_at(TODAY, "09:45"): 400.0}
        )

        self.assertEqual(payload["series"]["moneyActual"], [])
        self.assertIsNone(payload["totals"]["moneyActual"])


if __name__ == "__main__":
    unittest.main()
