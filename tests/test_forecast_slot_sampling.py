"""The slot-resolution rule shared by the house and battery forecast readers.

Extracted from ``forecast_slot_history`` (whose module docstring is the full
account of why): a current-slot forecast sensor is written at the *end* of a
rebuild that fires on the slot beat, so a slot's forecast lands a fraction of a
second after the slot start. Taking "the last row at or before ``slot_start``"
drew the whole curve one slot late; the rule here is "the first row *inside* the
slot, else whatever was standing".
"""

from __future__ import annotations

import unittest
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from custom_components.helman.solar_bias_correction.forecast_slot_sampling import (  # noqa: E402
    resolve_forecast_slot_values,
)
from custom_components.helman.slot_grid import day_slots  # noqa: E402

TZ = timezone(timedelta(hours=2))
DAY = datetime(2026, 5, 10, tzinfo=TZ)
SLOT_STARTS = [DAY + timedelta(minutes=15 * i) for i in range(96)]


def _at(hhmm: str, *, after_seconds: float = 0.0) -> datetime:
    hour, minute = (int(part) for part in hhmm.split(":"))
    return DAY.replace(hour=hour, minute=minute) + timedelta(seconds=after_seconds)


class ResolveForecastSlotValuesTests(unittest.TestCase):
    def _by_label(self, result):
        return {start.strftime("%H:%M"): value for start, value in result.items()}

    def test_a_write_just_after_the_beat_is_its_own_slots_value(self):
        timeline = [
            (_at("10:00", after_seconds=0.3), 40.0),
            (_at("10:15", after_seconds=0.4), 55.0),
        ]
        by_label = self._by_label(
            resolve_forecast_slot_values(timeline, SLOT_STARTS, slot_minutes=15)
        )
        self.assertEqual(by_label["10:00"], 40.0)
        self.assertEqual(by_label["10:15"], 55.0)
        # Held forward past the last write.
        self.assertEqual(by_label["23:45"], 55.0)
        # Nothing before the first write.
        self.assertNotIn("09:45", by_label)

    def test_a_write_exactly_on_the_boundary_still_belongs_to_the_slot(self):
        timeline = [(_at("10:00"), 40.0), (_at("10:15"), 55.0)]
        by_label = self._by_label(
            resolve_forecast_slot_values(timeline, SLOT_STARTS, slot_minutes=15)
        )
        self.assertEqual(by_label["10:00"], 40.0)
        self.assertEqual(by_label["10:15"], 55.0)

    def test_a_later_write_in_the_same_slot_is_a_revision_and_passed_over(self):
        timeline = [
            (_at("10:15", after_seconds=0.4), 40.0),
            (_at("10:15", after_seconds=300), 99.0),
        ]
        by_label = self._by_label(
            resolve_forecast_slot_values(timeline, SLOT_STARTS, slot_minutes=15)
        )
        self.assertEqual(by_label["10:15"], 40.0)
        # The revision still updates what stands for the next empty slot.
        self.assertEqual(by_label["10:30"], 99.0)

    def test_a_none_row_clears_the_standing_value_rather_than_being_skipped(self):
        # forecast_slot_history's contract: a gap must not mint forecast data.
        timeline = [
            (_at("10:00", after_seconds=0.3), 40.0),
            (_at("10:40"), None),
        ]
        by_label = self._by_label(
            resolve_forecast_slot_values(timeline, SLOT_STARTS, slot_minutes=15)
        )
        self.assertEqual(by_label["10:00"], 40.0)
        # 40.0 still stands across the empty slot before the None.
        self.assertEqual(by_label["10:15"], 40.0)
        # The None falls in 10:30's window and clears the hold; from there on
        # nothing is emitted -- a skip would have held 40.0 to midnight.
        self.assertNotIn("10:30", by_label)
        self.assertNotIn("23:45", by_label)

    def test_first_numeric_row_inside_the_slot_wins_even_after_a_none(self):
        timeline = [
            (_at("10:00", after_seconds=0.3), 40.0),
            (_at("10:15", after_seconds=0.1), None),
            (_at("10:15", after_seconds=5), 60.0),
        ]
        by_label = self._by_label(
            resolve_forecast_slot_values(timeline, SLOT_STARTS, slot_minutes=15)
        )
        self.assertEqual(by_label["10:15"], 60.0)

    def test_a_dropout_straddling_a_boundary_blanks_the_slot_it_straddles(self):
        # The cost the sampler's docstring owns up to: a sub-second dropout
        # whose restoring row lands in the next slot leaves the straddled slot
        # with nothing standing and no numeric row of its own, so it is blanked
        # even though the forecast held for all but a fraction of it.
        timeline = [
            (_at("10:00", after_seconds=0.3), 40.0),
            (_at("10:29", after_seconds=59.9), None),
            (_at("10:30", after_seconds=0.2), 40.0),
        ]
        by_label = self._by_label(
            resolve_forecast_slot_values(timeline, SLOT_STARTS, slot_minutes=15)
        )
        self.assertEqual(by_label["10:00"], 40.0)
        self.assertNotIn("10:15", by_label)
        # The restore starts a fresh hold in its own slot.
        self.assertEqual(by_label["10:30"], 40.0)

    def test_from_hold_until_a_slot_needs_a_row_of_its_own(self):
        timeline = [
            (_at("10:00", after_seconds=0.3), 40.0),
            (_at("10:30", after_seconds=0.2), 60.0),
        ]
        by_label = self._by_label(
            resolve_forecast_slot_values(
                timeline, SLOT_STARTS, slot_minutes=15, hold_until=_at("10:15")
            )
        )
        # Before it the hold applies as ever.
        self.assertEqual(by_label["10:00"], 40.0)
        # From it on a slot without its own row is absent, not the slot before.
        self.assertNotIn("10:15", by_label)
        self.assertEqual(by_label["10:30"], 60.0)
        self.assertNotIn("10:45", by_label)

    def test_empty_timeline_yields_nothing(self):
        self.assertEqual(
            resolve_forecast_slot_values([], SLOT_STARTS, slot_minutes=15), {}
        )


