from __future__ import annotations

import unittest
from datetime import date, datetime
from zoneinfo import ZoneInfo

from custom_components.helman.appliance_runtime_history import (
    _bucket_interval_hours_by_local_date,
)


PRAGUE = ZoneInfo("Europe/Prague")


class BucketIntervalHoursByLocalDateTests(unittest.TestCase):
    def test_single_interval_within_one_day(self) -> None:
        start = datetime(2026, 7, 10, 8, 0, tzinfo=PRAGUE)
        end = datetime(2026, 7, 10, 14, 0, tzinfo=PRAGUE)
        result = _bucket_interval_hours_by_local_date([(start, end)])
        self.assertEqual(result, {date(2026, 7, 10): 6.0})

    def test_interval_spanning_midnight_splits_across_days(self) -> None:
        start = datetime(2026, 7, 10, 22, 0, tzinfo=PRAGUE)
        end = datetime(2026, 7, 11, 3, 0, tzinfo=PRAGUE)
        result = _bucket_interval_hours_by_local_date([(start, end)])
        self.assertEqual(
            result,
            {date(2026, 7, 10): 2.0, date(2026, 7, 11): 3.0},
        )

    def test_multiple_intervals_same_day_accumulate(self) -> None:
        result = _bucket_interval_hours_by_local_date(
            [
                (
                    datetime(2026, 7, 10, 8, 0, tzinfo=PRAGUE),
                    datetime(2026, 7, 10, 10, 0, tzinfo=PRAGUE),
                ),
                (
                    datetime(2026, 7, 10, 15, 0, tzinfo=PRAGUE),
                    datetime(2026, 7, 10, 16, 30, tzinfo=PRAGUE),
                ),
            ]
        )
        self.assertEqual(result, {date(2026, 7, 10): 3.5})

    def test_spring_forward_dst_day_counts_wall_clock_gap(self) -> None:
        # 2026-03-29: clocks jump 02:00 -> 03:00 local; a 01:00->04:00 local
        # interval is only 2 real hours.
        start = datetime(2026, 3, 29, 1, 0, tzinfo=PRAGUE)
        end = datetime(2026, 3, 29, 4, 0, tzinfo=PRAGUE)
        result = _bucket_interval_hours_by_local_date([(start, end)])
        self.assertEqual(result, {date(2026, 3, 29): 2.0})

    def test_empty(self) -> None:
        self.assertEqual(_bucket_interval_hours_by_local_date([]), {})


if __name__ == "__main__":
    unittest.main()
