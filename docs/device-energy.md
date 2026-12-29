# Learned device energy

Every night the training batch reads each consumer device's recorder history and stores a small **usage record** for it. That record is what the device detail dialog ("Last N days" tiles), the device editor and the Training tab's device table show.

## Where the numbers come from

| Input | Used for |
| --- | --- |
| **Energy meter** (kWh, cumulative) | Typical day; average while switched on |
| **Power sensor** (W) | Runs: how many, how long, how much, average power while active |
| **Running signal** (a `switch` or `climate` entity) | Average while switched on; limits runs to the times the signal is on |
| **Parent's power sensor and meter** (for a child device with no meter of its own) | The child's learned power and, from it, its share of the parent's power, which is then used for everything above |

- **Window:** the last `consumption.projection.lookback_days` days (default 30), counted back from the time of the run. If the recorder has already deleted older history (after 10 days by default), the window is shorter, and the title shows the real number of days.
- **Missing values:** a figure the history can't answer is left out of the record, and the UI shows no tile for it.
- **Failures:** if a device can't be read, it keeps its previous record, and the Training tab lists the reason.

The record, as stored (the washing machine from the examples below, on a smart plug):

```json
{
  "daily_kwh":      {"mean": 1.41, "median": 1.4, "min": 0.0, "max": 2.5, "days": 7},
  "runs_per_day":   1.2,
  "run_minutes":    {"median": 85, "min": 60, "max": 110},
  "run_kwh":        {"median": 0.94, "min": 0.55, "max": 1.3},
  "running_kw":     0.66,
  "on_kwh_per_hour": 0.37
}
```

---

## 1. Typical day — `daily_kwh`

How much the meter went up on each **complete local day** in the window. Days with 0 kWh count too. The record stores the mean, median, min, max and the number of days.

**Example.** A 7-day window. The meter went up by:

| Mon | Tue | Wed | Thu | Fri | Sat | Sun |
| --- | --- | --- | --- | --- | --- | --- |
| 1.2 | 0.0 | 2.5 | 1.8 | 0.9 | 1.4 | 2.1 |

- median = **1.40 kWh** (the middle value of the sorted list), mean = 9.9 / 7 = **1.41 kWh**
- UI: title *Last 7 days*, tile *Typical day* **1.40 kWh**, with the line `0.00–2.50 kWh · mean 1.41 kWh` under it

A device whose meter includes metered children also includes their energy here.

---

## 2. Runs — `runs_per_day`, `run_minutes`, `run_kwh`

These need a **power sensor**. Home Assistant only records changes, so each reading is treated as holding until the next one. An `unavailable` state is a gap: that time is not counted as off.

**When is the device running?**

1. **Standby floor:** the lowest *hourly average* power over the hours the readings fully cover. A single idle hour is enough to set it.
2. **Threshold:** `floor + max(10 W, 5 % × (p95 − floor))`. Here p95 is the time-weighted 95th percentile of power. For a device that runs less than 5 % of the time, p95 is about the same as the floor, so the threshold is simply *floor + 10 W*.
3. **Running** means the power is above the threshold. If the device has a running signal, the signal must also be on.
4. **Clean-up:** off-gaps shorter than **2 min** are treated as part of the run around them, and runs shorter than **1 min** are dropped.
5. **Energy of a run:** the power integrated over the run, including any merged gaps.

**Example — a washing machine** (standby 2 W, so the threshold is 12 W):

| From | To | Power | Result |
| --- | --- | --- | --- |
| 10:05 | 10:25 | 2000 W (heating) | above → 0.667 kWh |
| 10:25 | 10:50 | 150 W (washing) | above → 0.063 kWh |
| 10:50 | 10:51 | 5 W (pause) | below, but only a 1-min gap → merged |
| 10:51 | 11:20 | 150 W | above → 0.073 kWh |
| 11:20 | 11:30 | 800 W (spin) | above → 0.133 kWh |

→ **one run, 10:05–11:30: 85 min, 0.94 kWh**.

**The figures.** Only **complete** runs count here. A run cut off by the start or end of the window has an unknown length, so it is left out.

- `runs_per_day` = complete runs ÷ days of power history. *12 runs in 10 days → **1.2***
- `run_minutes` / `run_kwh` = median, min and max over the complete runs. *Runs of 85 min / 0.94 kWh, 60 min / 0.55 kWh and 110 min / 1.30 kWh → tile* **Typical run 85 min · 0.94 kWh**, *with the line `60–110 min · 0.55–1.30 kWh` under it*

---

## 3. Average power while active — `running_kw`

The total energy of **all** runs (cut-off runs included) divided by the total time they ran. This is the device's average power **while it actually draws power**.

**Example.** For the three runs above: (0.94 + 0.55 + 1.30) kWh ÷ (85 + 60 + 110) min = 2.79 kWh ÷ 4.25 h = **0.66 kW** → shown as *Average power while active* **656 W**.

---

## 4. Average while switched on — `on_kwh_per_hour`

