"""The solar charge's session and permit (#917): sensors, clock and executor reports in, permit out."""

from __future__ import annotations

import unittest
from datetime import datetime, timedelta

from custom_components.helman.automation.compute_inputs import CustomConditionGroupResult
from custom_components.helman.scheduling.schedule_service import StoredSolarCharge

from _fakes import EV_SOLAR_CHARGER_POWER, ev_solar_config
from ev_solar_support import (
    BATTERY_SOC,
    CAR_SOC,
    CHARGE_LIMIT,
    CHARGE_SWITCH,
    CHARGER_ID,
    HOUSE,
    MAX_SOC,
    RUN_MODE,
    SOLAR,
    START,
    EvSolarHarness,
)

REASON = "ev_solar_changed"
STORED = StoredSolarCharge(charger_id=CHARGER_ID, vehicle_id="kona")
#: The panels throttled by a blocked export: some sun, no surplus to measure.
THROTTLED = {SOLAR: "500", HOUSE: "500"}


class _Case(unittest.IsolatedAsyncioTestCase):
    def harness(self, **kwargs) -> EvSolarHarness:
        return EvSolarHarness(self, **kwargs)


class RequestTests(_Case):
    async def test_a_permit_change_requests_one_reconcile_and_one_replan(self) -> None:
        harness = self.harness()
        await harness.setup()
        await harness.plan()
        await harness.wait(119)
        self.assertEqual((harness.may, harness.reconciles), ((False, False), []))

        await harness.wait(1)
        self.assertEqual(harness.may, (True, True))
        self.assertEqual((harness.reconciles, harness.replans), ([REASON], [REASON]))

        await harness.set(SOLAR, 50)
        self.assertEqual(harness.may, (False, False))
        # The re-plan still due reads the live state when it runs.
        self.assertEqual((len(harness.reconciles), len(harness.replans)), (2, 1))

    async def test_noise_requests_nothing(self) -> None:
        for max_soc in ("100", "90"):
            with self.subTest(max_soc=max_soc):
                harness = self.harness(states={MAX_SOC: max_soc, BATTERY_SOC: max_soc})
                await harness.charging()
                await harness.plan()
                for entity_id, value in (
                    (SOLAR, 4100),
                    (SOLAR, 1000),
                    (SOLAR, 3900),
                    (HOUSE, 700),
                    (BATTERY_SOC, int(max_soc) - 1),
                    (BATTERY_SOC, max_soc),
                    (EV_SOLAR_CHARGER_POWER, 1500),
                    (CAR_SOC, 41),
                ):
                    await harness.set(entity_id, value)
                    harness.watcher.evaluate(harness.now)
                await harness.wait(300)
                self.assertEqual(harness.may, (True, True))
                self.assertEqual((harness.reconciles, harness.replans), ([], []))

    async def test_a_plan_that_disagrees_with_the_permit_is_asked_for_again(self) -> None:
        harness = await self.harness().ready()
        with_sun = harness.watcher.snapshot(harness.now)
        await harness.set(SOLAR, 50)
        harness.watcher.check_after_run(harness.now, recorded=False)
        self.assertEqual(harness.replans, [])

        # A run that read the sun before it went, saved after.
        await harness.plan(live=with_sun)
        self.assertEqual(harness.replans, [REASON])
        harness.watcher.evaluate(harness.now)
        await harness.wait(60)
        self.assertEqual(harness.replans, [REASON])
        await harness.plan()
        self.assertEqual(harness.replans, [REASON])

    async def test_the_expected_slots_are_replanned_when_the_car_or_its_limit_changes(self) -> None:
        for entity_id, value, back in (
            (RUN_MODE, "Available", "Preparing"),
            (CHARGE_LIMIT, 90, 80),
        ):
            with self.subTest(entity_id):
                harness = self.harness(states={SOLAR: "0"})
                await harness.setup()
                await harness.plan()
                await harness.set(entity_id, value)
                self.assertEqual(harness.replans, [REASON])
                # A dropout says nothing about the car.
                await harness.set(entity_id, "unavailable")
                self.assertEqual(harness.replans, [REASON])
                await harness.set(entity_id, back)
                self.assertEqual(harness.replans, [REASON, REASON])

    async def test_the_listeners_are_removed_on_unload(self) -> None:
        harness = await self.harness().ready()
        harness.watcher.async_unload()

        self.assertEqual(harness.tracker.removed, harness.tracker.tracked)
        self.assertEqual(harness.may, (False, False))

    async def test_a_missing_sensor_turns_solar_charging_off(self) -> None:
        config = ev_solar_config()
        del config["devices"]["consumers"][0]["consumption"]["power_entity_id"]
        harness = self.harness(config=config)

        with self.assertLogs("custom_components.helman.automation.ev_solar_watcher", "WARNING"):
            await harness.setup()

        self.assertEqual(harness.tracker.tracked, [])
        self.assertEqual(harness.may, (False, False))


