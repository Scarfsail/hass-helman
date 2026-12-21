# Switching devices by house mode

A [house mode](index.md#house-modes) can turn devices off: the hob and the study sockets at night, every socket that may stay off while nobody is home. You pick the devices once, and Helman switches them whenever the mode changes, by a House button, a period, the select or your own automation. This replaces a [grouping](groupings.md) plus an automation per mode.

## Picking the devices

In **Energy nodes → House → House modes**, drag a device from the pool to a mode that should turn it off. The device stays in the pool so you can drag it to more modes. Coloured icons on every copy show all the modes that turn it off.

Drag a device from one mode to another to move the assignment. Dropping it into a mode that already has it changes nothing. Select **×** to remove it from just that mode.

You can also edit the same assignments in **Devices → a device → More settings → House modes**. Select the modes that should turn the device off. This row appears for devices with a switch, light, fan, media player or climate control.

![House modes with their devices](../assets/images/cfg-house-modes.png){ .shot }

![A device's House modes row](../assets/images/cfg-device-house-modes.png){ .shot }

- **A device is off in the modes you pick and on in every other one**, Normal included. If you remove a device from the active mode, Helman turns it on once, even if you just removed its last assignment. After that, a device with no modes is left alone.
- **Schedulable devices and covers cannot be picked.** The schedule decides when a schedulable device runs. To keep one off in a mode, use an [optimizer condition](#scheduled-appliances).
- **Devices that share a control entity** (several devices behind one breaker switch) must pick the same modes, or saving is refused.
- **Deleting a mode** removes it from every device. The delete dialog says how many devices lose it.

## What happens when the mode changes

Helman sends every assigned device the new mode's state: all Off commands first, then the On commands, one device after another. **Time between devices** (default 500 ms) is the gap between two commands. Raise it if a breaker trips when several devices start together, or a Zigbee network drops commands.

- **Each command is confirmed** by the device's state. A device that does not confirm within 5 seconds is sent the command again, up to 3 attempts in all.
- **A device that is unavailable** gets the command as soon as it reports a usable state again, also after a restart.
- **A device that failed all attempts** is tried again when it returns from unavailable, or when you press **Try again**.
- **A change by hand stands.** Once a device has confirmed its state, Helman does not correct it: turn the hob back on at night and it stays on until the next mode change.
- **A new mode change replaces one still running.** Switching Normal → Night → Normal quickly ends with everything on.

The [House detail](../using/node-details.md#house-mode) shows the progress, *Turning off 3 of 6…*, and then any device that did not follow, with **Try again**. On the [flow card](../using/flow-card.md), each device shows the modes it is off in, the active one filled, and a warning such as *still on* or *unavailable*.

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
3. Delete the old group, or keep it for the flow card's **Group by**.

The difference: a group action is a one-off command, while a house mode keeps each device pending until it has switched, and turns devices back on when you leave the mode.

## Scheduled appliances

If Night turns off the breaker that powers a scheduled boiler, add this [custom condition](../automation/condition-groups.md#custom-conditions) to **every condition group that could run the boiler**. A single matching group is enough to start it.

```yaml
condition: not
conditions:
  - condition: state
    entity_id: select.helman_house_mode
    state: night
```

Helman checks the condition when planning and again right before each slot. Candidate slots may still appear in the plan while Night is active. The condition has three limits.

- **EV chargers**: their charging is planned on its own and does not follow this condition.
- **Blocks you scheduled by hand**: they run as you set them.
- **A run already planned for the current slot**: it may still go ahead in that slot.
