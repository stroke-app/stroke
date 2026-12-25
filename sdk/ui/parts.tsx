/** Small pieces every view uses: icons, buttons, menus, a dialog. */
import { signal, type Signal } from '@preact/signals'
import type { ComponentChildren, JSX } from 'preact'
import { useLayoutEffect, useRef } from 'preact/hooks'
import { MARK } from '../src/mark.ts'
import { ICONS, type IconName } from './icons.ts'

/** A finger on a small screen: menus come up from the bottom edge. */
const phone = matchMedia('(max-width: 720px) and (pointer: coarse)')
export const isMac: boolean = /Mac|iPhone|iPad/.test(navigator.platform)
/** `Mod+K` as this keyboard writes it. */
export const keys = (combo: string): string => combo.replace('Mod', isMac ? '⌘' : 'Ctrl').replace('Shift', isMac ? '⇧' : 'Shift').replace('Alt', isMac ? '⌥' : 'Alt').replaceAll('+', isMac ? '' : '+')

export function Icon({ name, class: cls = '' }: { name: IconName; class?: string }): JSX.Element {
  return <svg class={`i ${cls}`} viewBox="0 0 24 24" aria-hidden="true"><path d={ICONS[name]} /></svg>
}

export function Mark(): JSX.Element {
  return (
    <svg class="mark" viewBox="0 0 512 512" aria-hidden="true">
      <path d={MARK} />
    </svg>
  )
}

export function Btn({ icon, label, combo, on, children, class: cls = '', ...rest }: { icon?: IconName; label?: string; combo?: string; on?: boolean; class?: string } & Omit<JSX.IntrinsicElements['button'], 'icon' | 'label' | 'class'>): JSX.Element {
  return (
    <button type="button" class={`b ${cls}`} aria-label={children ? undefined : label} title={label && (combo ? `${label} (${keys(combo)})` : label)} aria-pressed={on} {...(rest as object)}>
      {icon && <Icon name={icon} />}
      {children}
    </button>
  )
}

/** Lays a sheet over the studio while something is dragged, so the pointer keeps its shape. Gives back what takes it away. */
export function hold(near: Element, cursor: string): () => void {
  const sheet = document.createElement('div')
  sheet.className = 'held'
  sheet.style.cursor = cursor
  // Only once it moves: laid down on the press, it took the second press of a double click away from what is under it.
  const lay = () => near.closest('.sk')?.append(sheet)
  addEventListener('pointermove', lay, { once: true })
  return () => { removeEventListener('pointermove', lay); sheet.remove() }
}

export interface MenuItem {
  label: string
  icon?: IconName
  hint?: string
  run?: () => void
  /** Opens beside it. */
  more?: () => MenuEntry[]
  bad?: boolean
  checked?: boolean
  off?: boolean
  /** Stay open after a click, for a list of switches. */
  stay?: boolean
}
export type MenuEntry = MenuItem | '-' | { title: string }
interface MenuState { x: number; y: number; items: () => MenuEntry[]; from: HTMLElement | null; search?: boolean; up?: boolean }
const menu: Signal<MenuState | null> = signal(null)

export function openMenu(at: { x: number; y: number }, items: () => MenuEntry[], search = false): void {
  menu.value = { ...at, items, from: document.activeElement as HTMLElement, search }
}
/** Under a button, or above it when it is at the bottom. */
export function menuUnder(e: { currentTarget: EventTarget | null }, items: () => MenuEntry[], search = false): void {
  const b = (e.currentTarget as HTMLElement).getBoundingClientRect()
  const up = b.top > innerHeight * 0.6
  menu.value = { x: b.left, y: up ? b.top - 4 : b.bottom + 4, items, from: e.currentTarget as HTMLElement, search, up }
}

/** One of a few, in a menu under it. */
export function Choose<const T extends string | number | undefined>({ label, now, of, set, children }: { label: string; now: T; of: readonly (readonly [string, T])[]; set: (v: T) => void; children?: ComponentChildren }): JSX.Element {
  const text = of.find((o) => o[1] === now)?.[0]
  return <button type="button" class="choose" aria-haspopup="menu" aria-label={children ? undefined : `${label}: ${text ?? now}`} title={children ? label : undefined} onClick={(e) => menuUnder(e, () => of.map(([l, v]) => ({ label: l, checked: v === now, run: () => set(v) })))}><span>{children ?? text ?? now}</span><Icon name="chevrons-up-down" /></button>
}

