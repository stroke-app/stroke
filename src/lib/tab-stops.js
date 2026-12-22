/**
 * Tab and Shift+Tab between the controls of one page, in the order they are drawn
 * and round from the last to the first. WebKit on macOS skips every button on
 * Tab unless a system setting is on, which left a page of buttons with nowhere
 * for Tab to go.
 */

const STOPS = 'input, select, textarea, button, a[href], [tabindex="0"], [contenteditable="true"]'

/** @param {HTMLElement} root @returns {HTMLElement[]} */
export function tabStops(root) {
  return /** @type {HTMLElement[]} */ ([...root.querySelectorAll(STOPS)]).filter((el) =>
    el.tabIndex >= 0 && !(/** @type {HTMLButtonElement} */ (el).disabled) && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden')
}

/** The control after (or before) `from`; an element that is no stop counts by where it is. @param {HTMLElement[]} stops @param {Element | null} from @param {boolean} back */
export function nextStop(stops, from, back) {
  if (!stops.length) return null
  const at = from ? stops.indexOf(/** @type {HTMLElement} */ (from)) : -1
  if (at >= 0) return stops[(at + (back ? -1 : 1) + stops.length) % stops.length]
  const after = from ? stops.findIndex((el) => from.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) : 0
  if (back) return stops[(after < 0 ? stops.length : after) - 1] ?? stops[stops.length - 1]
  return stops[after] ?? stops[0]
}

/** @param {KeyboardEvent & { currentTarget: HTMLElement }} e */
export function onTab(e) {
  if (e.key !== 'Tab' || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return
  const to = nextStop(tabStops(e.currentTarget), /** @type {Element} */ (e.target), e.shiftKey)
  if (!to) return
  e.preventDefault()
  e.stopPropagation()
  to.focus()
}
