# Install

Helman needs Home Assistant 2026.11 or newer.

## With the Marketplace

[![Open Helman in the Marketplace of your Home Assistant](https://my.home-assistant.io/badges/marketplace_repository.svg)](https://my.home-assistant.io/redirect/marketplace_repository/?owner=Scarfsail&repository=hass-helman&category=integration)

1. Click the button above. It opens Helman in the Marketplace of your Home Assistant and offers to add the repository first.
2. Install **Helman Energy**. The first install needs no restart, an update does.
3. Go to **Settings → Devices & services → Add integration** and add **Helman Energy**.

To add the repository without the button, open **Settings → Marketplace → Add from link** and enter `https://github.com/Scarfsail/hass-helman`.

!!! info "GitHub account"
    Helman is not in the Marketplace catalog yet, so it is added from a link. That needs a GitHub account connected to the Marketplace.

That is all. The integration registers its Lovelace cards by itself and adds a **Helman Energy Config** panel to the sidebar.

!!! info "YAML-mode dashboards"
    The cards are registered automatically for dashboards edited in the UI. A dashboard kept in YAML mode needs the resource added by hand: `/helman_frontend/helman-card.js` as a JavaScript module.

## Add the cards

Edit a dashboard, add a card and search for *Helman*. No card needs any entity configuration: they all read the Helman config.

| Card | Shows | Good for |
| --- | --- | --- |
| `custom:helman-card` | Live flows and the device tree | The main dashboard |
| `custom:helman-solar-inspector-card` | The day chart: forecast, actuals, battery, prices, money, the plan | A wide view of its own |
| `custom:helman-device-reports-card` | Energy and money per device over a period | An analysis view |
| `custom:helman-simple-card` | Compact flow diagram | Wall tablets, phones |
| `custom:helman-device-card` | One device or node as a tile | Next to other tiles |

A starting dashboard:

```yaml
views:
  - title: Energy
    type: sections
    sections:
      - cards:
          - type: custom:helman-card
      - cards:
          - type: custom:helman-solar-inspector-card
        column_span: 2
  - title: Reports
    type: sections
    sections:
      - cards:
          - type: custom:helman-device-reports-card
        column_span: 3
```

Card options are listed in [Card options](../reference/cards.md).

## Previews

Every new version comes out as a preview first. From time to time one of them is made stable, with the same version number and the same files. The Marketplace offers you stable versions only, unless you ask for previews. Turn previews on to get new features and fixes earlier, at the price of more updates and less tested ones.

1. Go to **Settings → Devices & services → Marketplace → Helman Energy**.
2. Enable the **Pre-release** entity, which is disabled by default.
3. Turn it on. The Marketplace then offers previews as updates.

[GitHub](https://github.com/Scarfsail/hass-helman/releases) marks previews as *Pre-release*.

## Moving from `hass-helman-card`

The card used to be a separate repository, `hass-helman-card`. It is now part of this integration and that repository is archived. If you had it installed:

1. Uninstall `hass-helman-card` in **Settings → Marketplace**.
2. Remove any Lovelace resource pointing at `/local/community/hass-helman-card/…` or the older `/hacsfiles/hass-helman-card/…` (**Settings → Dashboards → Resources**), or the card is registered twice.
3. Install this integration. The card name `custom:helman-card` did not change, so your dashboards keep working.

Next: [First setup](first-setup.md).
