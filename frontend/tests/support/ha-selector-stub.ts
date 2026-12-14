/**
 * A stand-in for Home Assistant's `ha-selector` inside the Playwright harness.
 *
 * The harness has no HA, so the tag would be an empty inline element with no
 * height. HA's picker field is 56px tall, so the stub is a 56px block -- enough
 * to check where a field built around it lines up. It renders nothing else and
 * fires nothing: real height and look are checked in a real HA.
 */
export const HA_SELECTOR_STUB = `
class HelmanTestHaSelector extends HTMLElement {
    constructor() {
        super();
        this.attachShadow({ mode: "open" }).innerHTML = '<div style="height: 56px"></div>';
    }
}
if (!customElements.get("ha-selector")) {
    customElements.define("ha-selector", HelmanTestHaSelector);
}
`;