class SensorTests(_Case):
    async def test_the_solar_minimum_stops_at_once_on_the_raw_reading(self) -> None:
        harness = await self.harness().charging()
        await harness.set(SOLAR, 99)

        self.assertEqual((harness.may, harness.reason), ((False, False), "solar_low"))

    async def test_the_surplus_is_a_mean_over_a_minute_without_the_chargers_own_draw(self) -> None:
        harness = await self.harness(cloud_tolerance_pct=0).charging()
        # The car's own 3 kW are not house use.
        await harness.set(HOUSE, 3500)
        await harness.set(EV_SOLAR_CHARGER_POWER, 3000)
        await harness.wait(120)
        self.assertTrue(harness.watcher.permit.may_stay)

        # 3500 W before, 500 W now: the mean passes 1400 W after 42 seconds.
        await harness.set(SOLAR, 1000)
        await harness.wait(41)
        self.assertTrue(harness.watcher.permit.may_stay)
        await harness.wait(2)
        self.assertEqual(harness.reason, "bridge_limit")

    async def test_a_lost_charger_power_counts_as_none_once_its_grace_is_over(self) -> None:
        harness = await self.harness(cloud_tolerance_pct=0).charging()
        await harness.set(EV_SOLAR_CHARGER_POWER, 3000)
        await harness.set(HOUSE, 3500)
        await harness.set(SOLAR, 2000)
        await harness.wait(120)
        await harness.set(EV_SOLAR_CHARGER_POWER, "unavailable")
        await harness.wait(60)
        self.assertEqual((harness.may, harness.reason), ((True, True), "surplus"))

        # Neither solar nor house power changes: the ticks alone find it.
        await harness.wait(30)
        self.assertEqual((harness.may, harness.reason), ((False, False), "bridge_limit"))

    async def test_a_short_outage_changes_nothing_and_a_long_one_stops(self) -> None:
        for entity_id in (SOLAR, HOUSE, BATTERY_SOC):
            with self.subTest(entity_id):
                harness = await self.harness().charging()
                before = harness.hass.states.get(entity_id).state
                await harness.set(entity_id, "unavailable")
                await harness.wait(30)
                await harness.set(entity_id, before)
                await harness.wait(60)
                self.assertEqual((harness.may, harness.reconciles), ((True, True), []))

                await harness.set(entity_id, "unavailable")
                # No further event: the executor's tick finds the grace over.
                await harness.wait(90)
                self.assertEqual((harness.may, harness.reason), ((False, False), "sensors_unknown"))

    async def test_an_unavailable_switch_neither_ends_nor_starts_a_charge(self) -> None:
        harness = await self.harness().charging()
        await harness.set(CHARGE_SWITCH, "unavailable")
        await harness.set(CHARGE_SWITCH, "on")

        self.assertEqual((harness.session, harness.may), ("charging", (True, True)))

    async def test_a_full_or_unplugged_car_ends_the_charge(self) -> None:
        for entity_id, value, reason in (
            (CAR_SOC, 80, "car_full"),
            (RUN_MODE, "Available", "no_car"),
            (RUN_MODE, "Faulted", "fault"),
        ):
            with self.subTest(reason):
                harness = await self.harness().charging()
                await harness.set(entity_id, value)
                self.assertEqual((harness.may, harness.reason), ((False, False), reason))

    async def test_fresh_custom_results_apply_without_a_plan(self) -> None:
        reserve = {
            "id": "reserve",
            "kind": "battery_reserve",
            "conditions": [{"reserve_floor_soc": 97}],
        }
        config = ev_solar_config(system_optimizers=[reserve])
        for optimizer_id, soc, reason in (
            ("ev-solar", 100, "custom_not_met"),
            ("reserve", 96, "bridging"),
        ):
            with self.subTest(optimizer_id):
                harness = await self.harness(config=config).charging(reserve_floor_soc=97.0)
                await harness.set(HOUSE, 5000)
                await harness.wait(60)
                harness.watcher.apply_conditions(
                    {optimizer_id: (CustomConditionGroupResult(index=0, met=False),)}
                )
                await harness.set(BATTERY_SOC, soc)
                self.assertEqual(harness.reason, reason)


