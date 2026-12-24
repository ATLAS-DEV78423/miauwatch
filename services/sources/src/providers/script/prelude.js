// Evaluated in every fresh QuickJS context before a script bundle (read by worker.ts; it never
// runs in the service itself). It builds the web-like globals Nuvio scrapers expect (fetch,
// Headers, timers, atob, Buffer, TextDecoder) on top of a message queue the worker drains. Its
// completion value is the worker's private handle: nothing internal is on globalThis, so the
// bundle cannot replace what the worker calls. Bodies cross as Latin-1 strings (one char per
// byte); text is decoded here so arrayBuffer() stays exact.
(() => {
  'use strict';
  const parse = JSON.parse,
    stringify = JSON.stringify,
    now = Date.now;
  const P = Promise,
    O = Object,
    A = Array;
  const fromCharCode = String.fromCharCode;
  const MAX_TIMERS = 1000,
    MAX_LOG_LINES = 50,
    MAX_LOG_LENGTH = 300;

  // ---- bytes and text
  function utf8Encode(text) {
    text = String(text);
    const out = [];
    for (let i = 0; i < text.length; i++) {
      let c = text.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
        const d = text.charCodeAt(i + 1);
        if (d >= 0xdc00 && d <= 0xdfff) {
          c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
          i++;
        } else c = 0xfffd;
      } else if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd;
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
      else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
      else
        out.push(
          0xf0 | (c >> 18),
          0x80 | ((c >> 12) & 63),
          0x80 | ((c >> 6) & 63),
          0x80 | (c & 63)
        );
    }
    return new Uint8Array(out);
  }
  function utf8Decode(bytes) {
    let out = '',
      chunk = [];
    const flush = () => {
      out += fromCharCode.apply(null, chunk);
      chunk = [];
    };
    for (let i = 0; i < bytes.length; ) {
      const b = bytes[i];
      let c = 0xfffd,
        n = 1;
      if (b < 0x80) c = b;
      else if (b >= 0xc2 && b < 0xe0 && (bytes[i + 1] & 0xc0) === 0x80) {
        c = ((b & 31) << 6) | (bytes[i + 1] & 63);
        n = 2;
      } else if (
        b >= 0xe0 &&
        b < 0xf0 &&
        (bytes[i + 1] & 0xc0) === 0x80 &&
        (bytes[i + 2] & 0xc0) === 0x80
      ) {
        c = ((b & 15) << 12) | ((bytes[i + 1] & 63) << 6) | (bytes[i + 2] & 63);
        n = 3;
        if (c < 0x800 || (c >= 0xd800 && c <= 0xdfff)) c = 0xfffd;
      } else if (
        b >= 0xf0 &&
        b < 0xf5 &&
        (bytes[i + 1] & 0xc0) === 0x80 &&
        (bytes[i + 2] & 0xc0) === 0x80 &&
        (bytes[i + 3] & 0xc0) === 0x80
      ) {
        c =
          ((b & 7) << 18) |
          ((bytes[i + 1] & 63) << 12) |
          ((bytes[i + 2] & 63) << 6) |
          (bytes[i + 3] & 63);
        n = 4;
        if (c < 0x10000 || c > 0x10ffff) c = 0xfffd;
      }
      if (c > 0xffff) {
        c -= 0x10000;
        chunk.push(0xd800 + (c >> 10), 0xdc00 + (c & 1023));
      } else chunk.push(c);
      if (chunk.length > 8000) flush();
      i += n;
    }
    flush();
    return out;
  }
  function latin1ToBytes(text) {
    const bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i) & 255;
    return bytes;
  }
  // Windows-1252's 0x80–0x9F, which the Encoding Standard also uses for latin1 and ascii labels.
  const WINDOWS_1252 = [
    0x20ac, 0x81, 0x201a, 0x192, 0x201e, 0x2026, 0x2020, 0x2021, 0x2c6, 0x2030, 0x160, 0x2039,
    0x152, 0x8d, 0x17d, 0x8f, 0x90, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x2dc,
    0x2122, 0x161, 0x203a, 0x153, 0x9d, 0x17e, 0x178,
  ];
  function windows1252Decode(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length; i += 8000) {
      const chunk = A.from(bytes.subarray(i, i + 8000), byte =>
        byte >= 0x80 && byte <= 0x9f ? WINDOWS_1252[byte - 0x80] : byte
      );
      out += fromCharCode.apply(null, chunk);
    }
    return out;
  }
  function bytesToLatin1(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length; i += 8000)
      out += fromCharCode.apply(null, bytes.subarray(i, i + 8000));
    return out;
  }
  function toBytes(value) {
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value))
      return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return null;
  }
  const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  function btoa(text) {
    text = String(text);
    let out = '';
    for (let i = 0; i < text.length; i += 3) {
      const a = text.charCodeAt(i),
        b = text.charCodeAt(i + 1),
        c = text.charCodeAt(i + 2);
      if (a > 255 || b > 255 || c > 255) throw new Error('btoa: character out of Latin-1 range');
      const n = (a << 16) | ((b || 0) << 8) | (c || 0);
      out +=
        B64[n >> 18] +
        B64[(n >> 12) & 63] +
        (i + 1 < text.length ? B64[(n >> 6) & 63] : '=') +
        (i + 2 < text.length ? B64[n & 63] : '=');
    }
    return out;
  }
  function atob(text) {
    text = String(text)
      .replace(/[\t\n\f\r ]+/g, '')
      .replace(/-/g, '+')
      .replace(/_/g, '/');
    if (text.length % 4 === 0) text = text.replace(/==?$/, '');
    if (text.length % 4 === 1 || /[^A-Za-z0-9+/]/.test(text))
      throw new Error('atob: invalid base64');
    let out = '',
      bits = 0,
      buffer = 0;
    for (let i = 0; i < text.length; i++) {
      buffer = (buffer << 6) | B64.indexOf(text[i]);
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        out += fromCharCode((buffer >> bits) & 255);
      }
    }
    return out;
  }

  class TextEncoder {
    get encoding() {
      return 'utf-8';
    }
    encode(text) {
      return utf8Encode(text === undefined ? '' : text);
    }
  }
  class TextDecoder {
    constructor(label) {
      const name = String(label || 'utf-8').toLowerCase();
      if (/^(utf-?8|unicode-1-1-utf-8)$/.test(name)) this.kind = 'utf-8';
      else if (/^(latin1|iso-8859-1|ascii|us-ascii|windows-1252)$/.test(name)) this.kind = 'latin1';
      else throw new RangeError('Unsupported encoding ' + label);
    }
    get encoding() {
      return this.kind === 'utf-8' ? 'utf-8' : 'windows-1252';
    }
    decode(input) {
      if (input === undefined) return '';
      const bytes = toBytes(input);
      if (!bytes) throw new TypeError('TextDecoder.decode needs a buffer');
      let start = 0;
      if (this.kind === 'utf-8' && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
        start = 3;
      const view = start ? bytes.subarray(start) : bytes;
      return this.kind === 'utf-8' ? utf8Decode(view) : windows1252Decode(view);
    }
  }

  class Buffer extends Uint8Array {
    static from(value, encoding) {
      if (typeof value === 'string') {
        const e = String(encoding || 'utf8').toLowerCase();
        let bytes;
        if (e === 'base64' || e === 'base64url') bytes = latin1ToBytes(atob(value));
        else if (e === 'hex') {
          bytes = new Uint8Array(value.length >> 1);
          for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(value.substr(i * 2, 2), 16);
        } else if (e === 'binary' || e === 'latin1' || e === 'ascii') bytes = latin1ToBytes(value);
        else bytes = utf8Encode(value);
        return Buffer.wrap(bytes);
      }
      const bytes = toBytes(value);
      if (bytes) return Buffer.wrap(new Uint8Array(bytes));
      if (A.isArray(value)) return Buffer.wrap(new Uint8Array(value));
      throw new TypeError('Unsupported Buffer.from input');
    }
    static wrap(bytes) {
      const out = new Buffer(bytes.length);
      out.set(bytes);
      return out;
    }
    static alloc(size, fill) {
      const out = new Buffer(size);
      if (fill) out.fill(fill);
      return out;
    }
    static isBuffer(value) {
      return value instanceof Buffer;
    }
    static byteLength(value, encoding) {
      return typeof value === 'string' ? Buffer.from(value, encoding).length : value.byteLength;
    }
    static concat(list, total) {
      const size = total === undefined ? list.reduce((n, b) => n + b.length, 0) : total;
      const out = new Buffer(size);
      let offset = 0;
      for (const item of list) {
        if (offset >= size) break;
        out.set(item.subarray(0, size - offset), offset);
        offset += item.length;
      }
      return out;
    }
    toString(encoding, start, end) {
      const view = this.subarray(start || 0, end === undefined ? this.length : end);
      const e = String(encoding || 'utf8').toLowerCase();
      if (e === 'base64') return btoa(bytesToLatin1(view));
      if (e === 'base64url')
        return btoa(bytesToLatin1(view)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      if (e === 'hex') {
        let out = '';
        for (let i = 0; i < view.length; i++)
          out += (view[i] < 16 ? '0' : '') + view[i].toString(16);
        return out;
      }
      if (e === 'binary' || e === 'latin1' || e === 'ascii') return bytesToLatin1(view);
      return utf8Decode(view);
    }
    slice(start, end) {
      return Buffer.wrap(this.subarray(start, end));
    }
    readUInt8(offset) {
      return this[offset];
    }
    readUInt16BE(offset) {
      return (this[offset] << 8) | this[offset + 1];
    }
    readUInt32BE(offset) {
      return (
        ((this[offset] << 24) >>> 0) +
        ((this[offset + 1] << 16) | (this[offset + 2] << 8) | this[offset + 3])
      );
    }
    readInt32BE(offset) {
      return (
        (this[offset] << 24) | (this[offset + 1] << 16) | (this[offset + 2] << 8) | this[offset + 3]
      );
    }
  }

  // ---- console: kept for the provider test output
  const logs = [];
  function log(level) {
    return function () {
      if (logs.length >= MAX_LOG_LINES) return;
      let line = '';
      for (let i = 0; i < arguments.length; i++) {
        const v = arguments[i];
        let part;
        try {
          part = typeof v === 'string' ? v : v instanceof Error ? v.message : stringify(v);
        } catch {
          part = String(v);
        }
        line += (i ? ' ' : '') + part;
        if (line.length > MAX_LOG_LENGTH) break;
      }
      logs.push((level === 'log' ? '' : level + ': ') + line.slice(0, MAX_LOG_LENGTH));
    };
  }
  const console = {
    log: log('log'),
    info: log('info'),
    debug: log('debug'),
    warn: log('warn'),
    error: log('error'),
    trace: log('trace'),
  };

  // ---- timers, driven by the worker's clock
  const timers = new Map();
  let timerSeq = 0;
  function addTimer(fn, ms, args, every) {
    if (typeof fn !== 'function') throw new TypeError('Timer callback must be a function');
    if (timers.size >= MAX_TIMERS) throw new Error('Too many timers');
    const id = ++timerSeq;
    const delay = Math.max(0, Number(ms) || 0);
    timers.set(id, { at: now() + delay, fn, args, every: every ? Math.max(1, delay) : 0 });
    return id;
  }
  const setTimeout = (fn, ms, ...args) => addTimer(fn, ms, args, false);
  const setInterval = (fn, ms, ...args) => addTimer(fn, ms, args, true);
  const clearTimeout = id => {
    timers.delete(id);
  };
  const setImmediate = (fn, ...args) => addTimer(fn, 0, args, false);
  function tick() {
    for (let i = 0; i < 100; i++) {
      let next = null,
        nextId = 0;
      timers.forEach((t, id) => {
        if (t.at <= now() && (!next || t.at < next.at)) {
          next = t;
          nextId = id;
        }
      });
      if (!next) return;
      if (next.every) next.at = now() + next.every;
      else timers.delete(nextId);
      try {
        next.fn.apply(undefined, next.args);
      } catch (e) {
        console.error('timer: ' + (e && e.message));
      }
    }
  }
  function nextTimer() {
    let at = -1;
    timers.forEach(t => {
      if (at < 0 || t.at < at) at = t.at;
    });
    return at < 0 ? -1 : Math.max(0, at - now());
  }

  // ---- fetch
  function headerName(name) {
    name = String(name).toLowerCase();
    if (!/^[!#$%&'*+.^_\x60|~0-9a-z-]+$/.test(name))
      throw new TypeError('Invalid header name ' + name);
    return name;
  }
  class Headers {
    constructor(init) {
      this._map = new Map();
      this._cookies = [];
      if (!init) return;
      if (init instanceof Headers) init.forEach((v, k) => this.append(k, v));
      else if (A.isArray(init) || typeof init[Symbol.iterator] === 'function') {
        for (const [k, v] of init) this.append(k, v);
      } else for (const k of O.keys(init)) this.append(k, init[k]);
    }
    append(name, value) {
      const key = headerName(name);
      value = String(value).trim();
      if (key === 'set-cookie') this._cookies.push(value);
      this._map.set(key, this._map.has(key) ? this._map.get(key) + ', ' + value : value);
    }
    set(name, value) {
      const key = headerName(name);
      if (key === 'set-cookie') this._cookies = [String(value)];
      this._map.set(key, String(value).trim());
    }
    get(name) {
      const key = String(name).toLowerCase();
      return this._map.has(key) ? this._map.get(key) : null;
    }
    has(name) {
      return this._map.has(String(name).toLowerCase());
    }
    delete(name) {
      const key = String(name).toLowerCase();
      if (key === 'set-cookie') this._cookies = [];
      this._map.delete(key);
    }
    getSetCookie() {
      return this._cookies.slice();
    }
    forEach(fn, self) {
      for (const [k, v] of this.entries()) fn.call(self, v, k, this);
    }
    *entries() {
      yield* A.from(this._map.entries()).sort((a, b) => (a[0] < b[0] ? -1 : 1));
    }
    *keys() {
      for (const [k] of this.entries()) yield k;
    }
    *values() {
      for (const [, v] of this.entries()) yield v;
    }
    [Symbol.iterator]() {
      return this.entries();
    }
    toJSON() {
      const out = {};
      for (const [k, v] of this.entries()) out[k] = v;
      return out;
    }
  }
  class Response {
    constructor(body, init) {
      init = init || {};
      const bytes = body == null ? new Uint8Array(0) : toBytes(body);
      this._bytes = bytes;
      this._text = bytes ? null : String(body);
      this.status = init.status === undefined ? 200 : init.status;
      this.statusText = init.statusText || '';
      this.headers = init.headers instanceof Headers ? init.headers : new Headers(init.headers);
      this.url = init.url || '';
      this.redirected = !!init.redirected;
      this.type = 'basic';
      this.bodyUsed = false;
    }
    get ok() {
      return this.status >= 200 && this.status < 300;
    }
    text() {
      this.bodyUsed = true;
      if (this._text === null) {
        // As fetch does: a UTF-8 byte order mark is not part of the text.
        const b = this._bytes;
        const bom = b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf;
        this._text = utf8Decode(bom ? b.subarray(3) : b);
      }
      return P.resolve(this._text);
    }
    json() {
      return this.text().then(parse);
    }
    _raw() {
      if (this._bytes === null) this._bytes = utf8Encode(this._text);
      return this._bytes;
    }
    arrayBuffer() {
      this.bodyUsed = true;
      const b = this._raw();
      return P.resolve(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
    }
    bytes() {
      this.bodyUsed = true;
      return P.resolve(new Uint8Array(this._raw()));
    }
    blob() {
      return P.reject(new TypeError('Blob is not available in this runtime'));
    }
    clone() {
      const copy = new Response(null, {
        status: this.status,
        statusText: this.statusText,
        headers: new Headers(this.headers),
        url: this.url,
        redirected: this.redirected,
      });
      copy._bytes = this._bytes;
      copy._text = this._text;
      return copy;
    }
  }
  let requestSeq = 0;
  const outbox = [];
  const waiting = new Map();
  function fetch(input, init) {
    return new P((resolve, reject) => {
      init = init || {};
      const url =
        typeof input === 'string'
          ? input
          : input && typeof input.url === 'string'
            ? input.url
            : String(input);
      const method = String(init.method || 'GET').toUpperCase();
      const headers = new Headers(init.headers).toJSON();
      let body = null,
        binary = false;
      if (init.body != null && method !== 'GET' && method !== 'HEAD') {
        const bytes = toBytes(init.body);
        if (bytes) {
          body = bytesToLatin1(bytes);
          binary = true;
        } else body = String(init.body);
      }
      const redirect =
        init.redirect === 'manual' || init.redirect === 'error' ? init.redirect : 'follow';
      const id = ++requestSeq;
      waiting.set(id, { resolve, reject, url, method });
      outbox.push({ id, url, method, headers, body, binary, redirect });
    });
  }
  function reply(json) {
    const r = parse(json);
    const task = waiting.get(r.id);
    if (!task) return;
    waiting.delete(r.id);
    if (r.error) return task.reject(new TypeError('fetch failed: ' + r.error));
    const headers = new Headers(r.headers);
    for (const cookie of r.cookies || []) headers.append('set-cookie', cookie);
    const response = new Response(r.binary === null ? r.text : latin1ToBytes(r.binary), {
      status: r.status,
      statusText: r.statusText,
      headers,
      url: r.url,
      redirected: r.redirected,
    });
    task.resolve(response);
  }

  // ---- module shell and entry point
  const module = { exports: {} };
  let outcome = null;
  // The plain helper the first script runtime offered next to fetch; kept for bundles written to it.
  const http = {
    request: async (url, init) => {
      const r = await fetch(url, init);
      const headers = {};
      r.headers.forEach((value, name) => {
        headers[name] = value;
      });
      return { status: r.status, headers, text: await r.text() };
    },
  };
  const globals = {
    fetch,
    http,
    Headers,
    Response,
    TextEncoder,
    TextDecoder,
    Buffer,
    atob,
    btoa,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval: clearTimeout,
    setImmediate,
    clearImmediate: clearTimeout,
    queueMicrotask: fn => {
      P.resolve().then(fn);
    },
    module,
    exports: module.exports,
    require: name => {
      throw new Error('Module ' + name + ' is not available in this runtime');
    },
  };
  for (const key of O.keys(globals))
    O.defineProperty(globalThis, key, {
      value: globals[key],
      writable: true,
      configurable: true,
      enumerable: false,
    });
  globalThis.global = globalThis;
  globalThis.self = globalThis;
  globalThis.window = undefined;

  return {
    settings(json) {
      globalThis.SCRAPER_SETTINGS = parse(json);
    },
    start(argsJson, test) {
      const run =
        module.exports && typeof module.exports.getStreams === 'function'
          ? module.exports.getStreams
          : typeof globalThis.getStreams === 'function'
            ? globalThis.getStreams
            : null;
      if (!run) throw new Error('The script does not export getStreams');
      if (test) {
        outcome = { streams: [] };
        return;
      }
      P.resolve()
        .then(() => run.apply(undefined, parse(argsJson)))
        .then(
          streams => {
            outcome = { streams: A.isArray(streams) ? streams : [] };
          },
          error => {
            outcome = { error: String((error && error.message) || error).slice(0, 300) };
          }
        );
    },
    state() {
      let done = outcome;
      if (done && done.streams) {
        try {
          done = { streams: stringify(done.streams) };
        } catch {
          done = { error: 'getStreams returned values that are not JSON' };
        }
      }
      return stringify({
        outcome: done,
        requests: outbox.splice(0, outbox.length),
        pending: waiting.size,
        nextTimer: nextTimer(),
      });
    },
    reply,
    tick,
    logs() {
      return stringify(logs);
    },
  };
})();
