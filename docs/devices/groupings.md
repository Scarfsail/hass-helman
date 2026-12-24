# Groupings and phases

## Groupings

A **grouping** is one way of sorting devices, for example by breaker box, or by *what to turn off at night*. Each grouping has groups, and a device belongs to at most one group per grouping. To see your devices by room you need no grouping: Helman reads their [areas](areas.md) from Home Assistant.

![Groupings](../assets/images/cfg-groupings.png){ .shot }

- On the flow card, each grouping is a **Group by** chip, and the group's **short name** (an emoji or a few letters) is the badge its devices show.
- In the editor, each grouping is a folded row that counts its groups and assigned devices. Open it to edit the groups, one line each with its member chips under it, and drag chips between groups and *Unassigned*, the last lane. Or pick the group in each device's **More settings → Groups and phase**.
- A child belongs to a group only through its own assignment. A child assigned to a different group than its parent moves to that group on the card, and its power is taken out of the parent so the totals still add up.

## Acting on a group from automations

Groups double as device lists for your own automations, so you keep them in one place instead of in HA labels.

To turn devices off at night or while away, a [house mode](house-mode-devices.md) does it without an automation per group: it switches the devices whenever the mode changes, retries the ones that did not switch and turns them back on when you leave the mode. [Replacing a grouping and an automation](house-mode-devices.md#replacing-a-grouping-and-an-automation) shows how to move over.

```yaml
# Turn off everything in the "Power off at night" group
actions:
  - action: helman.group_action
    data:
      grouping: modes
      group: power_off_night
      action: turn_off       # turn_on | turn_off | toggle
      delay_ms: 500          # gap between the starts of two consecutive entities' commands (default 500)
```

```yaml
# Handle each entity yourself
sequence:
  - action: helman.get_group_entities
    data:
      grouping: modes
      group: power_off_away
    response_variable: group
  - repeat:
      for_each: "{{ group.entity_ids }}"
      sequence:
        - action: homeassistant.turn_off
          target:
            entity_id: "{{ repeat.item }}"
```

A group's entities are its members' on/off controls: the switch or light, else an EV charger's charge switch, else the climate entity. Members without any are returned in `skipped`. Use the grouping and group **ids** shown in the editor, not the names. Details: [Actions](../reference/actions.md).

## House phases

Assign each top-level device to **L1**, **L2**, **L3** or **Three-phase** in the *House phases* row, whose summary counts the devices on each phase. Children follow their parent unless the parent is three-phase. The house detail then estimates the load on each phase, next to the measured per-phase bars of the grid detail, so you see which phase is close to the main breaker.
