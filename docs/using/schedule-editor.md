# Editing the schedule

Open the schedule editor from **+ Schedule…** in a node detail's Schedule section, which shows that device's lane alone, or from a schedule badge on the card or a lane in the [inspector](inspector.md), which show the lanes of all devices with the one you pressed selected. It shows the next 12 or 24 hours over the solar forecast, the battery projection and the export price, so you see what your edit does before you save it.

![Schedule editor](../assets/images/schedule-editor.png){ .shot }

## Change the schedule

With several lanes on screen, tap the lane of the device you want to change first: **+ Add** and the timeline work on the selected lane.

- **Run a device at a time you choose**: press **+ Add** above the lanes, or tap or drag a free time on the timeline. **+ Add** places a one-hour block at the first time without a manual block, from now on, or from the left edge of the window when you moved it. It may cover an automation block, but it never overwrites one of yours: it stops where your next block starts. Then set the block in the panel:
    - *When*: the panel says it as one sentence, **From** … **until** …, with the length. Tap a time to open its picker with hours, minutes and shortcuts. Times you can't choose are greyed out. For a block created with **+ Add**, the picker opens on the start. Choosing an hour or a shortcut for the start moves on to the end, and choosing the end closes the picker. If a block should not start or end on the hour, tap that time again and choose the minutes. Tapping the open time, or anywhere outside the panel, closes the picker too. The start has the shortcuts *Now* and *Price change*, the end *End of day*, *Price change* and *Next planned change*, the next time the saved plan for the device changes. *Price change* is the next change of your **import** tariff, while the chart above the lanes shows **export** prices; it is shown when Helman knows the import prices and no other shortcut is at the same time. A block can run past midnight. Moving the start keeps the end, unless the start passes it: then the block keeps its length. *Replaces* lists what the block takes over.
    - *What*: the action. For the inverter that is a mode (and a target SoC for charging and discharging). For an appliance it is on or off, or a mode; for an EV charger also the vehicle.
- **Add another block**: press **+ Add** again. The block you were editing stays as you left it.
- **Change your block**: tap it, then edit it in the panel, or drag its middle or its edges on the timeline.
- **Replace what automation planned**: tap the blue block and press **Replace with mine**, then change when or what. You can also drag across it.
- **Keep a device off when automation wants it on**: tap the blue block and press **Keep off**. The inverter has no such button, as it has no off state.
- **Give the time back to automation**: tap your block and press **Delete**. Its slots go back to the optimizers and are drawn as *Freed, automation re-plans* until you save.

For example, to charge the car from 22:00 until the price changes: **+ Add**, tap *22* for the start, tap *Price change* for the end, check *What*, then **Save**.

**Save** writes the change and Helman re-plans immediately. **Cancel** leaves everything as it was. Your manual actions are never changed by an optimizer: they stay until they pass or you remove them.

!!! warning "Execution"
    With **Execute actions** off, saved changes stay in the schedule, but Helman does not touch the hardware. The editor says so at the top.

## Explain automation

Switch the editor to **Explain automation** and tap any slot. Helman shows the decision of the optimizer that owns the lane:

![Explain automation](../assets/images/schedule-explain.png){ .shot }

Read it left to right:

1. **Conditions of each group.** Every [condition group](../automation/condition-groups.md) with each of its conditions, met (✓) or not (✗), with the measured value against the limit. One group holding is enough (≥1).
2. **Other decisions.** The optimizer's own checks, for example *is the slot in the run window*, *is the daily minimum still unmet*, *where does this slot rank by price*.
3. **Plan decision.** All of the above combined: plan the slot or not. This was decided at planning time and does not change until the next run.
4. **Check before running.** The group's [custom conditions](../automation/condition-groups.md#custom-conditions), checked again just before the slot executes.
5. **Result.** Run, don't run, or *candidate*: planned, but waiting for a custom condition.

Solid bright lines are the branch that decided the result. Dimmed dashed branches were evaluated but did not matter. Hover any block for the numbers behind it.

In the example above, the day was a *deficit* day, so *Run when* failed. The pool filtration ran anyway, because it had already skipped the allowed number of days in a row: a **forced run**. See [Appliance runtime](../automation/appliance-runtime.md#daily-minimum-and-skipped-days).

The **phase** tabs at the top show the three steps of a run (see [how a run plans](../automation.md)): appliances estimate their demand, the battery plans against it, and appliances are placed for real. The final placement is in phase 3.

**Edit automation** opens the optimizer's settings in place.