class BridgeTests(_Case):
    async def _cloud(self, harness: EvSolarHarness) -> None:
        await harness.set(SOLAR, 500)
        await harness.wait(60)

    async def test_the_reference_rises_with_the_battery_while_the_sun_covers(self) -> None:
        harness = self.harness(battery_target_soc=80, states={BATTERY_SOC: "80"})
        await harness.charging()
        await harness.set(BATTERY_SOC, 90)
        await self._cloud(harness)

        await harness.set(BATTERY_SOC, 86)
        self.assertEqual(harness.reason, "bridging")
        await harness.set(BATTERY_SOC, 85)
        self.assertEqual((harness.may, harness.reason), ((False, False), "bridge_limit"))

    async def _with_loan(self) -> EvSolarHarness:
        """A charge that stopped 5 points down, and a new one on real sun."""
        harness = self.harness(battery_target_soc=80, states={BATTERY_SOC: "90"})
        await harness.charging()
        await self._cloud(harness)
        await harness.set(BATTERY_SOC, 85)
        await harness.stop()
        await harness.set(SOLAR, 4000)
        await harness.wait(180)
        self.assertEqual(harness.may, (True, True))
        await harness.start()
        return harness

    async def test_a_second_cloud_before_the_refill_does_not_borrow_again(self) -> None:
        harness = await self._with_loan()
        await harness.set(SOLAR, 500)
        await harness.wait(60)
        self.assertEqual((harness.may, harness.reason), ((True, True), "bridging"))
        await harness.wait(60)
        self.assertEqual((harness.may, harness.reason), ((False, False), "loan"))

    async def test_the_loan_is_over_once_the_battery_is_back_or_the_day_ends(self) -> None:
        for name in ("refill", "midnight"):
            with self.subTest(name):
                harness = await self._with_loan()
                if name == "refill":
                    await harness.set(BATTERY_SOC, 89)
                else:
                    harness.now = datetime.fromisoformat("2026-03-21T00:00:10+01:00")
                    await harness.plan()
                await self._cloud(harness)
                await harness.wait(120)
                self.assertNotEqual(harness.reason, "loan")

    async def test_a_stop_goes_through_even_if_the_sun_is_back(self) -> None:
        harness = await self.harness().charging()
        await harness.set(SOLAR, 50)
        await harness.set(SOLAR, 4000)
        self.assertEqual((harness.session, harness.may), ("stopping", (False, False)))

        await harness.stop(ok=False)
        await harness.wait(300)
        self.assertEqual((harness.session, harness.may), ("stopping", (False, False)))

        await harness.stop()
        self.assertEqual((harness.session, harness.may), ("idle", (True, True)))


