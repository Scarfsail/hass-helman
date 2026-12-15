# Battery reserve

**Goal:** always keep a reserve in the battery for a grid outage, and bridge expensive import hours with energy bought in the cheap tariff before them.

![Battery reserve](../assets/images/opt-battery-reserve.png){ .shot }

## Why

Two problems with one cause, a battery that empties at the wrong time:

- **Outage.** If the grid fails at 21:00 and the battery is at its 10 % minimum, the house is dark. You want, say, 20 % always held back.
- **Expensive hours.** With a two-rate tariff, every kWh imported in the expensive band costs more than the same kWh bought the night before. On a short winter day the battery runs out in the afternoon, and the evening runs on expensive grid power.

Battery reserve watches the projected battery through each expensive window. When it would drop below the reserve, it charges the missing energy from the grid in the **cheap band right before**, on the latest cheap slots, at the lowest target that suffices. An expensive window with no cheap band before it (for example after the day's last cheap window has passed) gets no bridge charge, only the reserve floor hold.

## How

The import price windows define the bands: the tariff's lowest price is *cheap*, everything above it is *expensive*. After the day's last cheap window has passed, the remaining expensive hours stay expensive. For each expensive window:

1. **Project.** Simulate the battery through the window, including the planned appliances.
2. **Measure the dip.** Find how far the lowest point falls below the required minimum: the reserve plus the expensive-window buffer.
3. **Charge just enough.** First hold the battery (no discharging) through the cheap band before the window, then charge the remaining gap in the latest cheap slots. Charging late means the energy sits in the battery for the shortest time.
4. **Keep the reserve in the cheap band too.** If the battery enters the cheap band below the reserve, its first slot charges back to the reserve and the band holds it there.

If the battery cannot be brought up enough (capacity, charge power or a charge cap), Helman aims for the best achievable and reports the limit.

## Settings

Reserve settings live in the condition group, so different [groups](condition-groups.md) can carry different reserves. The solar dip settings are folded under *Before solar recovery*. The last two, under *Charging*, are optimizer settings, which a group can change under *Overrides* once there are two groups.

| Setting | Meaning |
| --- | --- |
| **Reserve floor SoC** | The outage reserve. Held in cheap windows and planned for through expensive ones |
| **Expensive-window buffer** | Headroom above the reserve when sizing the cheap charge, in case the forecast is too optimistic. The battery still discharges down to the reserve inside the window |
| **Hold reserve in expensive windows** | If the battery would still fall below the reserve inside an expensive window, stop discharging from that slot and import instead. Keeps the reserve, at the expensive price |
| **Solar dip floor SoC** | A lower floor allowed inside an expensive window when the forecast says solar refills the battery to the reserve before the window ends. Avoids buying grid energy for a dip the sun will fix |
| **Solar dip buffer** | Headroom above the solar dip floor, same idea as the expensive-window buffer |
| **Charge start margin** | Extra 15-minute charge opportunities included, without raising the target (default 2) |
| **Max grid charge SoC** | Highest SoC the cheap-window grid charge may target, 1–100. The lower of this and the inverter's Battery Charge Upper SoC applies. It caps only the charge Battery reserve buys: solar can still fill the battery to the inverter's ceiling. Empty (the default) means no cap beyond the inverter's |

!!! example "Reserve 20 %, buffer 10, dip floor 12 %"
    Before an evening expensive window the plan charges so that the forecast minimum is **30 %**. If the forecast is right, the battery still discharges to 20 % in the window, and the 10 points absorb a forecast miss. For a morning window that the sun will refill, the plan only makes sure the battery stays above **12 %**.

!!! example "Away tomorrow: leave the top 10 % for solar"
    You will be away tomorrow, so the house will use much less than the forecast expects. Tonight's charge, sized for a normal day, could reach 100 %, and tomorrow's sun would find the battery full and export the surplus. Create an `input_boolean.away_tomorrow` helper and give Battery reserve two groups:

    1. **Away.** A custom condition *`input_boolean.away_tomorrow` is on*, and under *Overrides* **Max grid charge SoC 90**.
    2. **Default.** The same reserve, no override.

    With the inverter's ceiling at 100 %, turning the helper on re-plans at once: a planned 100 % charge becomes 90 %, and the sun fills the last 10 points tomorrow. A charge that only needed 75 % stays at 75 %; the cap never raises a target. Turn the helper off when you are back and the default group plans without a cap again.

    ```yaml
    - kind: battery_reserve
      params:
        charge_start_margin_slots: 2
      conditions:
        - name: Away
          reserve_floor_soc: 20
          custom:
            - condition: state
              entity_id: input_boolean.away_tomorrow
              state: "on"
          params:
            max_grid_charge_soc: 90
        - name: Default
          reserve_floor_soc: 20
    ```

## Good to know

- **It only adds energy.** Battery reserve writes *Charging* and *No discharging*. It never stops the battery from charging.
- **The grid charge cap wins over the reserve.** A *Max grid charge SoC* below the *Reserve floor SoC* stops the grid charge from bringing the battery back up to the floor; it charges only to the cap.
- **Lifting the cap in one group.** A group's override that is left empty inherits the optimizer's own setting. If the optimizer's settings set a cap, enter **100** in the group to lift it there.
- **Order against the EV hold.** With [Battery hold while EV charges](ev-battery-hold.md) above it in the list, a reserve charge replaces the hold where both act. Below it, the hold replaces the charge.
- **Detailed behaviour** with worked examples: [how a run plans, example 3](../automation.md#example-3-not-enough-sun).