/** Rows on their way: the names there will be, and under them bars about as wide as such values are. */
export function Ghosts({ columns = [] }: { columns?: { name: string; type: string }[] }): JSX.Element {
  const all = columns.length ? columns : [70, 150, 190, 110, 90, 160].map((w) => ({ name: '', type: '', w }))
  const of = all.map((c) => {
    const [least, most, end] = /int|num|dec|real|double|float|money/i.test(c.type) ? [18, 40, true] : /bool/i.test(c.type) ? [26, 32, false] : /date|time/i.test(c.type) ? [96, 120, false] : /uuid/i.test(c.type) ? [150, 170, false] : /json|text|char/i.test(c.type) ? [60, 150, false] : [40, 110, false]
    return { ...c, least, most, end, w: 'w' in c ? c.w as number : Math.max(76, most + 40, c.name.length * 7 + c.type.length * 6 + 46) }
  })
  return <div class="ghosts" aria-hidden="true">
    <div>{<i class="n" />}{of.map((c, i) => <span key={i} style={{ width: `${c.w}px` }}>{c.name ? <b>{c.name}</b> : <i style={{ width: '46%' }} />}{c.type && <small>{c.type}</small>}</span>)}</div>
    {Array.from({ length: 24 }, (_, r) => <div key={r}><i class="n" />{of.map((c, i) => <span key={i} class={c.end ? 'num' : ''} style={{ width: `${c.w}px` }}><i style={{ width: `${c.least + ((r * 37 + i * 53) % (c.most - c.least + 1))}px` }} /></span>)}</div>)}
  </div>
}

const typed = signal('')
/** The entry whose own menu is open beside it, and where. */
const beside = signal<{ of: number; x: number; y: number; left: number; label: string; items: () => MenuEntry[]; keys: boolean } | null>(null)