class TrialTests(_Case):
    async def _throttled(self, **kwargs) -> EvSolarHarness:
        harness = self.harness(states=THROTTLED, **kwargs)
        await harness.setup()
        await harness.plan(stop_export=True)
        return harness

    async def _fail_a_trial(self, harness: EvSolarHarness) -> None:
        self.assertTrue(harness.watcher.permit.trial)
        await harness.start()
        self.assertEqual(harness.session, "trial")
        await harness.wait(179)
        self.assertEqual(harness.may, (True, True))
        await harness.wait(1)
        self.assertEqual((harness.may, harness.reason), ((False, False), "trial_failed"))
        await harness.stop()

    async def _assert_paused_for(self, harness: EvSolarHarness, minutes: int) -> None:
        """Counted from the failure, which is now."""
        await harness.wait(minutes * 60 - 1)
        self.assertEqual((harness.may, harness.reason), ((False, False), "trial_pause"))
        await harness.wait(1)
        self.assertEqual(harness.may, (True, True))

    async def test_failed_trials_wait_15_30_60_and_60_minutes(self) -> None:
        harness = await self._throttled()
        for minutes in (15, 30, 60, 60):
            await self._fail_a_trial(harness)
            await self._assert_paused_for(harness, minutes)

    async def test_the_trial_is_counted_from_the_charger_being_on(self) -> None:
        harness = await self._throttled()
        harness.watcher.start_issued(CHARGER_ID, solar=True)
        await harness.wait(30)
        self.assertEqual((harness.session, harness.may), ("requested", (True, True)))
        await harness.set(CHARGE_SWITCH, "on")
        await harness.wait(170)
        self.assertEqual(harness.session, "trial")

    async def test_a_trial_that_finds_the_sun_becomes_a_charge_and_resets_the_pause(self) -> None:
        harness = await self._throttled()
        await self._fail_a_trial(harness)
        await self._assert_paused_for(harness, 15)
        await harness.start()
        await harness.set(SOLAR, 4000)
        await harness.wait(180)
        self.assertEqual((harness.session, harness.may), ("charging", (True, True)))

        await harness.set(SOLAR, 50)
        await harness.stop()
        await harness.set(SOLAR, 500)
        await harness.wait(60)
        await self._fail_a_trial(harness)
        await self._assert_paused_for(harness, 15)

    async def test_a_trial_suspended_at_its_deadline_without_sun_failed(self) -> None:
        # The three minutes end in the trial's own slot, or in the next one.
        for start in (START, START + timedelta(minutes=13)):
            with self.subTest(start=start):
                harness = await self._throttled(now=start)
                await harness.start()
                await harness.wait(30)
                await harness.set(CHARGE_SWITCH, "off")
                await harness.wait(149)
                self.assertEqual((harness.session, harness.may[1]), ("suspended", True))
                await harness.wait(1)
                self.assertEqual((harness.may, harness.reason), ((False, False), "trial_failed"))
                await harness.stop()
                await self._assert_paused_for(harness, 15)

    async def test_a_trial_suspended_at_its_deadline_with_sun_resets_the_pause(self) -> None:
        harness = await self._throttled()
        await self._fail_a_trial(harness)
        await self._assert_paused_for(harness, 15)
        await harness.start()
        await harness.set(SOLAR, 4000)
        await harness.set(CHARGE_SWITCH, "off")
        await harness.wait(180)
        self.assertEqual((harness.session, harness.may), ("suspended", (False, True)))

        await harness.set(SOLAR, 50)
        await harness.stop()
        await harness.set(SOLAR, 500)
        await harness.wait(10 * 60)
        await self._fail_a_trial(harness)
        await self._assert_paused_for(harness, 15)

    async def test_midnight_resets_the_pause(self) -> None:
        harness = await self._throttled(now=datetime.fromisoformat("2026-03-20T23:38:00+01:00"))
        await self._fail_a_trial(harness)
        await harness.wait(15 * 60)
        await self._fail_a_trial(harness)
        await harness.wait(2 * 60)
        self.assertTrue(harness.watcher.permit.trial)
        await self._fail_a_trial(harness)
        await self._assert_paused_for(harness, 15)

    async def test_a_gate_ends_a_trial_without_counting(self) -> None:
        harness = await self._throttled()
        await harness.start()
        await harness.plan(price_ok=False)
        self.assertEqual((harness.may, harness.reason), ((False, False), "export_price"))
        await harness.stop()
        await harness.plan(price_ok=True)
        self.assertTrue(harness.watcher.permit.trial)

    async def test_no_trial_while_export_is_allowed_or_the_battery_not_full(self) -> None:
        harness = await self._throttled()
        await harness.plan(stop_export=False)
        self.assertEqual(harness.may, (False, False))
        await harness.plan(stop_export=True)
        self.assertEqual(harness.may, (True, True))
        await harness.set(BATTERY_SOC, 98)
        self.assertEqual(harness.may, (False, False))


class FailedStartTests(_Case):
    async def test_a_refused_start_waits_the_growing_pause(self) -> None:
        harness = await self.harness().ready()
        for minutes in (15, 30, 60, 60):
            await harness.refuse_start()
            self.assertEqual((harness.may, harness.reason), ((False, False), "start_pause"))
            await harness.wait(minutes * 60 - 1)
            self.assertEqual(harness.may, (False, False))
            await harness.wait(1)
            self.assertEqual(harness.may, (True, True))

    async def test_plugging_in_or_another_charge_limit_resets_the_pause(self) -> None:
        for steps in (
            ((RUN_MODE, "Available"), (RUN_MODE, "Preparing")),
            ((CHARGE_LIMIT, 90),),
        ):
            with self.subTest(steps):
                harness = await self.harness().ready()
                await harness.refuse_start()
                self.assertEqual(harness.may, (False, False))
                for entity_id, value in steps:
                    await harness.set(entity_id, value)
                self.assertEqual(harness.may, (True, True))


