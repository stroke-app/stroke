/**
 * What a finger does and a mouse has buttons for. A long press asks for the menu, which Safari on a
 * phone never does by itself, and a second tap at the same place opens, which it seldom says.
 */
const LONG = 480
const NEAR = 10

export function touch(root: HTMLElement): () => void {
  const off = new AbortController()
  const on = <K extends keyof HTMLElementEventMap>(name: K, fn: (e: HTMLElementEventMap[K]) => void) => root.addEventListener(name, fn as EventListener, { capture: true, passive: false, signal: off.signal })
  let timer = 0
  let at = { x: 0, y: 0 }
  /** A finger is down. */
  let down = false
  /** The menu was asked for, by this or by the browser: what follows from the same press is not a tap. */
  let held = false
  let tap = { x: 0, y: 0, t: -1e4 }
  /** When a second tap was passed on, so the browser's own word of it isn't a third. */
  let twice = -1e4
  const say = (to: Element, type: string, button: number) => !to.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, composed: true, clientX: at.x, clientY: at.y, button }))
  const calm = () => clearTimeout(timer)
  on('pointerdown', (e) => {
    if (e.pointerType !== 'touch') return void (down = held = false)
    calm()
    held = false
    down = true
    // A second finger is a pinch.
    if (!e.isPrimary) return
    at = { x: e.clientX, y: e.clientY }
    const to = e.target as Element
    if (!to.closest('.grid, .side, .tabs') || to.closest('input, textarea, .menu')) return
    timer = window.setTimeout(() => { held = say(to, 'contextmenu', 2) }, LONG)
  })
  on('pointermove', (e) => { if (down && Math.hypot(e.clientX - at.x, e.clientY - at.y) > NEAR) calm() })
  on('pointerup', calm)
  on('pointercancel', calm)
  on('contextmenu', (e) => {
    if (!e.isTrusted || !down) return
    calm()
    if (held) { e.preventDefault(); e.stopPropagation() }
    held = true
  })
  on('touchend', (e) => { down = false; if (held && e.cancelable) e.preventDefault() })
  on('click', (e) => {
    if ((e as PointerEvent).pointerType === 'mouse' || !(e.target as Element).closest('.gb')) return
    const t = e.timeStamp
    if (matchMedia('(pointer: coarse)').matches && t - tap.t < 350 && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) < 24) {
      at = { x: e.clientX, y: e.clientY }
      tap.t = -1e4
      // At once and not in a moment: a phone brings up its keyboard only for a tap.
      say(e.target as Element, 'dblclick', 0)
      twice = t
    } else tap = { x: e.clientX, y: e.clientY, t }
  })
  on('dblclick', (e) => { if (e.isTrusted && e.timeStamp - twice < 500) { e.preventDefault(); e.stopPropagation() } })
  return () => { calm(); off.abort() }
}
