// トンツーレジのサービスワーカー。一度開いたら、電波がなくても遊べるようにする。
// - ページ（index.html）：ネットを先に試し、つながらない・遅いときは保存しておいたものを返す。更新はすぐ届く。
// - 画像などの同じサイトのファイル：保存しておいたものをすぐ返し、裏で新しいものを取って入れ替える。
// - Google Fonts：同じく保存しておいたものを返す（一度表示した文字だけ。なければ端末の文字で表示）。
// - /api/*（ログイン・ランキング）は保存せず、そのままネットに流す。
const CACHE = 'tontsu-v1';
const PRECACHE = [
  '/',
  '/manifest.webmanifest',
  '/assets/img/belt.webp',
  '/assets/img/bg-game.webp',
  '/assets/img/bg-result.webp',
  '/assets/img/bg-title.webp',
  '/assets/img/clerk.webp',
  '/assets/img/fx-combo.webp',
  '/assets/img/fx-correct.webp',
  '/assets/img/fx-miss.webp',
  '/assets/img/icon-192.png',
  '/assets/img/icon-512.png',
  '/assets/img/item-banana.webp',
  '/assets/img/item-bento.webp',
  '/assets/img/item-bread.webp',
  '/assets/img/item-candy.webp',
  '/assets/img/item-eggs.webp',
  '/assets/img/item-karaage.webp',
  '/assets/img/item-melon.webp',
  '/assets/img/item-milk.webp',
  '/assets/img/item-moyashi.webp',
  '/assets/img/paddle-key.webp',
  '/assets/img/straight-key.webp',
  '/assets/img/tray-black-gold.webp',
  '/assets/img/tray-red.webp',
  '/assets/img/tray-white.webp',
  '/assets/img/tray-yellow.webp',
];
const FONT_HOSTS = ['fonts.googleapis.com', 'fonts.gstatic.com'];
const PAGE_TIMEOUT = 3000; // これより遅ければ保存しておいたページを出す

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(PRECACHE.map((u) => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('tontsu-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

async function put(req, res) {
  if (res && (res.ok || res.type === 'opaque')) {
    const c = await caches.open(CACHE);
    await c.put(req, res);
  }
}

// ページはネット優先。つながったら保存し直す
async function page(e) {
  const net = fetch(e.request);
  e.waitUntil(net.then((res) => res.ok && put('/', res.clone())).catch(() => {}));
  const timeout = new Promise((r) => setTimeout(r, PAGE_TIMEOUT));
  const cached = () => caches.match('/');
  try {
    const res = await Promise.race([net, timeout]);
    if (res) return res;
    return (await cached()) || (await net);
  } catch {
    const c = await cached();
    if (c) return c;
    throw new Error('offline');
  }
}

// 保存しておいたものをすぐ返し、裏で取り直す
async function staleWhileRevalidate(e) {
  const net = fetch(e.request);
  e.waitUntil(net.then((res) => put(e.request, res.clone())).catch(() => {}));
  const cached = await caches.match(e.request);
  return cached || net;
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin === location.origin) {
    if (url.pathname.startsWith('/api/')) return;
    if (req.mode === 'navigate') {
      // 旧ページ転送用や検索エンジン確認用のページ以外は、ゲーム本体を返す
      if (url.pathname === '/' || url.pathname === '/index.html') e.respondWith(page(e));
      return;
    }
    e.respondWith(staleWhileRevalidate(e));
    return;
  }
  if (FONT_HOSTS.includes(url.hostname)) e.respondWith(staleWhileRevalidate(e));
});
