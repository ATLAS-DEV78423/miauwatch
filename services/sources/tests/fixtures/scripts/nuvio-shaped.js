// A synthetic scraper written the way Nuvio plugins are (ES5 promise chains, a setTimeout fetch
// timeout, manual redirects, cookies it keeps itself, form POSTs, base64 and binary bodies). It
// knows no real site: every host is an example domain served by the test.
var API = 'https://api.example.com/3';
var SITE = 'https://site.example.com';
var UA = 'Mozilla/5.0 (Test) Scraper/1.0';

function fetchWithTimeout(url, options, ms) {
  if (typeof setTimeout !== 'function') return fetch(url, options);
  return new Promise(function (resolve, reject) {
    var done = false;
    var timer = setTimeout(function () {
      if (!done) {
        done = true;
        reject(new Error('Timeout: ' + url));
      }
    }, ms || 5000);
    fetch(url, options).then(
      function (res) {
        if (!done) {
          done = true;
          clearTimeout(timer);
          resolve(res);
        }
      },
      function (err) {
        if (!done) {
          done = true;
          clearTimeout(timer);
          reject(err);
        }
      }
    );
  });
}

function getStreams(tmdbId, mediaType) {
  var cookie = '';
  var title = '';
  var settings = globalThis.SCRAPER_SETTINGS || {};
  return fetchWithTimeout(
    API + '/' + (mediaType === 'tv' ? 'tv' : 'movie') + '/' + tmdbId + '?api_key=k'
  )
    .then(function (res) {
      return res.json();
    })
    .then(function (meta) {
      title = meta.title || meta.name;
      return fetchWithTimeout(SITE + '/go', { headers: { 'User-Agent': UA }, redirect: 'manual' });
    })
    .then(function (res) {
      var seen = res.headers.getSetCookie();
      console.log('redirect', res.status, res.headers.get('location'), 'cookies', seen.length);
      if (settings.expectPrivateSession && seen.length) throw Error('Session cookie exposed');
      if (seen.length) cookie = seen[0].split(';')[0];
      return fetchWithTimeout(SITE + '/api/search', {
        method: 'POST',
        headers: {
          'User-Agent': UA,
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Requested-With': 'XMLHttpRequest',
          Cookie: cookie,
        },
        body: 'q=' + encodeURIComponent(title) + '&lang=' + (settings.lang || 'en'),
      });
    })
    .then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    })
    .then(function (found) {
      var master = atob(found.embed);
      var probe = master.replace(/master\.m3u8$/, 'probe');
      return fetchWithTimeout(probe, { headers: { Range: 'bytes=0-15' } })
        .then(function (res) {
          return res.arrayBuffer();
        })
        .then(function (buf) {
          var bytes = new Uint8Array(buf);
          var label = bytes[0] === 0x47 && bytes[2] === 0xff ? '1080p' : '720p';
          return [
            {
              name: 'Example ' + label,
              title: title + '\n' + label + ' · HLS',
              url: master,
              quality: label,
              type: 'hls',
              headers: { Referer: SITE + '/', 'User-Agent': UA, Cookie: cookie },
              subtitles: [
                { url: master.replace(/master\.m3u8$/, 'en.vtt'), name: 'English', language: 'en' },
              ],
            },
            { name: 'Elsewhere', title: title + ' mirror', url: 'https://other.example.net/v.mp4' },
          ];
        });
    })
    .catch(function (error) {
      console.error('failed', error.message);
      return [];
    });
}

if (typeof module !== 'undefined' && module.exports) module.exports = { getStreams: getStreams };
else globalThis.getStreams = getStreams;
