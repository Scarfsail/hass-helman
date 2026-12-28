# Switching devices by house mode

A [house mode](index.md#house-modes) can turn devices off: the hob and the study sockets at night, every socket that may stay off while nobody is home. You pick the devices once, and Helman switches them whenever the mode changes, by a House button, a period, the select or your own automation. This replaces a [grouping](groupings.md) plus an automation per mode.

## Picking the devices

In **Energy nodes → House → House modes**, drag a device from the pool to a mode that should turn it off. The device stays in the pool so you can drag it to more modes. Coloured icons on every copy show all the modes that turn it off.

Drag a device from one mode to another to move the assignment. If the new mode would still turn the device off without the assignment to the original mode, nothing changes. Select **×** to remove the assignment to that mode. Modes that [take from it](#building-modes-on-each-other) also lose the device unless they turn it off another way.

You can also edit the same assignments in **Devices → a device → More settings → House modes**. Select the modes that should turn the device off. This row appears for devices with a switch, light, fan, media player or climate control.

![House modes with their devices](../assets/images/cfg-house-modes.png){ .shot }

![A device's House modes row](../assets/images/cfg-device-house-modes.png){ .shot }

- **A device is off in the modes you pick and in every mode that takes from them.** It is on in all other modes, including Normal. If you remove a device from the active mode, Helman turns it on once, even if you just removed its last assignment. After that, a device with no modes is left alone.
- **Schedulable devices and covers cannot be picked.** The schedule decides when a schedulable device runs. To keep one off in a mode, use an [optimizer condition](#scheduled-appliances).
- **Devices that share a control entity** (several devices behind one breaker switch) must be off in the same modes, or saving is refused. Modes that come through another mode count too: if Away takes from Night, one device added to Night and another added to both agree.
- **Deleting a mode** removes it from every device added to it. The delete dialog says how many lose it.

## Building modes on each other

Modes often add to each other: *Night* turns off a few devices, *Away* the same ones plus a few more, *Vacation* all of Away plus more. Instead of dragging a device into all three, link the modes. Under a mode's devices, **Also everything from** has a button for every other mode. Select one, and the mode also turns off everything that mode does.

1. Add the hob and the study sockets to *Night*.
2. In *Away*, select **Night**, and add the oven.
3. In *Vacation*, select **Away**, and add the garden pump.

Vacation now turns off all four devices. Add the TV to Night later, and it is off in all three modes. Links only add devices: one that should stay on in Away does not belong in a mode Away takes from.

- **Every mode lists all the devices it turns off.** Those that come from another mode are dashed and follow the mode's own. To change one, go to the mode it was added to: hover over the chip to see where it comes from.
- **A dashed button**, *Night through Away*, means the mode already takes from Night through Away. A greyed-out one would make the modes take from each other in a circle.
- **Duplicates are removed.** When you select a mode, Helman drops the assignments and links that the new link makes redundant, so a device in both Night and Away stays only in Night. The modes turn off the same devices as before. Clearing the button does not bring the assignments back.
- **In the device's own settings**, a mode that turns it off through another one is dashed too, for example *Away through Night*.
- **Deleting a mode** also removes the links to it. Modes that took from it keep their own devices, but no longer turn off those they had only through it. The delete dialog names these modes.

In YAML, the link is `also_off_from` on the mode, a list of other mode ids. Duplicates written there are kept and do no harm. A circle is refused when you save.

```yaml
energy_nodes:
  house:
    modes:
      - { id: night, name: Night }
      - { id: away, name: Away, also_off_from: [night] }
      - { id: vacation, name: Vacation, also_off_from: [away] }
```

## What happens when the mode changes

Helman sends every assigned device the new mode's state, one device after another. **Time between devices** (default 500 ms) is the gap between two commands. Raise it if a breaker trips when several devices start together, or a Zigbee network drops commands.

Off commands go before On commands, except where a device has to wait for its parent or its children in the device tree, at any level:

- **A parent turns off after its children.** A breaker is sent Off once the devices behind it that the new mode also turns off have confirmed Off, plus the **Pause before a parent turns off** (default 5 s), so that they can finish before they lose power. Raise it if they need longer.
- **A child is switched after its parent turned on.** A socket gets its command once the breaker above it has confirmed On, plus the **Pause after a parent turns on** (default 20 s), so that it has time to start. The same goes for a socket that stays off in the new mode: Helman checks it after the pause and turns it off if it came up on. A socket that was unavailable and returns is switched at once, without the rest of the pause. Raise the pause if, after a short absence, a device ends as *failed* or comes up in the wrong state.
- **Everything else goes on meanwhile.** Devices without an assigned parent or child do not wait, so an On may go out while a parent is still waiting to turn off. A pause starts only after a command that was really sent: a child that was already off does not delay its parent.
- **A device that does not answer blocks nothing.** Once a device has used up its attempts, or as soon as it is unavailable, the others stop waiting for it and go on.

The order follows the device tree, that is a device's *children*, not the [distribution boxes](distribution-boxes.md). Devices that share one control entity take the place of the first of them in the tree.

- **Each command is confirmed** by the device's state. A device that does not confirm within 5 seconds is sent the command again, up to 3 attempts in all.
- **A device that is unavailable** gets the command as soon as it reports a usable state again, also after a restart.
- **A device that failed all attempts** is tried again when it returns from unavailable, or when you press **Try again**.
- **A change by hand stands.** Once a device has confirmed its state, Helman does not correct it: turn the hob back on at night and it stays on until the next mode change.
- **A new mode change replaces one still running.** Switching Normal → Night → Normal quickly ends with everything on.

The [House detail](../using/node-details.md#house-mode) shows the progress, *Turning off 3 of 6…*, and then any device that did not follow, with **Try again**. On the [flow card](../using/flow-card.md), each device shows the modes it is off in, the active one filled, and a warning such as *still on* or *unavailable*. To see everything each mode turns off, select **Modes** under [Group by](../using/flow-card.md#doing-things).

![House detail with devices that did not switch](../assets/images/detail-house.png){ .shot }

### Pausing it

**House modes control devices** in the House detail (`switch.helman_house_mode_devices`) is on by default and works independently of **Execute actions**. Turn it off to change modes without switching devices. Pending devices wait while it is off. Turning it back on gives every assigned device the current mode's state.

## One mode at a time

The house is in exactly one mode. An automation that sets *Night* at 22:00 also ends *Away* or *Vacation*, and with it switches the devices of the mode you left. Guard it with a condition:

```yaml
triggers:
  - trigger: time
    at: "22:00:00"
conditions:
  - condition: state
    entity_id: select.helman_house_mode
    state: normal
actions:
  - action: select.select_option
    target:
      entity_id: select.helman_house_mode
    data:
      option: night
```

And back in the morning, only if it is still Night:

```yaml
triggers:
  - trigger: time
    at: "06:00:00"
conditions:
  - condition: state
    entity_id: select.helman_house_mode
    state: night
actions:
  - action: select.select_option
    target:
      entity_id: select.helman_house_mode
    data:
      option: normal
```

Set Away when the last person leaves.

```yaml
triggers:
  - trigger: state
    entity_id: zone.home
    to: "0"
actions:
  - action: select.select_option
    target:
      entity_id: select.helman_house_mode
    data:
      option: away
```

When the first person comes home, return to Normal only if Away is still active.

```yaml
triggers:
  - trigger: numeric_state
    entity_id: zone.home
    above: 0
conditions:
  - condition: state
    entity_id: select.helman_house_mode
    state: away
actions:
  - action: select.select_option
    target:
      entity_id: select.helman_house_mode
    data:
      option: normal
```

Use the option from the select's `options` attribute, see [Entities](../reference/entities.md#switch-house-mode-from-an-automation). A [period](../using/node-details.md#house-mode) booked ahead switches the mode, and with it the devices, at its start and end without any automation.

**Any Home Assistant user can change the mode** and its periods, from the House detail, the select or the periods list. That switches the assigned devices too.

## Replacing a grouping and an automation

If you turn devices off with a grouping and [`helman.group_action`](groupings.md#acting-on-a-group-from-automations):

1. In **House modes**, add the grouping's devices to the mode, for example *Night*. The grouping's chips show which ones they are.
2. Change the automation to set the mode instead of calling `helman.group_action`, with the condition [above](#one-mode-at-a-time). The morning automation that turned the group back on sets Normal.
3. Delete the old group. The flow card's **Group by** lists the same devices under **Modes**, so you do not need the group for that.

The difference: a group action is a one-off command, while a house mode keeps each device pending until it has switched, and turns devices back on when you leave the mode.

## Scheduled appliances

If Night turns off the breaker that powers a scheduled boiler, add this [custom condition](../automation/condition-groups.md#custom-conditions) to **every condition group that could run the boiler**. A single matching group is enough to start it.

List every mode that turns off the breaker, including those that take from Night. In the example above, Away takes from Night and Vacation takes from Away, so the condition must exclude all three modes.

```yaml
condition: not
conditions:
  - condition: state
    entity_id: select.helman_house_mode
    state: [night, away, vacation]
```

Helman checks the condition when planning and again right before each slot. Candidate slots may still appear in the plan while any of these modes is active. The condition has three limits.

- **EV chargers**: their charging is planned on its own and does not follow this condition.
- **Blocks you scheduled by hand**: they run as you set them.
- **A run already planned for the current slot**: it may still go ahead in that slot.
