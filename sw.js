/* きょうの帳簿：ネットが無くても開けるための Service Worker
   - 同じフォルダの index.html だけを扱う（ほかのリクエストには触らない）
   - キャッシュにあればすぐ返し（cache-first）、裏で新しい版を取りに行って、中身が変わっていればキャッシュを差し替えて画面に知らせる
     （stale-while-revalidate）。記録データは localStorage にあり、ここでは一切扱わない
   - キャッシュできたら画面に「choubo-cached」を送る（設定の「オフラインで使う準備ができました」）
   - 画面の「更新を確認する」からの「choubo-check」で index.html を取り直して比べ、結果を返す（画面は CSP で通信しないため） */
var VERSION = '3.4';
var CACHE_PREFIX = 'kyou-no-choubo-';
var CACHE = CACHE_PREFIX + 'v' + VERSION;
var PAGE = new URL('index.html', self.registration.scope).href;
var ROOT = self.registration.scope;

/* index.html を取れなかったら install を失敗させる（途中で電波が切れても、前の版とそのキャッシュが残り、オフラインで開ける。次に開いたときにやり直す） */
self.addEventListener('install', function(ev){
  ev.waitUntil(
    caches.open(CACHE).then(function(c){
      return fetch(PAGE, { cache: 'no-cache' }).then(function(res){
        if (!res.ok) throw new Error('index.html ' + res.status);
        return c.put(PAGE, res).then(cachedNote);
      });
    }).then(function(){ return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function(ev){
  ev.waitUntil(
    caches.keys().then(function(keys){
      return Promise.all(keys.filter(function(k){ return k.indexOf(CACHE_PREFIX) === 0 && k !== CACHE; }).map(function(k){ return caches.delete(k); }));
    }).then(function(){ return self.clients.claim(); })
  );
});

function isPage(req){
  if (req.method !== 'GET') return false;
  var u = new URL(req.url);
  if (u.origin !== self.location.origin) return false;
  var path = u.origin + u.pathname;
  return path === PAGE || path === ROOT || (req.mode === 'navigate' && path.indexOf(ROOT) === 0 && /\/(index\.html)?$/.test(u.pathname));
}

/* 中身が変わったら、開いている画面へ「新しい版があります」を知らせる。
   開いたばかりの画面はまだ用意できていないことがあるので、少し待って何回か送る */
function notify(clientId){
  var tries = 0;
  function send(){
    tries++;
    return self.clients.matchAll({ type: 'window' }).then(function(list){
      var hit = false;
      list.forEach(function(c){ c.postMessage({ type: 'choubo-updated', version: VERSION }); if (!clientId || c.id === clientId) hit = true; });
      if (!hit && tries < 10) return new Promise(function(r){ setTimeout(r, 500); }).then(send);
    });
  }
  return send();
}

/* キャッシュできた（オフラインで開ける）ことを、まだこの SW の管理下にない画面も含めて知らせる */
function cachedNote(){
  return self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function(list){
    list.forEach(function(c){ c.postMessage({ type: 'choubo-cached', version: VERSION }); });
  }).catch(function(){});
}

/* oldCopy は画面へ返す前に複製しておいたキャッシュの中身（返したあとでは読めないため） */
/* 結果：'updated'（中身が変わった）・'same'（同じ）・'fail'（取れなかった）。初めてキャッシュしたときは 'same' */
function revalidate(cache, oldCopy, clientId){
  return fetch(PAGE, { cache: 'no-cache' }).then(function(res){
    if (!res || !res.ok) return 'fail';
    var copy = res.clone();
    return Promise.all([res.text(), oldCopy ? oldCopy.text() : Promise.resolve(null)]).then(function(t){
      if (t[1] !== null && t[0] === t[1]) return 'same';
      return cache.put(PAGE, copy).then(function(){
        if (t[1] === null) return cachedNote().then(function(){ return 'same'; });
        return notify(clientId).then(function(){ return 'updated'; });
      });
    });
  }).catch(function(){ /* ネットが無いときは何もしない */ return 'fail'; });
}

/* 画面の「更新を確認する」：index.html を取り直して比べ、MessageChannel で結果を返す */
self.addEventListener('message', function(ev){
  var d = ev.data;
  if (!d || d.type !== 'choubo-check') return;
  var port = ev.ports && ev.ports[0];
  var job = caches.open(CACHE).then(function(cache){
    return cache.match(PAGE).then(function(cached){ return revalidate(cache, cached || null, null); });
  }).catch(function(){ return 'fail'; }).then(function(r){
    if (port) port.postMessage({ type: 'choubo-check-result', result: r, version: VERSION });
  });
  if (ev.waitUntil) ev.waitUntil(job);
});

self.addEventListener('fetch', function(ev){
  var req = ev.request;
  if (!isPage(req)) return;
  ev.respondWith(caches.open(CACHE).then(function(cache){
    return cache.match(PAGE).then(function(cached){
      var upd = revalidate(cache, cached ? cached.clone() : null, ev.resultingClientId || ev.clientId);
      ev.waitUntil(upd);
      if (cached) return cached;
      /* まだキャッシュが無い：ネットから取る（取れなければ失敗のまま） */
      return fetch(req).then(function(res){ return res; });
    });
  }));
});