class ManualTests(_Case):
    async def test_a_charge_started_by_hand_is_left_alone_until_it_ends(self) -> None:
        harness = await self.harness().ready()
        await harness.set(CHARGE_SWITCH, "on")
        self.assertEqual((harness.session, harness.may), ("manual", (False, False)))
        await harness.wait(3600)
        self.assertEqual((harness.session, harness.may), ("manual", (False, False)))

        await harness.set(CHARGE_SWITCH, "off")
        self.assertEqual((harness.session, harness.may), ("idle", (True, True)))

    async def test_a_scheduled_charge_of_the_user_is_not_a_manual_one(self) -> None:
        harness = await self.harness().ready(user_owned=True)
        harness.watcher.start_issued(CHARGER_ID, solar=False)
        await harness.set(CHARGE_SWITCH, "on")
        harness.watcher.start_finished(CHARGER_ID, solar=False, ok=True)
        self.assertEqual(harness.session, "idle")

        # The next slot is nobody's: the charge may go on from the sun.
        await harness.plan(user_owned=False)
        self.assertEqual(harness.may, (True, True))

    async def test_a_charge_that_went_off_does_not_start_again_in_its_slot(self) -> None:
        harness = await self.harness().charging()
        await harness.set(CHARGE_SWITCH, "off")
        self.assertEqual((harness.session, harness.may), ("suspended", (False, True)))

        # The sun flips: the stop that follows does not lift the ban.
        await harness.set(SOLAR, 50)
        self.assertEqual(harness.may, (False, False))
        await harness.stop()
        await harness.set(SOLAR, 4000)
        await harness.wait(180)
        self.assertEqual((harness.may, harness.reason), ((False, False), "stopped_in_slot"))

        await harness.wait(15 * 60)
        self.assertEqual(harness.may, (True, True))

    async def test_a_charge_that_comes_back_in_its_slot_goes_on(self) -> None:
        harness = await self.harness(battery_target_soc=80).charging()
        await harness.set(BATTERY_SOC, 97)
        before = harness.watcher.snapshot(harness.now).reference_soc
        await harness.set(CHARGE_SWITCH, "off")
        await harness.set(CHARGE_SWITCH, "on")

        self.assertEqual((harness.session, harness.may), ("charging", (True, True)))
        self.assertEqual(harness.watcher.snapshot(harness.now).reference_soc, before)

    async def test_when_the_slot_ends_only_a_permitted_start_keeps_a_suspended_charge(self) -> None:
        for sun, may in ((4000, (True, True)), (1000, (False, False))):
            with self.subTest(sun=sun):
                harness = await self.harness(cloud_tolerance_pct=50).charging()
                await harness.set(CHARGE_SWITCH, "off")
                await harness.set(SOLAR, sun)
                await harness.wait(120)
                self.assertEqual(harness.may, (False, True))

                await harness.wait(15 * 60)
                self.assertEqual(harness.may, may)


    async def test_a_suspended_charge_that_comes_back_in_the_next_slot(self) -> None:
        for seen_by_a_tick, sun, session, may in (
            # Permitted to start, so it goes on: not a charge started by hand.
            (True, 4000, "charging", (True, True)),
            (False, 4000, "charging", (True, True)),
            # The battery would bridge a running charge, but not start one.
            (False, 1000, "stopping", (False, False)),
        ):
            with self.subTest(seen_by_a_tick=seen_by_a_tick, sun=sun):
                harness = await self.harness(cloud_tolerance_pct=50).charging()
                await harness.set(CHARGE_SWITCH, "off")
                await harness.set(SOLAR, sun)
                await harness.wait(12 * 60, plan=False)
                self.assertEqual((harness.session, harness.may), ("suspended", (False, True)))
                harness.forget_requests()
                harness.now = START + timedelta(minutes=15, seconds=5)
                if seen_by_a_tick:
                    harness.watcher.evaluate(harness.now)
                    self.assertEqual((harness.session, harness.may), ("suspended", (True, True)))

                await harness.set(CHARGE_SWITCH, "on")
                self.assertEqual((harness.session, harness.may), (session, may))
                self.assertEqual(harness.reconciles, [REASON])


