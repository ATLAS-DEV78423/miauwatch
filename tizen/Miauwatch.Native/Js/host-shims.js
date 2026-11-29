// Browser APIs the app's modules expect, built on the .NET `host` object (JsHost.HostApi). Runs in
// Jint before the bundle. Async work (fetch, timers) is started in .NET, which calls back into the
// __host* functions below on the JS thread and then runs the promise jobs.
//
// packages/react-native-tizen defines the other callbacks: __hostKey, __hostLayout,
// __hostMeasure and __hostAnimationEnd.
var window = this;
var globalThis = this;
var self = this;

var console = {
  log: function () {
    host.log('log', Array.prototype.slice.call(arguments).map(String).join(' '));
  },
  info: function () {
    host.log('info', Array.prototype.slice.call(arguments).map(String).join(' '));
  },
  warn: function () {
    host.log('warn', Array.prototype.slice.call(arguments).map(String).join(' '));
  },
  error: function () {
    host.log('error', Array.prototype.slice.call(arguments).map(String).join(' '));
  },
  debug: function () {},
};

// --- Timers -----------------------------------------------------------------------------------
var __timers = {};
var __nextTimer = 1;
function __startTimer(callback, ms, repeat, args) {
  var id = __nextTimer++;
  __timers[id] = { callback: callback, repeat: repeat, args: args };
  host.setTimer(id, Math.max(0, ms || 0), repeat);
  return id;
}
function __hostTimer(id) {
  var timer = __timers[id];
  if (!timer) return;
  if (!timer.repeat) delete __timers[id];
  timer.callback.apply(null, timer.args);
}
function setTimeout(callback, ms) {
  return __startTimer(callback, ms, false, Array.prototype.slice.call(arguments, 2));
}
function setInterval(callback, ms) {
  return __startTimer(callback, ms, true, Array.prototype.slice.call(arguments, 2));
}
function clearTimeout(id) {
  if (__timers[id]) {
    delete __timers[id];
    host.clearTimer(id);
  }
}
var clearInterval = clearTimeout;
function queueMicrotask(callback) {
  Promise.resolve().then(callback);
}
function requestAnimationFrame(callback) {
  return setTimeout(function () {
    callback(host.now());
  }, 16);
}
var cancelAnimationFrame = clearTimeout;

// --- localStorage (a JSON file in the app's data folder) ---------------------------------------
var localStorage = {
  getItem: function (key) {
    var value = host.storageGet(String(key));
    return value == null ? null : value;
  },
  setItem: function (key, value) {
    host.storageSet(String(key), String(value));
  },
  removeItem: function (key) {
    host.storageRemove(String(key));
  },
};

// --- URL / URLSearchParams (enough for the backend client and tv-auth) -------------------------
function URLSearchParams(init) {
  this._pairs = [];
  if (typeof init === 'string') {
    var text = init.charAt(0) === '?' ? init.slice(1) : init;
    var parts = text ? text.split('&') : [];
    for (var i = 0; i < parts.length; i++) {
      if (!parts[i]) continue;
      var kv = parts[i].split('=');
      this._pairs.push([
        decodeURIComponent(kv[0].replace(/\+/g, ' ')),
        decodeURIComponent(kv.slice(1).join('=').replace(/\+/g, ' ')),
      ]);
    }
  } else if (init && typeof init === 'object') {
    for (var key in init)
      if (Object.prototype.hasOwnProperty.call(init, key))
        this._pairs.push([key, String(init[key])]);
  }
}
URLSearchParams.prototype.append = function (k, v) {
  this._pairs.push([String(k), String(v)]);
  if (this._update) this._update();
};
URLSearchParams.prototype.set = function (k, v) {
  var name = String(k);
  var value = String(v);
  var found = false;
  this._pairs = this._pairs.filter(function (p) {
    if (p[0] !== name) return true;
    if (found) return false;
    p[1] = value;
    found = true;
    return true;
  });
  if (!found) this._pairs.push([name, value]);
  if (this._update) this._update();
};
URLSearchParams.prototype.get = function (k) {
  k = String(k);
  for (var i = 0; i < this._pairs.length; i++)
    if (this._pairs[i][0] === k) return this._pairs[i][1];
  return null;
};
URLSearchParams.prototype.has = function (k) {
  return this.get(k) !== null;
};
URLSearchParams.prototype.delete = function (k) {
  k = String(k);
  this._pairs = this._pairs.filter(function (p) {
    return p[0] !== k;
  });
  if (this._update) this._update();
};
URLSearchParams.prototype.forEach = function (fn) {
  var self = this;
  this._pairs.forEach(function (p) {
    fn(p[1], p[0], self);
  });
};
URLSearchParams.prototype.toString = function () {
  function encode(value) {
    return encodeURIComponent(value)
      .replace(/[!'()~]/g, function (character) {
        return '%' + character.charCodeAt(0).toString(16).toUpperCase();
      })
      .replace(/%20/g, '+');
  }
  return this._pairs
    .map(function (p) {
      return encode(p[0]) + '=' + encode(p[1]);
    })
    .join('&');
};

