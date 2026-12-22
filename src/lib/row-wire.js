/**
 * Decoder for the compact `STRW` v1 binary TableRows wire format produced by
 * `src-tauri/src/db/row_wire.rs`.
 *
 * Avoids synchronous full-payload `JSON.parse` spikes when 600 KB windows land
 * during 120 Hz scrolling: metadata JSON is tiny (~300 B) and every scalar cell
 * is unpacked directly from a single `Uint8Array` + `DataView`.
 */

const MAGIC_0 = 0x53 // 'S'
const MAGIC_1 = 0x54 // 'T'
const MAGIC_2 = 0x52 // 'R'
const MAGIC_3 = 0x57 // 'W'
const WIRE_VERSION = 1
const FLAG_UNIFORM_COLS = 1

const TAG_NULL = 0
const TAG_FALSE = 1
const TAG_TRUE = 2
const TAG_I32 = 3
const TAG_F64 = 4
const TAG_STR_SHORT = 5
const TAG_STR_LONG = 6
const TAG_JSON = 7

// Without ignoreBOM a cell that starts with U+FEFF would lose it, and saving the
// row would then write the shortened text back.
const utf8 = new TextDecoder('utf-8', { ignoreBOM: true })

/** Up to this many bytes, building the string by hand beats a TextDecoder call. */
const SHORT_TEXT = 16

/**
 * One text cell. A `TextDecoder.decode` call costs about 1 µs in WebKit however
 * short the text is, and most cells are ids, dates and statuses: for those,
 * appending the characters is about six times faster. Anything that is not
 * plain ASCII goes to the decoder.
 * @param {Uint8Array} bytes @param {number} at @param {number} len
 */
function readText(bytes, at, len) {
  const end = at + len
  if (len <= SHORT_TEXT) {
    let s = ''
    let i = at
    for (; i < end; i++) {
      const c = bytes[i]
      if (c > 127) break
      s += String.fromCharCode(c)
    }
    if (i === end) return s
  }
  return utf8.decode(bytes.subarray(at, end))
}

/**
 * Decode a `STRW` v1 binary buffer (`ArrayBuffer` or `Uint8Array`) into a
 * `TableRows`-shaped object matching `pg_get_table_rows`.
 * @param {ArrayBuffer | Uint8Array} input
 */
export function decodeTableRowsBinary(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input)
  if (bytes.byteLength < 20) throw new Error('STRW payload truncated')
  if (bytes[0] !== MAGIC_0 || bytes[1] !== MAGIC_1 || bytes[2] !== MAGIC_2 || bytes[3] !== MAGIC_3) {
    throw new Error('Invalid STRW magic header')
  }
  if (bytes[4] !== WIRE_VERSION) throw new Error(`Unsupported STRW version ${bytes[4]}`)
  const uniform = (bytes[5] & FLAG_UNIFORM_COLS) !== 0

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const metaLen = view.getUint32(8, true)
  const rowCount = view.getUint32(12, true)
  let pos = 16
  if (pos + metaLen + 4 > bytes.byteLength) throw new Error('STRW metadata truncated')
  const meta = JSON.parse(utf8.decode(bytes.subarray(pos, pos + metaLen)))
  pos += metaLen

  const colCount = view.getUint32(pos, true)
  pos += 4

  const rows = new Array(rowCount)
  for (let r = 0; r < rowCount; r++) {
    let width = colCount
    if (!uniform) {
      width = view.getUint32(pos, true)
      pos += 4
    }
    const row = new Array(width)
    for (let c = 0; c < width; c++) {
      const tag = bytes[pos++]
      switch (tag) {
        case TAG_NULL:
          row[c] = null
          break
        case TAG_FALSE:
          row[c] = false
          break
        case TAG_TRUE:
          row[c] = true
          break
        case TAG_I32:
          row[c] = view.getInt32(pos, true)
          pos += 4
          break
        case TAG_F64:
          row[c] = view.getFloat64(pos, true)
          pos += 8
          break
        case TAG_STR_SHORT: {
          const len = bytes[pos++]
          row[c] = readText(bytes, pos, len)
          pos += len
          break
        }
        case TAG_STR_LONG: {
          const len = view.getUint32(pos, true)
          pos += 4
          row[c] = readText(bytes, pos, len)
          pos += len
          break
        }
        case TAG_JSON: {
          const len = view.getUint32(pos, true)
          pos += 4
          row[c] = JSON.parse(utf8.decode(bytes.subarray(pos, pos + len)))
          pos += len
          break
        }
        default:
          throw new Error(`Unknown STRW cell tag ${tag} at byte ${pos - 1}`)
      }
    }
    rows[r] = row
  }

  return {
    columns: meta.columns ?? [],
    rows,
    total: meta.total ?? 0,
    queryMs: meta.queryMs ?? 0,
    primaryKey: meta.primaryKey ?? [],
    foreignKeys: meta.foreignKeys ?? [],
    sql: meta.sql ?? '',
    ...(meta.previewColumns?.length ? { previewColumns: meta.previewColumns } : {}),
  }
}

/**
 * True when an IPC response looks like a binary `STRW` buffer (Tauri returns
 * `ArrayBuffer` for `tauri::ipc::Response` with raw bytes).
 * @param {unknown} val
 * @returns {val is ArrayBuffer | Uint8Array}
 */
export function isBinaryRowWire(val) {
  if (val instanceof ArrayBuffer) return val.byteLength >= 4
  if (val instanceof Uint8Array) return val.byteLength >= 4
  return false
}
