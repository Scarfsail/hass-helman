# Actions

Two Home Assistant actions let your automations and scripts work with Helman's [groupings](../devices/groupings.md). Both take the **ids** of the grouping and the group, as shown in the Devices tab, not their names. Both read the config on every call, so editor changes apply at once. An unknown grouping or group is an error.

## `helman.group_action`

Runs `turn_on`, `turn_off` or `toggle` on every entity of a group, in device-tree order, then checks that each one reached the target state. It works whether or not schedule execution is on. Cover entities are skipped.

| Field | Required | Meaning |
| --- | --- | --- |
| `grouping` | yes | Grouping id |
| `group` | yes | Group id |
| `action` | yes | `turn_on`, `turn_off` or `toggle` |
| `delay_ms` | no | Pause between two entities, default 500 |
| `continue_on_error` | no | Default `true`: an entity that fails or does not reach the target state is logged and the rest still run. `false` fails the action at the end, naming those entities |
| `verify` | no | Default `true`: check the end state, retry the misses and wait for unavailable entities, as described below. `false` sends each entity the action once and does not check it |
| `retries` | no | How many more times an entity that did not reach the target state is sent the action, 0 to 10, default 2 |

```yaml
action: helman.group_action
data:
  grouping: modes
  group: power_off_night
  action: turn_off
```

### Verification and retries

Some devices, such as Zigbee2MQTT ones, accept a command and then silently drop it, so a finished call does not mean the device switched. With `verify` on, the action works in rounds:

1. It sends the action to every entity that is still pending, `delay_ms` apart. An entity already in the target state is sent it too, as a best effort: it counts as confirmed as soon as its call returns, so if the device drops that command it goes unnoticed.
2. It waits up to 5 seconds for all of them together to report the target state.
3. The entities that did not get there go into the next round, until each has had `retries` + 1 attempts. Then they are **failed**. A call that raises an error counts as a failed attempt and is retried too, even for an entity that already shows the target state. A retry of `toggle` sends the explicit `turn_on` or `turn_off` it aims for, so a device that reports late is not flipped back.

The target state for `turn_on` is `on`, for a media player also `idle`, `playing`, `paused`, `buffering` or `standby`, and for a climate entity any state other than `off`. For `turn_off` it is `off`. `toggle` aims for the opposite of each entity's state just before the call. An entity that is `unavailable` or `unknown` when a toggle starts has no state to flip, so it is reported as failed and not sent. An entity that does not exist at all, for example after it was renamed or removed, is reported as failed at once, for any action, and not sent or waited for.

An entity that is `unavailable` or `unknown`, for example a Zigbee device still rejoining after its router lost power, is not sent the action. It is waited for, up to 2 minutes from the start of the call for the whole group, and joins the next round with its full number of attempts once it comes back. If it is still unavailable at that point, it is reported as **unavailable**.

The action returns only when every entity is confirmed, failed or unavailable, so the next step of your automation runs on a settled group. A silent device costs one 5 s wait per round, not one per entity. If anything failed or stayed unavailable, one warning in the Home Assistant log names the entities. Helman creates no notifications; use the response to alert in your own way.

### Response

Call it with a response variable to see the outcome:

```yaml
- action: helman.group_action
  data:
    grouping: modes
    group: power_off_night
    action: turn_off
  response_variable: result
# result.confirmed: [...], result.failed: [...], result.unavailable: [...]
- if: "{{ result.failed or result.unavailable }}"
  then:
    - action: notify.mobile_app_phone
      data:
        message: "Not switched off: {{ (result.failed + result.unavailable) | join(', ') }}"
```

With `verify: false`, `confirmed` lists every entity whose call did not raise an error, unchecked, and `unavailable` is empty.

### Automations that switch groups by mode

A call can take more than 2 minutes: it waits up to 2 minutes for unavailable entities, and one that comes back just before then still gets its `retries` + 1 rounds of up to 5 seconds each, plus the `delay_ms` pauses and the time the calls themselves take. With the defaults that is about 2¼ minutes. When an automation switches groups by a mode, such as day, night and away, give it `mode: restart`. A new mode then cancels the run in progress, and with it every pending wait and retry, so an older call cannot switch entities back after the new one.

```yaml
mode: restart
triggers:
  - trigger: state
    entity_id: input_select.power_mode
```

## `helman.get_group_entities`

Returns the group's entities. Call it with a response variable:

```yaml
action: helman.get_group_entities
data:
  grouping: modes
  group: power_off_away
response_variable: group
# group.entity_ids: [...], group.skipped: [...]
```

## Which entities a group has

A group's entities are those of its **direct members**, devices whose own group assignment names the group. For each member, the entity is its on/off control: its switch or light, else an EV charger's charge switch, else its climate entity. A member without any of these is listed in `skipped` and logged. The inverter is never included.