var __urlPattern = /^([a-z][a-z0-9+.-]*:)\/\/([^\/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/i;
function URL(input, base) {
  var href = String(input);
  if (!__urlPattern.test(href)) {
    if (base === undefined) throw new TypeError('Invalid URL: ' + href);
    var b = new URL(base);
    if (href.charAt(0) === '/') href = b.protocol + '//' + b.host + href;
    else href = b.protocol + '//' + b.host + b.pathname.replace(/[^\/]*$/, '') + href;
  }
  this.searchParams = new URLSearchParams('');
  var self = this;
  this.searchParams._update = function () {
    var query = self.searchParams.toString();
    self.search = query ? '?' + query : '';
  };
  __parseUrlInto(this, href);
}
// Sets the URL's fields from an absolute href. Refills the existing searchParams in place so
// references to it stay live.
function __parseUrlInto(url, href) {
  var m = __urlPattern.exec(href);
  if (!m) throw new TypeError('Invalid URL: ' + href);
  url.protocol = m[1].toLowerCase();
  url.host = m[2];
  var hostParts = m[2].split(':');
  url.hostname = hostParts[0];
  url.port = hostParts[1] || '';
  url.pathname = m[3] || '/';
  url.search = m[4] && m[4] !== '?' ? m[4] : '';
  url.hash = m[5] || '';
  url.origin = url.protocol + '//' + url.host;
  url.searchParams._pairs = new URLSearchParams(url.search)._pairs;
}
Object.defineProperty(URL.prototype, 'href', {
  get: function () {
    return this.origin + this.pathname + this.search + this.hash;
  },
  set: function (value) {
    __parseUrlInto(this, String(value));
  },
});
URL.prototype.toString = function () {
  return this.href;
};
URL.prototype.toJSON = function () {
  return this.href;
};

// --- Headers / Request / Response / fetch ------------------------------------------------------
function Headers(init) {
  this._map = {};
  if (!init) return;
  if (init instanceof Headers) {
    var self = this;
    init.forEach(function (v, k) {
      self.set(k, v);
    });
  } else if (Array.isArray(init)) {
    for (var i = 0; i < init.length; i++) this.set(init[i][0], init[i][1]);
  } else {
    for (var key in init)
      if (Object.prototype.hasOwnProperty.call(init, key)) this.set(key, init[key]);
  }
}
Headers.prototype.set = function (k, v) {
  this._map[String(k).toLowerCase()] = String(v);
};
Headers.prototype.append = function (k, v) {
  var key = String(k).toLowerCase();
  this._map[key] = this._map[key] ? this._map[key] + ', ' + v : String(v);
};
Headers.prototype.get = function (k) {
  var v = this._map[String(k).toLowerCase()];
  return v === undefined ? null : v;
};
Headers.prototype.has = function (k) {
  return String(k).toLowerCase() in this._map;
};
Headers.prototype.delete = function (k) {
  delete this._map[String(k).toLowerCase()];
};
Headers.prototype.forEach = function (fn) {
  for (var k in this._map) fn(this._map[k], k, this);
};
Headers.prototype.entries = function () {
  var out = [];
  for (var k in this._map) out.push([k, this._map[k]]);
  return out[Symbol.iterator]();
};
Headers.prototype[Symbol.iterator] = Headers.prototype.entries;

function Request(url, init) {
  this.url = String(url);
  this.headers = new Headers(init && init.headers);
}

function Response(body, init) {
  this._body = body == null ? '' : String(body);
  this.status = (init && init.status) || 200;
  this.statusText = (init && init.statusText) || '';
  this.ok = this.status >= 200 && this.status < 300;
  this.headers =
    init && init.headers instanceof Headers ? init.headers : new Headers(init && init.headers);
  this.url = (init && init.url) || '';
}
Response.prototype.text = function () {
  return Promise.resolve(this._body);
};
Response.prototype.json = function () {
  var body = this._body;
  return new Promise(function (resolve) {
    resolve(JSON.parse(body));
  });
};
Response.prototype.clone = function () {
  return new Response(this._body, this);
};

var __fetches = {};
var __nextFetch = 1;
function fetch(input, init) {
  init = init || {};
  var url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  var headers = new Headers(init.headers || (input instanceof Request ? input.headers : undefined));
  var plain = {};
  headers.forEach(function (v, k) {
    plain[k] = v;
  });
  var id = __nextFetch++;
  return new Promise(function (resolve, reject) {
    __fetches[id] = { resolve: resolve, reject: reject, url: url };
    host.fetch(
      id,
      (init.method || 'GET').toUpperCase(),
      url,
      JSON.stringify(plain),
      init.body == null ? null : String(init.body)
    );
  });
}
function __hostFetchDone(id, status, headersJson, body, error) {
  var pending = __fetches[id];
  if (!pending) return;
  delete __fetches[id];
  if (error) {
    pending.reject(new TypeError('Failed to fetch ' + pending.url + ': ' + error));
    return;
  }
  pending.resolve(
    new Response(body, { status: status, headers: JSON.parse(headersJson), url: pending.url })
  );
}

var performance = {
  now: function () {
    return host.now();
  },
};

var location = {
  href: 'file:///index.html',
  origin: 'file://',
  protocol: 'file:',
  pathname: '/index.html',
  search: '',
  hash: '',
};
var navigator = { userAgent: 'Miauwatch Tizen' };
var devicePixelRatio = 1;
var innerWidth = host.screenWidth();
var innerHeight = host.screenHeight();