This needs a **running signal** and a **meter**. It is the meter's energy during the times the signal was on, divided by the number of hours the signal was on. Time the signal was on but the device was idle (a thermostat that is satisfied, a charger waiting) is counted too. That is intended: this figure is what a `history_average` forecast projects for each hour the device is planned to be on.

**Example — a water heater on a smart switch.** The switch was on for 6 h in total. During those 6 h the meter went up by 9.6 kWh, but the element was actually heating for only 4 h at 2.4 kW.

- `on_kwh_per_hour` = 9.6 ÷ 6 = **1.6 kWh/h** (what one planned hour costs), shown as *Average while switched on* **1.6 kW**
- `running_kw` = **2.4 kW** (from the power sensor: only the time it was heating), shown as *Average power while active* **2.4 kW**

**How the two relate.** Both figures divide roughly the same energy by a number of hours. `running_kw` divides by the time the device actually drew power. `on_kwh_per_hour` divides by the whole time the signal was on, which is at least as long, because runs only count while the signal is on. So for one device, `on_kwh_per_hour` ≤ `running_kw`. They are equal when the device draws power the whole time it is switched on. *Washing machine above: the plug stays on for about 2.5 h per wash, so 2.79 kWh ÷ 7.5 h = **0.37 kWh/h** while switched on (**370 W**), against **0.66 kW** while active (**656 W**).* The two figures can differ by a little beyond that, because one comes from the meter and the other from the power sensor.

**Example — a breaker as the running signal.** A socket circuit whose running signal is its breaker switch, which is on about 16 h a day. Its meter records **0.55 kWh/day**, so `on_kwh_per_hour` = 0.55 ÷ 16 ≈ **0.034 kWh/h**, shown as *Average while switched on* **34 W**. The power sensor sees only its short active bursts, so `running_kw` is **95 W**, shown as *Average power while active* **95 W**. The meter agrees with 34 W over 16 h, not with 95 W: the two figures answer different questions, and which one matters depends on the device (see *How the UI shows it*).

If the device's projection is `history_average`, this figure becomes its forecast estimate. If it is missing or rounds to zero, the forecast falls back to the configured `hourly_energy_kwh`.

---

## 5. Devices without their own meter (shared meter)

A child device with only a running signal (for example a light on a breaker) gets a **share of its parent's own power**. The parent's own power is its power sensor minus the power sensors of its metered children. If one of those children has no power sensor, nothing can be learned from steps on that circuit.

The parent's `consumption.all_devices_known` (*All devices on this circuit are in Helman*, off by default) says whether anything else may draw from the meter. A circuit with the switch on is called *complete* below.

### Learning from on/off steps

1. **Events.** Every on/off change of a child is an event. Changes within 5 s of each other are one event. A change does not count within 120 s after the signal came back from `unavailable`, because a power strip switched on wakes everything on it together.
2. **Step.** The median own power from 10 s to 70 s after the event, minus the median from 60 s to 2 s before it. An event with less than 15 s of readings on either side, with a gap in them, or with the parent's own switch not on throughout is skipped. So is one in which the level of a child changed without an on/off change of its own that counts, if that child was `unavailable`, or back for less than 120 s, at any time from the first reading to the last: it may have been woken together with something else. A child that is away without a change of its level, such as a dead bulb, does not matter.
3. **Level.** 1 for a running device, brightness ÷ 255 for a running light that reports one, 0 when off. So a learned power is the power **at full brightness**.
4. **Fit.** Each event says: *step = the sum of level change × power* over the children that changed. All events are solved together by a non-negative fit in which steady readings count more and outliers count less.
5. **Always together.** Two children that are almost never switched apart are fitted as one, with equal power, until at least 3 agreeing changes tell them apart.
6. **Convincing or not.** An event agrees when it is within 3 W or 25 % of the predicted step. A child's power is accepted when its events carry enough evidence (worth at least 4 equally good ones), at least half of them agree and the power is at least 3 W.
7. **Next time.** With too little evidence (a light unused all winter), the previous result is kept. With enough evidence that does not agree, it is dropped. A replaced signal entity starts from nothing.

**Example — a light strip on a socket circuit**, three events of a longer series:

| Event | Before | After | Step | Level change | Agrees with 48 W |
| --- | --- | --- | --- | --- | --- |
| on, full brightness | 93 W | 141 W | +48 W | +1 | yes |
| off from 10 % | 98 W | 93 W | −5 W | −0.1 | yes |
| on, while a kettle starts | 93 W | 2100 W | +2007 W | +1 | no |

→ with more events like the first two, at least 4 in all, it learns **48 W**, although the kettle made one of the steps useless.

### Complete circuits

Two more things are learned when nothing else can draw from the meter:

- **Idle power:** the time-weighted median own power while no child runs. Time with the parent's own switch off does not count. It takes at least 1 h of such time.
- **Backup from energy:** a child the steps did not teach, such as an air conditioner whose power varies, takes its power from the parent's energy meter. The window is cut into segments at every on/off edge, the segments where nobody runs give the baseline, and every other one says *(kWh ÷ hours) − baseline = the sum of the running children's powers*. A non-negative fit solves them, longer segments counting more. A child that ran less than 1 h gets no answer. This figure is an average while running, so it does not follow brightness.

