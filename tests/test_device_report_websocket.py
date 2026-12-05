"""``helman/device_report``: validation, the coordinator entry point and the read.

Runs the real websocket handler, the real coordinator method, the real span
read and the real dataset. The recorder is faked at ``statistics_during_period``
-- the one call the span read makes -- so the windows it is asked for are what
these tests assert on, and the price reader is answered empty: rates are the
dataset tests' business.
"""

from __future__ import annotations

import asyncio
import unittest
from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from zoneinfo import ZoneInfo

import voluptuous as vol
from _fakes import (
    FakeConnection,
    FakeHass,
    FakeRecorder,
    FakeStorage,
    FakeTreeBuilder,
    _bias_service_config,
    loaded_config_entries,
    running_coordinator,
)
from homeassistant.core import CoreState

from custom_components.helman import const
from custom_components.helman import coordinator as coordinator_module
from custom_components.helman import recorder_statistics_span as span_module
from custom_components.helman import span_history as span_history_module
from custom_components.helman import span_history_model as model
from custom_components.helman import websockets as websockets_module

PRAGUE = ZoneInfo("Europe/Prague")
HOUSE_METER = "sensor.house_energy"
WASHER = "sensor.washer_energy"
METERS = model.SpanMeters(
    solar="sensor.solar_total",
    grid_import="sensor.grid_import",
    grid_export="sensor.grid_export",
    house=HOUSE_METER,
    battery_charge="sensor.batt_charge",
    battery_discharge="sensor.batt_discharge",
)
TREE = {
    "consumers": [
        {
            "id": "house",
            "displayName": "",
            "icon": "mdi:home",
            "children": [
                {
                    "id": WASHER,
                    "displayName": "Washer",
                    "icon": None,
                    "energyEntityId": WASHER,
                    "isEstimated": False,
                    "isUnmeasured": False,
                    "children": [],
                }
            ],
        }
    ]
}


class FakeService:
    def __init__(self, meters: model.SpanMeters = METERS) -> None:
        self.meters = meters

    def energy_meter_entity_ids(self) -> model.SpanMeters:
        return self.meters

    def grid_import_price_config(self):
        return None

    async def async_resolve_span_currency(self, import_price_config):
        return "CZK"

    async def async_history_floor(self, local_now):
        return date(2026, 1, 1)


class _Recorder(FakeRecorder):
    """Cumulative ``state`` statistics rows per period, and their newest row."""

    def __init__(self) -> None:
        super().__init__(statistics={"hour": {}, "5minute": {}})

    async def async_add_executor_job(self, func, *args):
        await asyncio.sleep(0)
        return func(*args)

    def hourly(self, statistic_id: str, first: datetime, last: datetime) -> None:
        """One kWh per hour from ``first`` to ``last`` (hour starts, inclusive)."""
        rows = []
        cursor, total = first, 100.0
        while cursor <= last:
            start = cursor.timestamp()
            rows.append({"start": start, "end": start + 3600.0, "state": total})
            cursor += timedelta(hours=1)
            total += 1.0
        self.statistics["hour"][statistic_id] = rows

    def last(self, hass, number_of_stats, statistic_id, convert_units, types_):
        """``get_last_statistics``: the newest hourly row, whatever its window."""
        rows = self.statistics["hour"].get(statistic_id) or []
        return {statistic_id: rows[-number_of_stats:]} if rows else {}

    def tail_calls(self) -> list[dict]:
        return [call for call in self.statistics_calls if call["period"] == "5minute"]


async def _executor(func, *args):
    await asyncio.sleep(0)
    return func(*args)