PRAGUE = ZoneInfo("Europe/Prague")


def _prague(day: date, hhmm: str, *, fold: int = 0) -> datetime:
    hour, minute = (int(part) for part in hhmm.split(":"))
    return datetime(day.year, day.month, day.day, hour, minute, tzinfo=PRAGUE, fold=fold)


class DstWallClockSlotTests(unittest.TestCase):
    """Wall-clock slots read a timeline sorted by instant, as numeric_timeline sorts it.

    A wall-clock slot in the repeated fall-back hour is its first pass, like the
    inspector's SoC history; the second pass only updates what stands for the
    slot after the hour. A spring-forward slot the clock skips holds what stood
    before it rather than taking the next real hour's rows.
    """

    def test_dst_days_keep_each_reading_in_its_own_wall_clock_slot(self):
        fall_back, spring_forward = date(2026, 10, 25), date(2026, 3, 29)
        cases = [
            (
                "fall-back",
                fall_back,
                # First-pass 02:15 = 51, second-pass 02:00 = 60.
                [(_prague(fall_back, "02:15"), 51.0), (_prague(fall_back, "02:00", fold=1), 60.0)],
                {"01:45": None, "02:00": None, "02:15": 51.0, "02:30": 51.0, "02:45": 51.0, "03:00": 60.0},
            ),
            (
                "spring-forward",
                spring_forward,
                [
                    (_prague(spring_forward, "01:45"), 40.0),
                    (_prague(spring_forward, "03:00"), 70.0),
                    (_prague(spring_forward, "03:15"), 75.0),
                ],
                {"02:00": 40.0, "02:15": 40.0, "02:45": 40.0, "03:00": 70.0, "03:15": 75.0},
            ),
        ]
        for name, day, rows, expected in cases:
            with self.subTest(name):
                timeline = sorted(rows, key=lambda row: row[0].astimezone(timezone.utc))
                resolved = resolve_forecast_slot_values(
                    timeline, day_slots(day, tzinfo=PRAGUE, wall_clock=True), slot_minutes=15
                )
                by_label = {start.strftime("%H:%M"): value for start, value in resolved.items()}
                self.assertEqual({label: by_label.get(label) for label in expected}, expected)


if __name__ == "__main__":
    unittest.main()
