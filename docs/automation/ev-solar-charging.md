# EV solar charging

**Goal:** charge the car from the sun the house battery does not need, without anyone watching. The charge starts when the sun covers it, gets over a passing cloud on the house battery, and stops by itself.

![EV solar charging](../assets/images/opt-ev-solar-charging.png){ .shot }

## Why

A charge started by hand on a sunny noon keeps running after the sun fades. The charger's surplus mode does not drop below its lowest gear, so from then on the house battery pays for the difference. A plan built from the forecast alone does not help much either: on a changeable day the real sun is often far from what was predicted.

So the **measured sun decides the current quarter hour**. The forecast is used for two things only: to keep the car from taking sun the house battery will need today, and to show in the schedule when charging is expected later.

## How

**It starts** when solar power minus the house's use has covered the charger's lowest gear for two minutes, and the house battery is taken care of: it is at its target (one point below counts as reached), or the rest of today's forecast surplus covers what it still needs with 20 % to spare.

**It keeps going** through a cloud on the house battery, by at most the *Cloud tolerance*. After that it stops, and a new charge may not borrow again until the battery has got the energy back. Below the *Minimum solar power* it stops at once. While the sun covers the lowest gear, it also stops when the house battery is below its target and the rest of today's forecast no longer covers what it needs. That rule waits while the battery bridges a cloud.

**It does not charge** while

- exporting pays more than buying the energy back at the cheapest import price of the next 24 hours,
- the charger reports no car or a fault, or the car is at its charge limit,
- the house battery is at its minimum, or at the floor of a [Battery reserve](battery-reserve.md),
- a solar, house or battery sensor has been unavailable for more than a minute.

**With export blocked and the battery full**, the inverter throttles the panels, so the spare sun cannot be measured. The optimizer then tries: it starts a charge and looks after three minutes whether the sun covers it. The *Minimum solar power* does not apply during those three minutes. If it does not, the next try waits 15 minutes, then 30, then 60.

It charges in the charger's first *surplus aware* mode at its lowest eco gear. That mode raises the current with the sun by itself.

## In the schedule

The current slot shows a charging action when the sun allows a charge now, and the next slot shows it going on. Later slots show where the forecast expects enough surplus after the house battery, until the car is full. The forecasts and the appliances lower in the list count them.

**An expected slot is not a promise.** It starts only when the sun is really there. If it is not, the slot stays planned and the charger stays off.

## Starting and stopping by hand

- **A charge you start by hand is left alone** until it ends, whatever the sun does. No solar charge starts meanwhile.
- **A solar charge you stop by hand stays off until the next quarter hour.** Then it may start again. To stop solar charging for good, turn the optimizer off.
- **A slot you set in the schedule is yours**, as with every optimizer.
- **When the charger refuses a start**, for example because the car limits itself, Helman switches it off again and tries later: after 15 minutes, then 30, then 60. Plugging the car in again or changing its charge limit clears the wait.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| **Target controllable**, **Car** | — | The EV charger and which of its cars it charges. The charger picker is hidden when there is only one |
| **Cloud tolerance** | 5 % | How many percentage points of house battery charge a running charge may use to get over a cloud. `0` stops as soon as the surplus is gone |
| **Battery first to** | 100 % | The house battery level that comes before the car, or the battery's own maximum if that is lower. One point below it counts as reached |
| **Minimum solar power** | 100 W | Below this the charge stops at once, except during a three-minute try with export blocked |
| **Export price margin** | 0 | Charge while the export price is at most the cheapest import price of the next 24 hours plus this, in the unit of the import price. May be negative. Without a known price there is no price limit |

A [condition group](condition-groups.md) can override the settings, but not the charger and the car, and [custom conditions](condition-groups.md#custom-conditions) work as everywhere: when one stops holding, a running charge stops.

## What it needs

- An [EV charger](../devices/ev-charger.md) with a *surplus aware* use mode, an eco gear, a car and **its own power sensor**.
- Power sensors for solar and the house, and a battery with its SoC, minimum and maximum.
- **Execute actions** on. With it off, the plan shows only the expected slots.

One enabled optimizer of this kind is allowed: two would claim the same surplus.

## Good to know

- **With [Battery hold while EV charges](ev-battery-hold.md)**, set *Minimum solar power* above the hold's *Only when solar is below*. The solar charge then stops before the hold would act, and the hold still covers a night charge from the grid. → [Recipe](recipes.md#charge-the-car-from-the-sun-by-day-and-from-the-grid-at-night)
- **The battery is planned as if the car were not there.** Charge hold, Battery reserve and the day type they use do not see the expected charge.
- **On a changeable day** the charger may switch several times. A higher tolerance means fewer stops and more energy taken from the house battery.
- **A restart of Home Assistant** during a solar charge does not interrupt it: Helman takes the charge over and still stops it when the sun goes.
- **Why is it not charging?** Open [Explain automation](../using/schedule-editor.md#explain-automation) on the current slot: *Sun right now* below the diagram names the rule that decided.
