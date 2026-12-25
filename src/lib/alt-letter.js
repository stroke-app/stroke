/**
 * The letter of an Alt chord. Option on a Mac types another character (Option+J
 * is ∆, Option+E a dead key), so `key` alone never matches there and the
 * physical key says which letter it was.
 * @param {{ key: string, code?: string, altKey: boolean, ctrlKey: boolean, metaKey: boolean, shiftKey?: boolean }} e
 * @returns {string} lower case, or '' when this is no Alt chord with a letter
 */
export function altLetter(e) {
  if (!e.altKey || e.ctrlKey || e.metaKey) return ''
  if (/^[a-z]$/i.test(e.key)) return e.key.toLowerCase()
  return /^Key([A-Z])$/.exec(e.code ?? '')?.[1].toLowerCase() ?? ''
}
