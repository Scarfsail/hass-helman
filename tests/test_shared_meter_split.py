"""The shared-meter split: the backup energy fit, and sharing by learned power."""

from __future__ import annotations

import importlib
import unittest
from types import SimpleNamespace


split = importlib.import_module("custom_components.helman.shared_meter_split")
fit_member_weights = split.fit_member_weights
split_own_power = split.split_own_power


class FitMemberWeightsTests(unittest.TestCase):
    """Segments are ``(running ids, duration h, own kWh)``."""

    def test_solo_history_recovers_each_members_power(self) -> None:
        weights = fit_member_weights([(("pump",), 2.0, 0.1), (("heater",), 3.0, 6.0)])

        self.assertAlmostEqual(weights["pump"], 0.05, places=4)
        self.assertAlmostEqual(weights["heater"], 2.0, places=4)

    def test_a_member_only_seen_with_a_solo_trained_sibling_is_resolved(self) -> None:
        # The heater alone pins 2 kW; the pump never runs alone, and the 2.5 kW
        # it runs at with the heater leaves it 0.5 kW.
        weights = fit_member_weights(
            [(("heater",), 4.0, 8.0), (("heater", "pump"), 2.0, 5.0)]
        )

        self.assertAlmostEqual(weights["heater"], 2.0, places=4)
        self.assertAlmostEqual(weights["pump"], 0.5, places=4)

    def test_members_always_running_together_get_equal_weights(self) -> None:
        weights = fit_member_weights([(("a", "b", "c"), 5.0, 15.0)])

        self.assertAlmostEqual(weights["a"], 1.0, places=4)
        self.assertAlmostEqual(weights["a"], weights["b"], places=9)
        self.assertAlmostEqual(weights["b"], weights["c"], places=9)

    def test_near_identical_members_get_stable_weights(self) -> None:
        # The two air conditioners switch on a second apart, each first on
        # alternate days. Which one led must not tip the fit to one side.
        second = 1 / 3600

        def _history(first: str, then: str) -> list:
            return [
                ((first,), second, second * 1.0),
                ((first, then), 4.0, 8.0),
            ]

        one = fit_member_weights(_history("a", "b") + _history("b", "a"))
        other = fit_member_weights(_history("b", "a") + _history("a", "b"))

        self.assertAlmostEqual(one["a"], 1.0, places=3)
        self.assertAlmostEqual(one["b"], 1.0, places=3)
        self.assertAlmostEqual(one["a"], other["a"], places=9)

    def test_standby_while_nobody_runs_is_kept_out_of_the_weights(self) -> None:
        # 50 W of standby all day, and the heater's 2 kW on top of it.
        weights = fit_member_weights(
            [((), 20.0, 1.0), (("heater",), 2.0, 4.1), (("pump",), 2.0, 0.3)]
        )

        self.assertAlmostEqual(weights["heater"], 2.0, places=4)
        self.assertAlmostEqual(weights["pump"], 0.1, places=4)

    def test_a_member_running_the_whole_window_gets_its_power(self) -> None:
        # No time without a member running: the baseline is 0, not unknown.
        weights = fit_member_weights([(("fridge",), 24.0, 2.4)])

        self.assertAlmostEqual(weights["fridge"], 0.1, places=4)

    def test_a_member_under_an_hour_is_none_without_shifting_its_sibling(self) -> None:
        # The pump's short runs still claim their energy, so the heater's
        # 2 kW is not inflated by the pump's 1 kW in the shared stretch.
        weights = fit_member_weights(
            [
                (("heater",), 5.0, 10.0),
                (("pump",), 0.5, 0.5),
                (("heater", "pump"), 0.25, 0.75),
            ]
        )

        self.assertIsNone(weights["pump"])
        self.assertAlmostEqual(weights["heater"], 2.0, places=4)

    def test_a_member_whose_draw_the_others_explain_is_zero_not_negative(self) -> None:
        weights = fit_member_weights(
            [(("heater",), 4.0, 8.0), (("heater", "lamp"), 2.0, 3.6)]
        )

        self.assertEqual(weights["lamp"], 0.0)


class SplitOwnPowerTests(unittest.TestCase):
    def test_the_split_of_each_kind_of_circuit(self) -> None:
        """Levels are ``None`` for a member that does not run; powers in W."""
        learned = {"a": 100.0, "b": 50.0}
        cases = (
            # own W, complete, idle W, levels, learned W, expected shares
            ("complete, nobody runs", 16, True, 16, {"a": None, "b": None}, {}, {"a": 8, "b": 8}),
            ("complete, breaker off", 0, True, 16, {"a": None, "b": None}, learned, {"a": 0, "b": 0}),
            ("complete, one runs", 152, True, 16, {"a": 1, "b": None}, {}, {"a": 144, "b": 8}),
            ("complete, below idle", 10, True, 16, {"a": 1, "b": None}, learned, {"a": 5, "b": 5}),
            ("complete, by power and level", 216, True, 16, {"a": 0.5, "b": 1, "c": None}, learned,
             {"a": 16 / 3 + 100, "b": 16 / 3 + 100, "c": 16 / 3}),
            ("complete, unlearned takes the mean", 225, True, 0, {"a": 1, "b": 1, "c": 1}, learned,
             {"a": 100, "b": 50, "c": 75}),
            ("complete, none learned", 90, True, 0, {"a": 1, "b": 0.2}, {}, {"a": 45, "b": 45}),
            ("complete, all come to nothing", 90, True, 0, {"a": 0, "b": 1}, {"a": 100.0, "b": 0.0},
             {"a": 45, "b": 45}),
            ("other devices, nobody runs", 139, False, 16, {"a": None, "b": None}, learned, {"a": 0, "b": 0}),
            ("other devices, by power and level", 139, False, 16, {"a": 0.5, "b": None}, learned,
             {"a": 50, "b": 0}),
            ("other devices, scaled down", 75, False, 16, {"a": 1, "b": 1}, learned, {"a": 50, "b": 25}),
            ("other devices, not learned", 139, False, 16, {"a": 1, "c": 1, "d": None}, learned,
             {"a": 100, "c": None, "d": 0}),
        )
        for name, own_w, complete, idle_w, levels, learned_w, expected in cases:
            with self.subTest(name):
                shares = split_own_power(
                    own_w, levels, learned_w, complete=complete, idle_w=idle_w
                )

                self.assertEqual(shares.keys(), expected.keys())
                for member, watts in expected.items():
                    self.assertAlmostEqual(shares[member], watts)
                if complete:
                    self.assertAlmostEqual(sum(shares.values()), own_w)


class RunningLevelTests(unittest.TestCase):
    def test_a_member_runs_by_its_signal_its_brightness_and_its_parents_switch(self) -> None:
        def state(value, entity_id="light.lamp", **attributes):
            return SimpleNamespace(entity_id=entity_id, state=value, attributes=attributes)

        for signal, parent, expected in (
            (state("on"), None, 1.0),
            (state("on", brightness=51), None, 0.2),
            (state("on", brightness=300), None, 1.0),
            (state("on", brightness=None), None, 1.0),
            (state("on", "switch.display", brightness=51), None, 1.0),
            (state("off"), None, None),
            (state("unavailable"), None, None),
            (None, None, None),
            (state("on"), state("on"), 1.0),
            (state("on"), state("off"), None),
            (state("on"), state("unavailable"), 1.0),
        ):
            with self.subTest(signal=signal, parent=parent):
                self.assertEqual(
                    split.running_level(signal, ("on",), parent_switch=parent), expected
                )


if __name__ == "__main__":
    unittest.main()