class PlanTests(_Case):
    async def test_without_a_newer_plan_the_permit_ends_with_the_next_slot(self) -> None:
        harness = self.harness(now=START - timedelta(seconds=150))
        await harness.setup()
        await harness.plan()
        await harness.wait(120, plan=False)
        await harness.start()

        await harness.wait(15 * 60, plan=False)
        self.assertEqual(harness.may, (True, True))
        await harness.wait(60, plan=False)
        self.assertEqual((harness.may, harness.reason), ((False, False), "no_plan"))

    async def test_the_next_slot_has_its_own_price_verdict(self) -> None:
        for price_ok in ((True, False), (False, True)):
            with self.subTest(price_ok=price_ok):
                harness = await self.harness().ready(price_ok=price_ok)
                await harness.wait(13 * 60 - 1, plan=False)
                self.assertEqual(harness.may, (price_ok[0],) * 2)
                await harness.wait(1, plan=False)
                self.assertEqual(harness.may, (price_ok[1],) * 2)


class ExecutionTests(_Case):
    async def test_no_permit_while_execution_is_off(self) -> None:
        harness = await self.harness().charging()
        harness.watcher.set_execution(False)
        self.assertEqual((harness.session, harness.may), ("idle", (False, False)))

        # What it left running is nobody's: hands off once it is on again.
        harness.watcher.set_execution(True)
        self.assertEqual((harness.session, harness.may), ("manual", (False, False)))

    async def test_switching_execution_on_permits_and_requests_a_reconcile(self) -> None:
        harness = self.harness()
        await harness.setup(execution_enabled=False)
        await harness.plan()
        await harness.wait(180)
        self.assertEqual((harness.may, harness.reconciles), ((False, False), []))

        harness.watcher.set_execution(True)
        self.assertEqual((harness.may, harness.reconciles), ((True, True), [REASON]))


class RestartTests(_Case):
    async def test_a_running_solar_charge_goes_on(self) -> None:
        harness = self.harness(
            states={CHARGE_SWITCH: "unavailable", SOLAR: "unavailable", BATTERY_SOC: "unavailable"}
        )
        self.assertIsNone(await harness.setup(stored_charge=STORED))
        self.assertEqual(harness.may, (False, False))

        # The switch appears, then the sensors.
        await harness.set(CHARGE_SWITCH, "on")
        takeover = harness.first_reconcile()
        self.assertTrue(takeover.goes_on)
        self.assertEqual((harness.session, harness.may), ("charging", (True, True)))

        await harness.wait(30)
        await harness.set(SOLAR, 4000)
        await harness.set(BATTERY_SOC, 95)
        self.assertEqual(harness.watcher.snapshot(harness.now).reference_soc, 95)
        await harness.wait(60)
        self.assertEqual(harness.may, (True, True))

        # And it still ends on the live rules, before any plan.
        await harness.set(SOLAR, 50)
        self.assertEqual(harness.may, (False, False))

    async def test_it_stops_when_no_battery_level_arrives_within_a_minute(self) -> None:
        harness = self.harness(states={CHARGE_SWITCH: "on", BATTERY_SOC: "unavailable"})
        await harness.setup(stored_charge=STORED)
        await harness.wait(59)
        self.assertEqual(harness.may, (True, True))
        await harness.wait(1)
        self.assertEqual((harness.may, harness.reason), ((False, False), "sensors_unknown"))

    async def test_what_is_forgotten_and_what_is_stopped(self) -> None:
        for name, stored, switch, slot_is_users, goes_on, session in (
            ("off by now", STORED, "off", False, None, "idle"),
            ("the user's slot by now", STORED, "on", True, None, "manual"),
            ("nothing stored", None, "on", False, None, "manual"),
            (
                "another car",
                StoredSolarCharge(charger_id=CHARGER_ID, vehicle_id="other"),
                "on",
                False,
                False,
                "stopping",
            ),
        ):
            with self.subTest(name):
                harness = self.harness(states={CHARGE_SWITCH: switch})
                await harness.watcher.async_setup(execution_enabled=True, stored_charge=stored)
                takeover = harness.first_reconcile(slot_is_users=slot_is_users)
                self.assertEqual(None if takeover is None else takeover.goes_on, goes_on)
                self.assertEqual(harness.session, session)
                self.assertEqual(harness.may, (False, False))
                self.assertIsNone(harness.first_reconcile())

    async def test_a_disabled_optimizers_charge_is_handed_over_to_be_stopped(self) -> None:
        config = ev_solar_config()
        config["automation"]["appliance_optimizers"][0]["enabled"] = False
        harness = self.harness(config=config, states={CHARGE_SWITCH: "on"})

        takeover = await harness.setup(stored_charge=STORED)

        self.assertEqual((takeover.charger_id, takeover.goes_on), (CHARGER_ID, False))
        self.assertEqual(harness.may, (False, False))
