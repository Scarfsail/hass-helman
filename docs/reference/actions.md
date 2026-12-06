# Actions

Two Home Assistant actions let your automations and scripts work with Helman's [groupings](../devices/groupings.md). Both take the **ids** of the grouping and the group, as shown in the Devices tab, not their names. Both read the config on every call, so editor changes apply at once. An unknown grouping or group is an error.

## `helman.group_action`

Runs `turn_on`, `turn_off` or `toggle` on every entity of a group, in device-tree order, then checks that each one reached the target state. It works whether or not schedule execution is on. Cover entities are skipped.

| Field | Required | Meaning |
| --- | --- | --- |
| `grouping` | yes | Grouping id |
| `group` | yes | Group id |
| `action` | yes | `turn_on`, `turn_off` or `toggle` |
| `delay_ms` | no | Gap between the starts of two consecutive entities' commands, in milliseconds, default 500; 0 sends every command at once. A command does not wait for the previous one to finish |
| `continue_on_error` | no | Default `true`: an entity that fails or does not reach the target state is logged and the rest still run. `false` fails the action at the end, naming those entities |
| `verify` | no | Default `true`: check the end state and retry the misses, as described below. Unavailable entities are reported, not waited for. `false` sends each entity the action once and does not check it |
| `retries` | no | How many more times an entity that did not reach the target state is sent the action, 0 to 10, default 2 |

```yaml
action: helman.group_action
data:
  grouping: modes
  group: power_off_night
  action: turn_off
```

### Verification and retries

Some devices, such as Zigbee2MQTT ones, accept a command and then silently drop it, so a finished call does not mean the device switched. With `verify` on, each entity is sent, checked and retried on its own, so a silent or slow device delays only itself:

1. The entities' commands start `delay_ms` apart, in device-tree order: the second one `delay_ms` after the call starts, the third one twice that, and so on. A command does not wait for the previous one to finish.
2. An attempt is the entity's command plus its report of the target state, within 5 seconds of that command. A command that has not returned by then is cancelled. An entity already in the target state is sent the command too, as a best effort: it counts as confirmed as soon as its call returns, so if the device drops that command it goes unnoticed.
3. An attempt that misses the target state, or whose call raises an error, is retried straight away for that entity only, until it has had `retries` + 1 attempts. Then it is **failed**. A call that raises is retried even for an entity that already shows the target state. A retry of `toggle` sends the explicit `turn_on` or `turn_off` it aims for, so a device that reports late is not flipped back.

The target state for `turn_on` is `on`, for a media player also `idle`, `playing`, `paused`, `buffering` or `standby`, and for a climate entity any state other than `off`. For `turn_off` it is `off`. `toggle` aims for the opposite of each entity's state just before the call. An entity that is `unavailable` or `unknown` when a toggle starts has no state to flip, so it is reported as failed and not sent. An entity that does not exist at all, for example after it was renamed or removed, is reported as failed at once, for any action, and not sent or waited for.

An entity that is `unavailable` when the call starts, for example a Zigbee device still rejoining after its router lost power, is reported as **unavailable** at once. It is not sent the action and not waited for, so one offline device does not hold up the group. If it comes back later, it keeps its old state until the next `group_action` reaches it. An entity that is `unknown`, as an MQTT entity is after a restart until it next reports, is sent the action and checked like any other.

The action returns only when every entity is confirmed, failed or unavailable, so the next step of your automation runs on a settled group. A silent device costs only its own 5 s windows. If anything failed or stayed unavailable, one warning in the Home Assistant log names the entities. Helman creates no notifications; use the response to alert in your own way.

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

A call lasts at most (number of entities − 1) × `delay_ms` + (`retries` + 1) × 5 seconds: the last entity's command starts after the stagger, and then gets up to `retries` + 1 windows of 5 seconds. For six entities with the defaults that is about 17.5 seconds; when every entity confirms at once it is about 3 seconds. This holds with `verify` on; with `verify: false` the calls are not cut at 5 seconds, so a hanging integration can make the call last up to the actuator's 30 second service-call timeout. When an automation switches groups by a mode, such as day, night and away, give it `mode: restart`. A new mode then cancels the run in progress, and with it every pending wait and retry, so an older call cannot switch entities back after the new one.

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
