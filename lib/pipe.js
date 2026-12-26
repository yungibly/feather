import { types } from 'node:util'

// Chromium's DevTools binary pipe uses CBOR with length-delimited maps and arrays.
// See third_party/inspector_protocol/crdtp/cbor.h in the Chromium source.
export function encode(message) {
  const path = new Set()
  let bytes = Buffer.allocUnsafe(512)
  let offset = 0
  function reserve(n) {
    if (offset + n <= bytes.length) return
    const next = Buffer.allocUnsafe(Math.max(bytes.length * 2, offset + n))
    bytes.copy(next, 0, 0, offset)
    bytes = next
  }
  function header(type, length) {
    if (length < 24) bytes[offset++] = type + length
    else if (length < 256) {
      bytes[offset++] = type + 24
      bytes[offset++] = length
    } else if (length < 65536) {
      bytes[offset++] = type + 25
      offset = bytes.writeUInt16BE(length, offset)
    } else {
      bytes[offset++] = type + 26
      offset = bytes.writeUInt32BE(length, offset)
    }
  }
  function string(s) {
    const utf16 = !s.isWellFormed()
    const size = utf16 ? s.length * 2 : Buffer.byteLength(s)
    reserve(size + 5)
    header(utf16 ? 0x40 : 0x60, size)
    offset += bytes.write(s, offset, size, utf16 ? 'utf16le' : 'utf8')
  }
  function write(x, key, depth) {
    if (x && (typeof x === 'object' || typeof x === 'function')) {
      if (typeof x.toJSON === 'function') x = x.toJSON(String(key ?? ''))
      if (types.isBoxedPrimitive(x)) {
        if (types.isNumberObject(x)) x = Number(x)
        else if (types.isStringObject(x)) x = String(x)
        else if (types.isBooleanObject(x)) x = Boolean.prototype.valueOf.call(x)
        else if (types.isBigIntObject(x)) throw new TypeError('Expected JSON-serializable CDP parameters')
      }
    }
    if (x === undefined || typeof x === 'function' || typeof x === 'symbol') {
      if (typeof key === 'string') return
      x = null
    }
    if (typeof key === 'string') string(key)
    reserve(9)
    if (x === null) bytes[offset++] = 0xf6
    else if (typeof x === 'string') string(x)
    else if (typeof x === 'boolean') bytes[offset++] = x ? 0xf5 : 0xf4
    else if (typeof x === 'number') {
      if (x === (x | 0)) header(x < 0 ? 0x20 : 0, x < 0 ? -1 - x : x)
      else if (!Number.isFinite(x)) bytes[offset++] = 0xf6
      else {
        bytes[offset++] = 0xfb
        offset = bytes.writeDoubleBE(x, offset)
      }
    } else if (typeof x === 'object') {
      if (depth > 300 || path.has(x)) throw new TypeError('Circular or excessively nested CDP request')
      path.add(x)
      const array = Array.isArray(x)
      bytes[offset++] = 0xd8
      bytes[offset++] = 0x18
      bytes[offset++] = 0x5a
      const lengthAt = offset
      offset += 4
      bytes[offset++] = array ? 0x9f : 0xbf
      if (array) {
        for (let i = 0, n = x.length; i < n; i++) write(x[i], i, depth + 1)
      } else {
        for (const k of Object.keys(x)) write(x[k], k, depth + 1)
      }
      reserve(1)
      bytes[offset++] = 0xff
      bytes.writeUInt32BE(offset - lengthAt - 4, lengthAt)
      path.delete(x)
    } else throw new TypeError('Expected JSON-serializable CDP parameters')
  }
  write(message, undefined, 0)
  return bytes.subarray(0, offset)
}

function invalid() { throw new Error('Invalid Chromium binary pipe message') }