class DeviceReportTestCase(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.recorder = _Recorder()
        self.hass = FakeHass()
        self.hass.async_add_executor_job = _executor
        # Home Assistant still starting: setup runs no startup refresh or training.
        self.hass.state = CoreState.starting
        self.enterContext(patch.object(coordinator_module, "SolarInspector", lambda *a, **kw: FakeService()))
        self.coordinator = await self.running()
        empty_prices = {
            const.GRID_IMPORT_PRICE_ENTITY_ID: span_module.PriceHistory(by_slot={}),
            const.GRID_EXPORT_PRICE_ENTITY_ID: span_module.PriceHistory(by_slot={}),
        }
        for patcher in (
            patch.object(
                span_module, "statistics_during_period", self.recorder.statistics_during_period
            ),
            patch(
                "homeassistant.components.recorder.statistics.get_last_statistics",
                self.recorder.last,
            ),
            patch.object(
                span_module,
                "get_instance",
                lambda hass: self.recorder,
            ),
            patch.object(
                span_history_module,
                "query_price_history",
                AsyncMock(return_value=empty_prices),
            ),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    async def running(self, *, tree: dict = TREE, house: str | None = METERS.house):
        """A coordinator set up over ``tree`` and the meters, the one the websocket finds."""
        self.trees = FakeTreeBuilder(tree)
        self.enterContext(patch.object(coordinator_module, "HelmanTreeBuilder", self.trees))
        config = _bias_service_config(
            SimpleNamespace(total_energy_entity_id=METERS.solar, daily_energy_entity_ids=[]),
            house=house,
            grid_import=METERS.grid_import,
            grid_export=METERS.grid_export,
            battery_charge=METERS.battery_charge,
            battery_discharge=METERS.battery_discharge,
        )
        coordinator = await self.enterAsyncContext(
            running_coordinator(_hass=self.hass, _storage=FakeStorage(config=config))
        )
        self.hass.config_entries = loaded_config_entries(coordinator)
        return coordinator

    async def request(
        self,
        now: datetime,
        start: str,
        end: str,
        report: str = "ranking",
        granularity: str = "day",
    ):
        connection = FakeConnection()
        # Called past the schema, so its default is filled in here.
        msg = {
            "id": 7,
            "type": "helman/device_report",
            "report": report,
            "start_date": start,
            "end_date": end,
            "granularity": granularity,
        }
        with patch("homeassistant.util.dt.now", return_value=now):
            await websockets_module.ws_get_device_report.__wrapped__(
                self.hass, connection, msg
            )
        return connection

    async def report(self, now: datetime, start: str, end: str) -> dict:
        connection = await self.request(now, start, end)
        self.assertEqual(connection.errors, [])
        return connection.results[0][1]


def _local(*args) -> datetime:
    return datetime(*args, tzinfo=PRAGUE)


class TestValidation(DeviceReportTestCase):
    NOW = _local(2026, 9, 15, 14, 0)

    async def test_bad_dates_are_rejected(self):
        for start, end in (("2026-13-01", "2026-09-01"), ("20260901", "2026-09-02")):
            with self.subTest(start=start):
                connection = await self.request(self.NOW, start, end)
                self.assertEqual(connection.errors[0][1], "invalid_date")

    async def test_more_than_366_days_is_rejected(self):
        connection = await self.request(self.NOW, "2025-01-01", "2026-01-02")
        self.assertEqual(connection.errors[0][1], "invalid_date")
        payload = await self.report(self.NOW, "2025-01-01", "2026-01-01")
        self.assertEqual(payload["startDate"], "2025-01-01")

    async def test_start_after_end_is_rejected(self):
        connection = await self.request(self.NOW, "2026-09-10", "2026-09-01")
        self.assertEqual(connection.errors[0][1], "invalid_date")

    def test_an_unknown_report_is_rejected_by_the_schema(self):
        schema = websockets_module.ws_get_device_report._ws_schema
        message = {
            "id": 1,
            "type": "helman/device_report",
            "report": "ranking",
            "start_date": "2026-09-01",
            "end_date": "2026-09-30",
        }
        self.assertEqual(schema(dict(message))["report"], "ranking")
        with self.assertRaises(vol.Invalid):
            schema({**message, "report": "nope"})

    def test_granularity_defaults_to_day_and_an_invalid_one_is_rejected(self):
        schema = websockets_module.ws_get_device_report._ws_schema
        message = {
            "id": 1,
            "type": "helman/device_report",
            "report": "over_time",
            "start_date": "2026-09-01",
            "end_date": "2026-09-30",
        }
        self.assertEqual(schema(dict(message))["granularity"], "day")
        for granularity in ("day", "week", "month"):
            self.assertEqual(
                schema({**message, "granularity": granularity})["granularity"], granularity
            )
        for granularity in ("year", "hour", "", 7):
            with self.subTest(granularity=granularity), self.assertRaises(vol.Invalid):
                schema({**message, "granularity": granularity})

    async def test_a_future_end_date_is_clamped_to_today(self):
        payload = await self.report(self.NOW, "2026-09-10", "2026-12-31")
        self.assertEqual(payload["endDate"], "2026-09-15")


class TestPayload(DeviceReportTestCase):
    async def test_the_ranking_shape(self):
        now = _local(2026, 9, 15, 14, 0)
        self.recorder.hourly(HOUSE_METER, _local(2026, 9, 9, 23), _local(2026, 9, 10, 23))
        self.recorder.hourly(WASHER, _local(2026, 9, 9, 23), _local(2026, 9, 10, 23))
        payload = await self.report(now, "2026-09-10", "2026-09-10")

        self.assertEqual(payload["report"], "ranking")
        self.assertEqual(
            payload["meters"], {"grid": True, "solar": True, "battery": True, "house": True}
        )
        self.assertEqual(payload["asOf"], now.isoformat())
        self.assertEqual(payload["range"], {"minDate": "2026-01-01", "maxDate": "2026-09-15"})
        self.assertEqual(payload["priceUnit"], "CZK")
        self.assertTrue(payload["complete"])
        rows = {row["id"]: row for row in payload["nodes"]}
        self.assertEqual(payload["nodes"][0]["id"], "house")
        self.assertEqual(rows["house"]["kwh"], 24.0)
        self.assertEqual(rows[WASHER]["kwh"], 24.0)
        self.assertEqual(rows["house"]["children"], [WASHER, "house_unmeasured"])
        # No grid meter read anything, so nothing is attributed.
        self.assertEqual(rows[WASHER]["sources"]["unattributed"], 24.0)
        self.assertEqual(rows[WASHER]["coverage"], 1.0)

    async def test_the_over_time_shape(self):
        now = _local(2026, 9, 15, 14, 0)
        self.recorder.hourly(HOUSE_METER, _local(2026, 9, 6, 23), _local(2026, 9, 15, 13))
        self.recorder.hourly(WASHER, _local(2026, 9, 6, 23), _local(2026, 9, 15, 13))
        connection = await self.request(
            now, "2026-09-07", "2026-09-15", report="over_time", granularity="week"
        )
        self.assertEqual(connection.errors, [])
        payload = connection.results[0][1]

        self.assertEqual(payload["report"], "over_time")
        self.assertEqual(payload["granularity"], "week")
        self.assertEqual(
            payload["series"],
            [
                {
                    "id": WASHER,
                    "label": "Washer",
                    "icon": None,
                    "estimated": False,
                    "firstHour": _local(2026, 9, 7).isoformat(),
                }
            ],
        )
        first, second = payload["buckets"]
        self.assertEqual(
            first,
            {
                "start": "2026-09-07",
                "end": "2026-09-13",
                "partial": False,
                "house": 168.0,
                "values": {WASHER: 168.0},
                "unmeasured": 0.0,
                "overallocated": 0.0,
            },
        )
        self.assertEqual((second["start"], second["end"]), ("2026-09-14", "2026-09-15"))
        # Today's week, and cut by the period's end.
        self.assertTrue(second["partial"])

    async def test_the_daily_profile_shape(self):
        now = _local(2026, 9, 15, 14, 0)
        self.recorder.hourly(HOUSE_METER, _local(2026, 9, 6, 23), _local(2026, 9, 8, 23))
        self.recorder.hourly(WASHER, _local(2026, 9, 6, 23), _local(2026, 9, 8, 23))
        connection = await self.request(
            now, "2026-09-07", "2026-09-08", report="daily_profile", granularity="week"
        )
        self.assertEqual(connection.errors, [])
        payload = connection.results[0][1]

        self.assertEqual(payload["report"], "daily_profile")
        self.assertNotIn("granularity", payload)
        self.assertEqual(
            payload["rows"][0],
            {
                "id": WASHER,
                "label": "Washer",
                "icon": None,
                "estimated": False,
                "unmeasured": False,
                "kwh": 48.0,
                "coverage": 1.0,
                "firstHour": _local(2026, 9, 7).isoformat(),
                "watts": [1000.0] * 24,
            },
        )
        self.assertEqual(payload["rows"][1]["id"], "house_unmeasured")
        self.assertEqual(payload["rows"][1]["watts"], [0.0] * 24)
        self.assertEqual(payload["importRate"], [None] * 24)
        self.assertEqual(payload["exportRate"], [None] * 24)

    async def test_complete_follows_the_recorder_not_the_clock(self):
        now = _local(2026, 9, 16, 0, 20)
        # The 23:00 hour is not compiled yet at 00:20.
        self.recorder.hourly(HOUSE_METER, _local(2026, 9, 14, 23), _local(2026, 9, 15, 22))
        payload = await self.report(now, "2026-09-15", "2026-09-15")
        self.assertFalse(payload["complete"])

        # An open period's dataset is reused for five minutes, as the card's
        # memo is, so the recorder is asked again once those have passed.
        self.recorder.hourly(HOUSE_METER, _local(2026, 9, 14, 23), _local(2026, 9, 15, 23))
        payload = await self.report(now + timedelta(minutes=5), "2026-09-15", "2026-09-15")
        self.assertTrue(payload["complete"])

    async def test_an_hour_skipped_by_an_outage_does_not_keep_it_incomplete(self):
        now = _local(2026, 9, 16, 9, 0)
        # Home Assistant was down from 22:00 to 01:00: the period's last hour
        # never gets a row, but the recorder has moved past it.
        rows = self.recorder.statistics["hour"]
        self.recorder.hourly(HOUSE_METER, _local(2026, 9, 16, 1), _local(2026, 9, 16, 7))
        after = rows[HOUSE_METER]
        self.recorder.hourly(HOUSE_METER, _local(2026, 9, 14, 23), _local(2026, 9, 15, 21))
        rows[HOUSE_METER] = rows[HOUSE_METER] + after
        payload = await self.report(now, "2026-09-15", "2026-09-15")
        self.assertTrue(payload["complete"])

    async def test_a_failed_statistics_read_is_an_error_not_an_empty_report(self):
        now = _local(2026, 9, 16, 9, 0)
        self.recorder.hourly(HOUSE_METER, _local(2026, 9, 14, 23), _local(2026, 9, 16, 7))

        def _explode(*args):
            raise RuntimeError("statistics read failed")

        with patch.object(span_module, "statistics_during_period", _explode):
            connection = await self.request(now, "2026-09-15", "2026-09-15")
        self.assertEqual(connection.results, [])
        self.assertEqual(connection.errors[0][1], "internal_error")

    async def test_an_open_period_is_incomplete(self):
        now = _local(2026, 9, 15, 14, 0)
        self.recorder.hourly(HOUSE_METER, _local(2026, 9, 14, 23), _local(2026, 9, 15, 12))
        payload = await self.report(now, "2026-09-15", "2026-09-15")
        self.assertFalse(payload["complete"])


class TestDatasetCache(DeviceReportTestCase):
    """The reports on one period are views of one dataset, built once."""

    def hourly_calls(self) -> list[dict]:
        return [call for call in self.recorder.statistics_calls if call["period"] == "hour"]

    async def test_a_second_report_on_the_same_period_reuses_the_dataset(self):
        now = _local(2026, 9, 15, 14, 0)
        self.recorder.hourly(HOUSE_METER, _local(2026, 9, 6, 23), _local(2026, 9, 8, 23))
        self.recorder.hourly(WASHER, _local(2026, 9, 6, 23), _local(2026, 9, 8, 23))
        await self.report(now, "2026-09-07", "2026-09-08")
        reads = len(self.hourly_calls())

        cached = await self.request(now, "2026-09-07", "2026-09-08", report="daily_profile")
        self.assertEqual(len(self.hourly_calls()), reads)

        # And it is exactly what a cold build returns.
        self.coordinator = await self.running()
        cold = await self.request(now, "2026-09-07", "2026-09-08", report="daily_profile")
        self.assertEqual(cached.results, cold.results)
        self.assertGreater(len(self.hourly_calls()), reads)

    async def test_a_new_tree_object_rebuilds_the_dataset(self):
        now = _local(2026, 9, 15, 14, 0)
        self.recorder.hourly(HOUSE_METER, _local(2026, 9, 6, 23), _local(2026, 9, 8, 23))
        await self.report(now, "2026-09-07", "2026-09-08")
        reads = len(self.hourly_calls())

        # Equal content, but a registry update replaces the tree object.
        self.trees.tree = dict(TREE)
        self.hass.bus.async_fire("entity_registry_updated", {"entity_id": "sensor.unrelated"})
        await asyncio.sleep(0)
        await self.report(now, "2026-09-07", "2026-09-08")
        self.assertGreater(len(self.hourly_calls()), reads)

    async def test_a_backfill_into_past_statistics_rebuilds_the_dataset(self):
        now = _local(2026, 9, 15, 14, 0)
        self.recorder.hourly(HOUSE_METER, _local(2026, 9, 6, 23), _local(2026, 9, 8, 23))
        await self.report(now, "2026-09-07", "2026-09-08")
        reads = len(self.hourly_calls())

        # A complete period is otherwise kept for good, so the backfill's
        # forget is what lets its new rows through.
        span_module.forget_cached_month_rows(
            self.hass, const.GRID_EXPORT_PRICE_ENTITY_ID
        )
        await self.report(now, "2026-09-07", "2026-09-08")
        self.assertGreater(len(self.hourly_calls()), reads)

    async def test_a_time_zone_change_rebuilds_the_dataset(self):
        now = _local(2026, 9, 15, 14, 0)
        self.recorder.hourly(HOUSE_METER, _local(2026, 9, 6, 23), _local(2026, 9, 8, 23))
        await self.report(now, "2026-09-07", "2026-09-08")
        reads = len(self.hourly_calls())

        # A core setting: it moves the dates' UTC bounds without a reload.
        self.hass.config.time_zone = "Europe/London"
        await self.report(now, "2026-09-07", "2026-09-08")
        self.assertGreater(len(self.hourly_calls()), reads)

    async def test_an_open_periods_dataset_expires_after_five_minutes(self):
        now = _local(2026, 9, 15, 14, 0)
        self.recorder.hourly(HOUSE_METER, _local(2026, 9, 14, 23), _local(2026, 9, 15, 12))
        payload = await self.report(now, "2026-09-15", "2026-09-15")
        self.assertFalse(payload["complete"])
        reads = len(self.hourly_calls())

        await self.report(now + timedelta(minutes=4, seconds=59), "2026-09-15", "2026-09-15")
        self.assertEqual(len(self.hourly_calls()), reads)

        await self.report(now + timedelta(minutes=5), "2026-09-15", "2026-09-15")
        self.assertGreater(len(self.hourly_calls()), reads)

    async def test_a_complete_periods_dataset_outlives_five_minutes(self):
        now = _local(2026, 9, 15, 14, 0)
        self.recorder.hourly(HOUSE_METER, _local(2026, 9, 6, 23), _local(2026, 9, 8, 23))
        payload = await self.report(now, "2026-09-07", "2026-09-08")
        self.assertTrue(payload["complete"])
        reads = len(self.hourly_calls())

        await self.report(now + timedelta(hours=6), "2026-09-07", "2026-09-08")
        self.assertEqual(len(self.hourly_calls()), reads)


class TestTailWindow(DeviceReportTestCase):
    async def test_a_period_ending_today_reads_the_last_three_hours(self):
        await self.report(_local(2026, 9, 15, 14, 0), "2026-09-01", "2026-09-15")
        (tail,) = self.recorder.tail_calls()
        self.assertEqual(tail["start"], _local(2026, 9, 15, 11, 0).astimezone(timezone.utc))

    async def test_yesterdays_period_just_after_midnight_reads_its_last_three_hours(self):
        await self.report(_local(2026, 9, 16, 0, 20), "2026-09-15", "2026-09-15")
        (tail,) = self.recorder.tail_calls()
        self.assertEqual(tail["start"], _local(2026, 9, 15, 21, 0).astimezone(timezone.utc))
        self.assertEqual(tail["end"], _local(2026, 9, 16, 0, 0).astimezone(timezone.utc))

    async def test_a_period_that_ended_over_three_hours_ago_reads_no_tail(self):
        await self.report(_local(2026, 9, 16, 4, 0), "2026-09-15", "2026-09-15")
        self.assertEqual(self.recorder.tail_calls(), [])

    async def test_a_dst_change_day_reads_three_elapsed_hours(self):
        # 03:00 CET on the fall-back day: three elapsed hours back is 01:00 CEST,
        # not the wall clock's 00:00.
        now = datetime(2026, 10, 25, 3, 0, tzinfo=PRAGUE, fold=1)
        self.assertEqual(now.utcoffset(), timedelta(hours=1))
        await self.report(now, "2026-10-25", "2026-10-25")
        (tail,) = self.recorder.tail_calls()
        self.assertEqual(tail["start"], now.astimezone(timezone.utc) - timedelta(hours=3))
        self.assertEqual(tail["start"], datetime(2026, 10, 24, 23, 0, tzinfo=timezone.utc))


class TestUnavailable(DeviceReportTestCase):
    NOW = _local(2026, 9, 15, 14, 0)

    async def test_without_a_house_node(self):
        self.coordinator = await self.running(tree={"consumers": []})
        payload = await self.report(self.NOW, "2026-09-01", "2026-09-10")
        self.assertEqual(payload, {"unavailable": "no_house_node"})
        self.assertEqual(self.recorder.statistics_calls, [])

    async def test_without_a_house_meter(self):
        self.coordinator = await self.running(house=None)
        payload = await self.report(self.NOW, "2026-09-01", "2026-09-10")
        self.assertEqual(payload, {"unavailable": "no_house_meter"})
        self.assertEqual(self.recorder.statistics_calls, [])



class TestNodeHistory(DeviceReportTestCase):
    """``helman/get_node_history``: one node's history over a period, from the reports' dataset."""

    NOW = _local(2026, 9, 15, 14, 0)

    async def request_node_history(
        self, node_id: str, start_date: str | None = None, end_date: str | None = None
    ) -> FakeConnection:
        connection = FakeConnection()
        msg: dict = {"id": 9, "type": "helman/get_node_history", "node_id": node_id}
        if start_date is not None:
            msg["start_date"] = start_date
        if end_date is not None:
            msg["end_date"] = end_date
        with patch("homeassistant.util.dt.now", return_value=self.NOW):
            await websockets_module.ws_get_node_history.__wrapped__(self.hass, connection, msg)
        return connection

    async def node_history(
        self, node_id: str, start_date: str | None = None, end_date: str | None = None
    ) -> dict:
        connection = await self.request_node_history(node_id, start_date, end_date)
        self.assertEqual(connection.errors, [])
        return connection.results[0][1]

    async def test_the_payload_covers_the_last_30_days_from_the_reports_cache(self):
        self.recorder.hourly(HOUSE_METER, _local(2026, 9, 9, 23), _local(2026, 9, 10, 23))
        self.recorder.hourly(WASHER, _local(2026, 9, 9, 23), _local(2026, 9, 10, 23))
        payload = await self.node_history(WASHER)

        self.assertEqual((payload["startDate"], payload["endDate"]), ("2026-08-17", "2026-09-15"))
        self.assertEqual(payload["id"], WASHER)
        self.assertEqual(payload["label"], "Washer")
        self.assertEqual(payload["priceUnit"], "CZK")
        self.assertEqual(payload["totals"]["kwh"], 24.0)
        self.assertEqual(payload["activeDays"], 1)
        self.assertEqual(payload["coveredDays"], 1)
        self.assertEqual(payload["navigationRange"], {"minDate": "2026-01-01", "maxDate": "2026-09-15"})
        # The same period as the card's last_30 preset: one dataset for both.
        reads = len(self.recorder.statistics_calls)
        await self.report(self.NOW, "2026-08-17", "2026-09-15")
        self.assertEqual(len(self.recorder.statistics_calls), reads)

    async def test_with_dates(self):
        self.recorder.hourly(HOUSE_METER, _local(2026, 9, 9, 23), _local(2026, 9, 10, 23))
        self.recorder.hourly(WASHER, _local(2026, 9, 9, 23), _local(2026, 9, 10, 23))
        payload = await self.node_history(WASHER, "2026-09-01", "2026-09-10")
        self.assertEqual((payload["startDate"], payload["endDate"]), ("2026-09-01", "2026-09-10"))
        self.assertEqual(payload["navigationRange"], {"minDate": "2026-01-01", "maxDate": "2026-09-15"})

    async def test_a_future_end_date_is_clamped_to_today(self):
        payload = await self.node_history(WASHER, "2026-09-10", "2026-12-31")
        self.assertEqual(payload["endDate"], "2026-09-15")

    async def test_start_after_end_is_rejected(self):
        connection = await self.request_node_history(WASHER, "2026-09-10", "2026-09-01")
        self.assertEqual(connection.errors[0][1], "invalid_date")

    async def test_more_than_366_days_is_rejected(self):
        connection = await self.request_node_history(WASHER, "2025-01-01", "2026-01-02")
        self.assertEqual(connection.errors[0][1], "invalid_date")

    async def test_start_without_end_is_rejected(self):
        connection = await self.request_node_history(WASHER, start_date="2026-09-01")
        self.assertEqual(connection.errors[0][1], "invalid_date")

    async def test_bad_dates_are_rejected(self):
        for start, end in (("2026-13-01", "2026-09-01"), ("20260901", "2026-09-02")):
            with self.subTest(start=start):
                connection = await self.request_node_history(WASHER, start, end)
                self.assertEqual(connection.errors[0][1], "invalid_date")

    async def test_an_unknown_node(self):
        payload = await self.node_history("sensor.nope")
        self.assertEqual(payload, {"unavailable": "unknown_node"})

    async def test_without_a_house_node(self):
        self.coordinator = await self.running(tree={"consumers": []})
        payload = await self.node_history(WASHER)
        self.assertEqual(payload, {"unavailable": "no_house_node"})
        self.assertEqual(self.recorder.statistics_calls, [])

    async def test_without_a_house_meter(self):
        self.coordinator = await self.running(house=None)
        payload = await self.node_history(WASHER)
        self.assertEqual(payload, {"unavailable": "no_house_meter"})
        self.assertEqual(self.recorder.statistics_calls, [])

    def test_the_node_id_is_required(self):
        schema = websockets_module.ws_get_node_history._ws_schema
        message = {"id": 1, "type": "helman/get_node_history"}
        self.assertEqual(schema({**message, "node_id": WASHER})["node_id"], WASHER)
        with self.assertRaises(vol.Invalid):
            schema(dict(message))


class TestTariffSampling(unittest.IsolatedAsyncioTestCase):
    async def test_a_fractional_offset_hour_is_sampled_from_its_own_minute(self):
        from custom_components.helman.grid_price_forecast_builder import (
            FixedGridImportPriceWindow,
        )

        windows = (
            FixedGridImportPriceWindow(start_minutes=0, end_minutes=8 * 60, price=1.0),
            FixedGridImportPriceWindow(start_minutes=8 * 60, end_minutes=24 * 60, price=3.0),
        )
        kolkata = ZoneInfo("Asia/Kolkata")
        empty_prices = {
            const.GRID_IMPORT_PRICE_ENTITY_ID: span_module.PriceHistory(by_slot={}),
            const.GRID_EXPORT_PRICE_ENTITY_ID: span_module.PriceHistory(by_slot={}),
        }
        # A statistics hour starting 07:30 local: half at the night rate, half at the day rate.
        start = datetime(2026, 9, 15, 7, 30, tzinfo=kolkata)
        with patch.object(
            span_history_module,
            "query_hourly_statistics",
            AsyncMock(return_value=span_module.SpanStatistics(rows={}, energy_kwh={})),
        ), patch.object(
            span_history_module, "query_price_history", AsyncMock(return_value=empty_prices)
        ):
            history = await span_history_module.read_span_history(
                SimpleNamespace(),
                meter_ids=METERS,
                extra_ids=[],
                local_start=start,
                local_end=start + timedelta(hours=1),
                tail_start=None,
                import_price_windows=windows,
            )
        self.assertEqual(list(history.import_rate), [start.astimezone(timezone.utc)])
        self.assertAlmostEqual(history.import_rate[start.astimezone(timezone.utc)], 2.0)


if __name__ == "__main__":
    unittest.main()
