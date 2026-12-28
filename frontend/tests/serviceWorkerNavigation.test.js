import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
const shell = (text) => new Response(`<html><div id="root">${text}</div></html>`, { headers: { 'Content-Type': 'text/html' } });
const setup = (network, initial = {}) => {
  const handlers = {};
  const stored = new Map(Object.entries(initial));
  const cache = { match: async (key) => stored.get(key)?.clone(), put: async (key, response) => stored.set(key, response.clone()) };
  vm.runInNewContext(source, {
    self: { location: { origin: 'https://gym.example' }, addEventListener: (name, handler) => { handlers[name] = handler; } },
    URL, Response, setTimeout, clearTimeout, fetch: network, caches: { open: async () => cache }
  });
  return { stored, navigate(path, mode = 'navigate') {
    let response, background;
    handlers.fetch({ request: { url: new URL(path, 'https://gym.example').href, method: 'GET', mode },
      respondWith: (value) => { response = value; }, waitUntil: (value) => { background = value; } });
    return { response, background };
  } };
};

test('a new shell cache refreshes open parent clients without touching admin clients', async () => {
  const handlers = {};
  const navigated = [];
  const parent = { url: 'https://gym.example/parent/notifications', navigate: async (url) => navigated.push(url) };
  const admin = { url: 'https://gym.example/attendance', navigate: async (url) => navigated.push(url) };
  vm.runInNewContext(source, {
    self: {
      location: { origin: 'https://gym.example' },
      addEventListener: (name, handler) => { handlers[name] = handler; },
      clients: { claim: async () => {}, matchAll: async () => [parent, admin] }
    },
    URL, Response, fetch: async () => shell('Current'),
    caches: { keys: async () => ['warriors-shell-v18', 'warriors-shell-v19'], delete: async () => true }
  });
  let lifetime;
  handlers.activate({ waitUntil: (promise) => { lifetime = promise; } });
  await lifetime;
  assert.deepEqual(navigated, [parent.url]);
});

test('APK downloads and QR redirects bypass the app shell and cache entirely', () => {
  const app = setup(() => { throw new Error('Worker must not fetch or replace downloads'); }, {
    '/parent/login?source=parent-pwa': shell('Parent')
  });
  for (const path of ['/downloads/Warriors-Parent-2.0.apk?v=4', '/open-parent', '/open-admin?from=qr',
    '/parent-download/index.html', '/parent-download/download.js', '/ota/android/latest.json',
    '/another-app.apk', 'https://other.example/download']) {
    for (const mode of ['navigate', 'cors']) {
      const result = app.navigate(path, mode);
      assert.equal(result.response, undefined, path);
      assert.equal(result.background, undefined, path);
    }
  }
});

test('admin installs and WebView launchers get the new build on the first navigation', async () => {
  for (const path of ['/admin/login?source=admin-pwa', '/attendance', '/chat', '/', '/login']) {
    let mode;
    const app = setup(async (_, options) => { mode = options.cache; return shell('Latest'); }, {
      '/admin/login?source=admin-pwa': shell('Old'), '/parent/login?source=parent-pwa': shell('Old')
    });
    const result = app.navigate(path);
    assert.match(await (await result.response).text(), /Latest/);
    assert.equal(mode, 'no-store');
    await result.background;
  }
});

test('saved admin interface opens after a bounded wait while the server is still waking', async () => {
  let resolve;
  const app = setup(() => new Promise((done) => { resolve = done; }), {
    '/admin/login?source=admin-pwa': shell('Admin'), '/parent/login?source=parent-pwa': shell('Parent')
  });
  const result = app.navigate('/admin/login');
  assert.match(await (await result.response).text(), /Admin/);
  resolve(new Response('Render is starting', { status: 503 }));
  await result.background;
  assert.match(await app.stored.get('/admin/login?source=admin-pwa').text(), /Admin/);
});

test('even a 200 hosting page is never displayed or cached as the app', async () => {
  const app = setup(async () => new Response('<html>Render loading</html>', { headers: { 'Content-Type': 'text/html' } }));
  const result = app.navigate('/parent');
  const html = await (await result.response).text();
  assert.match(html, /Connecting to the server/);
  assert.doesNotMatch(html, /Render loading/);
  await result.background;
  assert.equal(app.stored.size, 0);
});

test('valid shell refresh stays separate for parent and admin; offline startup keeps branding', async () => {
  const app = setup(async () => shell('New Admin'), { '/parent/login?source=parent-pwa': shell('Parent') });
  const result = app.navigate('/settings');
  await result.background;
  assert.match(await app.stored.get('/admin/login?source=admin-pwa').text(), /New Admin/);
  assert.match(await app.stored.get('/parent/login?source=parent-pwa').text(), /Parent/);
  const offline = setup(async () => { throw new Error('offline'); });
  const retry = offline.navigate('/parent');
  assert.match(await (await retry.response).text(), /Warriors Gymnastics/);
  await retry.background;
});
