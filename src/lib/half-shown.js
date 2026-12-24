/**
 * At least half of a row can be seen in the list that scrolls it. The pointer may
 * be on a sliver of a row at the end of a list, and must not make that the one
 * Enter opens: its name is out of sight.
 * @param {HTMLElement} row
 */
export function halfShown(row) {
  let list = row.parentElement
  while (list && !/auto|scroll/.test(getComputedStyle(list).overflowY)) list = list.parentElement
  if (!list) return true
  const r = row.getBoundingClientRect(), l = list.getBoundingClientRect()
  return Math.min(r.bottom, l.bottom) - Math.max(r.top, l.top) >= r.height / 2
}