export function Menu(): JSX.Element | null {
  const m = menu.value
  const box = useRef<HTMLDivElement>(null)
  const second = useRef<HTMLDivElement>(null)
  const wait = useRef(0)
  const press = useRef<(e: KeyboardEvent) => void>(() => {})
  const entries = (e: Element | null) => [...(e?.querySelectorAll<HTMLElement>('[role^=menuitem]:not([disabled])') ?? [])]
  useLayoutEffect(() => {
    const e = box.current
    if (!m || !e) return
    typed.value = ''
    beside.value = null
    const { width, height } = e.getBoundingClientRect()
    e.style.left = `${Math.max(6, Math.min(m.x, innerWidth - width - 6))}px`
    e.style.top = `${Math.max(6, Math.min(m.up ? m.y - height : m.y, innerHeight - height - 6))}px`
    ;((phone.matches ? null : e.querySelector<HTMLElement>('input')) ?? e.querySelector<HTMLElement>('[aria-checked=true]') ?? entries(e)[0])?.focus({ preventScroll: true })
    // On the window: a menu opened with the mouse may not get the focus, and has to close on Escape anyway.
    const down = (k: KeyboardEvent) => press.current(k)
    addEventListener('keydown', down, true)
    return () => { removeEventListener('keydown', down, true); clearTimeout(wait.current) }
  }, [m])
  const s = beside.value
  useLayoutEffect(() => {
    const e = second.current
    if (!s || !e) return
    const { width, height } = e.getBoundingClientRect()
    // To the other side when there is no room.
    e.style.left = `${s.x + width + 6 > innerWidth ? Math.max(6, s.left - width - 2) : s.x + 2}px`
    e.style.top = `${Math.max(6, Math.min(s.y - 4, innerHeight - height - 6))}px`
    if (s.keys) entries(e)[0]?.focus({ preventScroll: true })
  }, [s])
  if (!m) return null
  const shut = (back = true) => {
    menu.value = beside.value = null
    if (back) m.from?.focus({ preventScroll: true })
  }
  const q = typed.value.toLowerCase()
  const items = m.items().filter((i) => !q || (typeof i === 'object' && 'label' in i && i.label.toLowerCase().includes(q)))
  const unfold = (n: number, by: HTMLElement, i: MenuItem, keyed = false) => {
    const b = by.getBoundingClientRect()
    const o = box.current!.getBoundingClientRect()
    beside.value = { of: n, x: o.right, left: o.left, y: b.top, label: i.label, items: i.more!, keys: keyed }
  }
  press.current = (e) => {
    const k = e.key
    const inside = second.current?.contains(document.activeElement)
    const all = entries(inside ? second.current : box.current)
    const step = (d: number) => { all[(all.indexOf(document.activeElement as HTMLElement) + d + all.length) % all.length]?.focus() }
    if (k === 'Escape' || k === 'Tab') shut()
    else if (k === 'ArrowDown') step(1)
    else if (k === 'ArrowUp') step(-1)
    else if (k === 'ArrowLeft' && inside) { entries(box.current).find((x) => x.getAttribute('aria-expanded') === 'true')?.focus(); beside.value = null }
    else if (k === 'ArrowRight' && !inside && document.activeElement?.hasAttribute('aria-haspopup')) (document.activeElement as HTMLElement).click()
    else if (k === 'Enter' && (e.target as HTMLElement).tagName === 'INPUT') all[0]?.click()
    else return e.stopPropagation()
    e.preventDefault()
    e.stopPropagation()
  }
  const list = (of: MenuEntry[], deep: boolean) => {
    const icons = of.some((i) => typeof i === 'object' && 'icon' in i && i.icon)
    return of.map((i, n) => i === '-' ? <hr key={n} /> : 'title' in i ? <p key={n}>{i.title}</p> : (
      <button key={n} type="button" role={i.checked === undefined ? 'menuitem' : 'menuitemcheckbox'} aria-checked={i.checked} aria-haspopup={i.more ? 'menu' : undefined} aria-expanded={i.more ? s?.of === n && !deep : undefined} disabled={i.off} class={i.bad ? 'bad' : ''} tabIndex={-1}
        onMouseEnter={(e) => {
          const by = e.currentTarget
          // A finger has no place to rest: it presses.
          if (phone.matches) return
          if (!m.search) by.focus({ preventScroll: true })
          if (deep) return clearTimeout(wait.current)
          // A moment, so that going over to the open one past its neighbours doesn't close it.
          clearTimeout(wait.current)
          if (i.more || s) wait.current = window.setTimeout(() => { i.more ? unfold(n, by, i) : (beside.value = null) }, i.more && !s ? 60 : 160)
        }}
        onClick={(e) => { if (i.more) return unfold(n, e.currentTarget, i, !e.detail); if (!i.stay) shut(); i.run?.(); if (i.stay) menu.value = { ...m } }}>
        {i.icon ? <Icon name={i.icon} /> : (icons || i.checked !== undefined) && <Icon name="check" class={i.checked ? '' : 'no'} />}
        <span>{i.label}</span>{i.hint && <kbd>{i.hint}</kbd>}{i.more && <Icon name="chevron-right" class="on" />}
      </button>
    ))
  }
  return (
    <div class="veil" onMouseDown={(e) => e.target === e.currentTarget && shut(false)} onContextMenu={(e) => { e.preventDefault(); shut() }}>
      <div ref={box} class="menu" role="menu">
        {m.search && <input class="find" autocomplete="off" placeholder="Find" aria-label="Find in the menu" value={typed.value} onInput={(e) => (typed.value = e.currentTarget.value)} />}
        <div class="items">
          {list(items, false)}
          {!items.length && <p>Nothing matches.</p>}
        </div>
      </div>
      {s && <div ref={second} class="menu" role="menu">{phone.matches && <button type="button" class="back" onClick={() => (beside.value = null)}><Icon name="chevron-left" />{s.label}</button>}<div class="items">{list(s.items(), true)}</div></div>}
    </div>
  )
}

/** A dialog that keeps focus inside, closes on Escape, and gives focus back. */
export function Dialog({ title, close, children, class: cls = '' }: { title: string; close: () => void; children: ComponentChildren; class?: string }): JSX.Element {
  const ref = useRef<HTMLDialogElement>(null)
  // Before the next key is pressed, not after the next frame.
  useLayoutEffect(() => {
    const d = ref.current!
    d.showModal()
    return () => d.close()
  }, [])
  return (
    <dialog ref={ref} class={cls} aria-label={title} onCancel={(e) => { e.preventDefault(); close() }} onMouseDown={(e) => e.target === ref.current && close()}>
      {children}
    </dialog>
  )
}

export const plural = (n: number, one: string): string => `${n.toLocaleString()} ${one}${n === 1 ? '' : 's'}`
export const short = (n: number): string => (n >= 1e9 ? `${+(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${+(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : n >= 1e3 ? `${+(n / 1e3).toFixed(1)}k` : String(n))