export function decode(bytes, wantsBinary) {
  let offset = 0
  const stack = []
  function length(info) {
    if (info < 24) return info
    if (info === 24) return bytes.readUInt8(offset++)
    if (info === 25) { offset += 2; return bytes.readUInt16BE(offset - 2) }
    if (info === 26) { offset += 4; return bytes.readUInt32BE(offset - 4) }
    invalid()
  }
  function container(limit) {
    if (bytes[offset++] !== 0xd8) invalid()
    if (bytes[offset] === 0x18) offset++
    if (bytes[offset++] !== 0x5a) invalid()
    const end = offset + 4 + bytes.readUInt32BE(offset)
    offset += 4
    const marker = bytes[offset++]
    if (end > limit || end <= offset || (marker !== 0xbf && marker !== 0x9f)) invalid()
    const list = marker === 0x9f
    const result = list ? [] : {}
    stack.push({ result, list, end })
    return result
  }
  function scalar() {
    if (offset >= bytes.length) invalid()
    const tag = bytes[offset++]
    if (tag === 0xf4) return false
    if (tag === 0xf5) return true
    if (tag === 0xf6) return null
    if (tag === 0xfb) {
      const value = bytes.readDoubleBE(offset)
      offset += 8
      // Match CDP's JSON values inside objects and arrays. Top-level
      // special numbers arrive separately as unserializableValue strings.
      return Number.isFinite(value) ? value || 0 : null
    }
    if (tag === 0xd6) {
      const next = bytes[offset++]
      if ((next & 0xe0) !== 0x40) invalid()
      const size = length(next & 31)
      offset += size
      if (offset > bytes.length) invalid()
      return wantsBinary?.(root?.id) ? bytes.subarray(offset - size, offset) : bytes.toString('base64', offset - size, offset)
    }
    const size = length(tag & 31)
    if (tag < 32) return size
    if (tag < 64) return -1 - size
    offset += size
    if (offset > bytes.length || tag >= 128 || tag < 96 && size % 2) invalid()
    return bytes.toString(tag < 96 ? 'utf16le' : 'utf8', offset - size, offset)
  }
  // DOM events can contain entire subtrees. Avoid recursion on the JS stack.
  const root = container(bytes.length)
  if (Array.isArray(root)) invalid()
  while (stack.length) {
    const { result, list, end } = stack.at(-1)
    if (offset >= end - 1) {
      if (offset !== end - 1 || bytes[offset++] !== 0xff) invalid()
      stack.pop()
      continue
    }
    const key = list ? undefined : scalar()
    if (!list && typeof key !== 'string') invalid()
    // Match Chromium's JSON nesting limit on command replies. Reject only
    // the offending request, keeping the shared connection alive.
    if (stack.length > 300 && root.id) {
      return { id: root.id, error: { code: -32000,
        message: 'Failed to convert response to JSON: CBOR: stack limit exceeded at position ' + offset } }
    }
    const value = bytes[offset] === 0xd8 ? container(end - 1) : scalar()
    if (list) result.push(value)
    else if (key === '__proto__') Object.defineProperty(result, key, { value, enumerable: true, writable: true, configurable: true })
    else result[key] = value
  }
  if (offset !== bytes.length) invalid()
  return root
}

// Each frame starts with D8 [18] 5A and a four-byte big-endian envelope
// length. Both the header and the payload may span arbitrary pipe reads.
export function frames(receive, error = invalid) {
  let chunks = [], target, used = 0, length = 0
  return data => {
    while (data.length) {
      if (!length) {
        if (used + data.length < 7) {
          chunks.push(data)
          used += data.length
          return
        }
        const header = used ? Buffer.concat([...chunks, data], 7) : data
        const start = header[1] === 0x18 ? 3 : 2
        if (header[0] !== 0xd8 || header[start - 1] !== 0x5a) return error()
        length = start + 4 + header.readUInt32BE(start)
        if (length < start + 6 || length > 0x7fffffff) return error()
        // Fill the final buffer as data arrives. Bound speculative allocation
        // from the header alone. Larger frames are joined after the last read.
        if (length <= 16 * 1024 * 1024 && used + data.length < length) {
          target = Buffer.allocUnsafe(length)
          if (used) header.copy(target, 0, 0, used)
        }
      }
      const remaining = length - used
      if (target) data.copy(target, used, 0, remaining)
      if (data.length < remaining) {
        if (!target) chunks.push(data)
        used += data.length
        return
      }
      const frame = target ?? (used ? Buffer.concat([...chunks, data], length) : data.subarray(0, remaining))
      if (chunks.length) chunks = []
      target = undefined
      length = used = 0
      data = data.subarray(remaining)
      receive(frame)
    }
  }
}