**Example — two ACs, A and B, on one complete breaker:**

| Segment | Hours | kWh | kW | − baseline |
| --- | --- | --- | --- | --- |
| nobody | 10 | 1.0 | 0.10 | *baseline* |
| A only | 2 | 3.0 | 1.50 | 1.40 |
| B only | 1 | 0.8 | 0.80 | 0.70 |
| A + B | 1 | 2.4 | 2.40 | 2.30 |

→ **A = 1.44 kW, B = 0.78 kW**.

### The live split

| | Complete circuit | Other devices too |
| --- | --- | --- |
| Nobody runs | Own power split evenly among all children | 0 W each |
| Somebody runs | The idle power is split evenly among all children. The rest goes to the running ones in the ratio of learned power × level, and one not learned yet counts as the average of the learned ones running | Each running child gets learned power × level, all scaled down if that is more than the own power |
| Running, not learned | As above | `unavailable` |

The rest of the own power is the parent's unmeasured remainder. On a complete circuit it is always 0.

**Example.** The two ACs above run together and the breaker reads 2.40 kW, with 0.10 kW idle power. Each gets 0.05 kW of the idle power, and the other 2.30 kW splits 1.44 : 0.78 → A **1.54 kW**, B **0.86 kW**. With nobody running, each shows 0.05 kW.

### The usage record

A child's record is read from its own `sensor.helman_share_energy_*` and `sensor.helman_share_power_*`, so every figure above applies to it like to a metered device. Earlier days keep the split that was used then, so after a change of the learned power or of the switch, 30-day averages take up to a month to follow. A device with its own meter but no power sensor gets no average power while active: a parent's power sensor is never used for it.

---

## How the UI shows it

Every per-hour figure is shown as **power**, auto-scaled the same way as the helman-card boxes: `XXX W` below 1000 W, `X.X kW` from there. A stored 0.034 kWh/h reads **34 W**, a stored 1.52 kWh/h reads **1.5 kW**. Only *Per day* stays in kWh. The configured `hourly_energy_kwh` is still entered in kWh per hour in the device form; it is only displayed as power.

The **headline** figure depends on whether the device scheduler can plan the device. The device editor, the Training tab's device table and the device detail dialog all choose it the same way, except that the editor shows a child without a meter its **Learned power** instead (below):

| Device | Headline | Falls back to | Scheduler note |
| --- | --- | --- | --- |
| schedulable | *Average while switched on* (`on_kwh_per_hour`) | *Daily average* | yes |
| not schedulable | *Average power while active* (`running_kw`) | *Daily average* | no |

- A schedulable device headlines what the scheduler projects for each planned hour. Its hover adds the note *The device scheduler projects with this figure*.
- Any other device is never planned, so what it draws while it runs is the useful figure. The daily-average fallback applies only to a device with its own meter but no power sensor.

Its colour tells you where the number came from:

| Colour | Shown value | When |
| --- | --- | --- |
| green | `on_kwh_per_hour` or `running_kw` | the headline figure above is in the record |
| orange | `daily_kwh.mean ÷ 24` | the headline figure is missing. *Example: 1.41 kWh/day → 59 W* |
| blue | the configured `hourly_energy_kwh` | a schedulable device whose forecast projects with it: `fixed`, or `history_average` with no adopted estimate. The learned value follows in parentheses: `1.0 kW (59 W)`. The scheduler note then belongs to the blue figure |

**A child without a meter, in the editor.** Its card shows **Learned power** (section 5) in place of the headline, also when nothing is learned. The headline averages the last 30 days of its share, old splits included, and the Training tab and the detail dialog still show that one, so the two can differ. The estimate next to a *history average* appliance's consumption settings stays the headline figure, because that is what the forecast uses.

| Learned power | Meaning |
| --- | --- |
| **48 W at full brightness** (green) | Learned from the on/off changes that agree. *At full brightness* only for a light that reports its brightness |
| **8 W** (green), always switched together with another device | The two cannot be told apart, so their power is divided evenly |
| **1.4 kW** (green), estimated from the circuit's energy | The backup fit, only on a complete circuit |
| **not known yet** (orange) | No changes were seen, or the ones seen do not agree. The line says how many |

Hovering over the value shows every measure, in this order: *Average while switched on*, *Average power while active*, *Daily average*, *Per day* (kWh), *Configured* (when the forecast projects with it), then the scheduler note and the reason when there is no estimate.

The device detail tiles map to the sections above. The first learned tile is the headline under its own name, and the other power figure gets a tile of its own, so no figure is shown twice:

| Device | First tile | Last tile |
| --- | --- | --- |
| schedulable | *Average while switched on* (4) | *Average power while active* (3) |
| not schedulable | *Average power while active* (3) | *Average while switched on* (4) |

**Typical day** (1), **Runs per day** and **Typical run** (2) sit between them, unchanged. The dev instance's socket-circuit breaker, for example, is not schedulable: its detail headlines *Průměrný příkon za běhu* **95 W**, with *Průměr při zapnutí* **34 W** beside it.
