/** Small pieces every view uses: icons, buttons, menus, a dialog. */
import { signal, type Signal } from '@preact/signals'
import type { ComponentChildren, JSX } from 'preact'
import { useLayoutEffect, useRef } from 'preact/hooks'
import { ICONS, type IconName } from './icons.ts'

export const isMac: boolean = /Mac|iPhone|iPad/.test(navigator.platform)
/** `Mod+K` as this keyboard writes it. */
export const keys = (combo: string): string => combo.replace('Mod', isMac ? '⌘' : 'Ctrl').replace('Shift', isMac ? '⇧' : 'Shift').replace('Alt', isMac ? '⌥' : 'Alt').replaceAll('+', isMac ? '' : '+')

export function Icon({ name, class: cls = '' }: { name: IconName; class?: string }): JSX.Element {
  return <svg class={`i ${cls}`} viewBox="0 0 24 24" aria-hidden="true"><path d={ICONS[name]} /></svg>
}

export function Mark(): JSX.Element {
  return (
    <svg class="mark" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 1.5 21.5 7 12 12.5 2.5 7z" opacity=".95" /><path d="M2.5 7v10.5L12 23V12.5z" opacity=".62" /><path d="M21.5 7v10.5L12 23V12.5z" opacity=".38" />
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
  near.closest('.sk')!.append(sheet)
  return () => sheet.remove()
}

export interface MenuItem {
  label: string
  icon?: IconName
  hint?: string
  run: () => void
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

const typed = signal('')
export function Menu(): JSX.Element | null {
  const m = menu.value
  const box = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const e = box.current
    if (!m || !e) return
    typed.value = ''
    const { width, height } = e.getBoundingClientRect()
    e.style.left = `${Math.max(6, Math.min(m.x, innerWidth - width - 6))}px`
    e.style.top = `${Math.max(6, Math.min(m.up ? m.y - height : m.y, innerHeight - height - 6))}px`
    ;(e.querySelector<HTMLElement>('input') ?? e.querySelector<HTMLElement>('[aria-checked=true]') ?? e.querySelector<HTMLElement>('[role^=menuitem]:not([disabled])'))?.focus({ preventScroll: true })
    // On the window: a menu opened with the mouse may not get the focus, and has to close on Escape anyway.
    const down = (k: KeyboardEvent) => press.current(k)
    addEventListener('keydown', down, true)
    return () => removeEventListener('keydown', down, true)
  }, [m])
  const press = useRef<(e: KeyboardEvent) => void>(() => {})
  if (!m) return null
  const shut = (back = true) => {
    menu.value = null
    if (back) m.from?.focus({ preventScroll: true })
  }
  const q = typed.value.toLowerCase()
  const items = m.items().filter((i) => !q || (typeof i === 'object' && 'label' in i && i.label.toLowerCase().includes(q)))
  const step = (d: number) => {
    const all = [...box.current!.querySelectorAll<HTMLElement>('[role^=menuitem]:not([disabled])')]
    const i = all.indexOf(document.activeElement as HTMLElement)
    all[(i + d + all.length) % all.length]?.focus()
  }
  press.current = (e) => {
    const k = e.key
    if (k === 'Escape' || k === 'Tab') shut()
    else if (k === 'ArrowDown') step(1)
    else if (k === 'ArrowUp') step(-1)
    else if (k === 'Enter' && (e.target as HTMLElement).tagName === 'INPUT') box.current!.querySelector<HTMLElement>('[role^=menuitem]:not([disabled])')?.click()
    else return e.stopPropagation()
    e.preventDefault()
    e.stopPropagation()
  }
  const icons = items.some((i) => typeof i === 'object' && 'icon' in i && i.icon)
  return (
    <div class="veil" onMouseDown={(e) => e.target === e.currentTarget && shut(false)} onContextMenu={(e) => { e.preventDefault(); shut() }}>
      <div ref={box} class="menu" role="menu">
        {m.search && <input class="find" autocomplete="off" placeholder="Find" aria-label="Find in the menu" value={typed.value} onInput={(e) => (typed.value = e.currentTarget.value)} />}
        <div class="items">
          {items.map((i, n) => i === '-' ? <hr key={n} /> : 'title' in i ? <p key={n}>{i.title}</p> : (
            <button key={n} type="button" role={i.checked === undefined ? 'menuitem' : 'menuitemcheckbox'} aria-checked={i.checked} disabled={i.off} class={i.bad ? 'bad' : ''} tabIndex={-1}
              onMouseEnter={(e) => { if (!m.search) e.currentTarget.focus({ preventScroll: true }) }}
              onClick={() => { if (!i.stay) shut(); i.run(); if (i.stay) menu.value = { ...m } }}>
              {i.icon ? <Icon name={i.icon} /> : (icons || i.checked !== undefined) && <Icon name="check" class={i.checked ? '' : 'no'} />}
              <span>{i.label}</span>{i.hint && <kbd>{i.hint}</kbd>}
            </button>
          ))}
          {!items.length && <p>Nothing matches.</p>}
        </div>
      </div>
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
