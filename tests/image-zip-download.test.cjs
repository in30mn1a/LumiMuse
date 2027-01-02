const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveObjectURL } = require('node:buffer');
const JSZip = require('jszip');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');
const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');

registerTsLoader();
const restoreDom = installDomTestEnvironment();

const cache = require('../src/lib/image-blob-cache.ts');
const {
  fetchImagesWithConcurrency,
  downloadImagesAsZip,
} = require('../src/lib/image-zip-download.ts');

test.afterEach(() => {
  cache.__setImageBlobCacheLimitsForTests();
  cache.resetImageBlobCache();
});

test.after(() => {
  restoreDom();
});

test('fetchImagesWithConcurrency batches network fetches at default concurrency of 5', async t => {
  const images = Array.from({ length: 12 }, (_, i) => ({
    url: `/api/files/generated/img-${i}.png`,
  }));

  let inFlight = 0;
  let maxInFlight = 0;
  const batchSizes = [];
  const pendingResolvers = [];

  t.mock.method(global, 'fetch', url => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    return new Promise(resolve => {
      pendingResolvers.push(() => {
        inFlight -= 1;
        resolve(new Response(`body:${url}`, { headers: { 'Content-Type': 'image/png' } }));
      });
    });
  });

  const promise = fetchImagesWithConcurrency(images);

  // Batch 1: 5 requests in flight
  await Promise.resolve();
  batchSizes.push(pendingResolvers.length);
  assert.equal(pendingResolvers.length, 5);
  assert.equal(inFlight, 5);
  while (pendingResolvers.length > 0) pendingResolvers.shift()();

  // Wait for batch 2 to start: 5 requests in flight
  for (let i = 0; i < 10 && pendingResolvers.length < 5; i += 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
  batchSizes.push(pendingResolvers.length);
  assert.equal(pendingResolvers.length, 5);
  while (pendingResolvers.length > 0) pendingResolvers.shift()();

  // Wait for batch 3 to start: remaining 2 requests
  for (let i = 0; i < 10 && pendingResolvers.length < 2; i += 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
  batchSizes.push(pendingResolvers.length);
  assert.equal(pendingResolvers.length, 2);
  while (pendingResolvers.length > 0) pendingResolvers.shift()();

  const results = await promise;
  assert.equal(maxInFlight, 5);
  assert.deepEqual(batchSizes, [5, 5, 2]);
  assert.equal(results.length, 12);
  for (let i = 0; i < images.length; i += 1) {
    assert.equal(results[i].url, images[i].url);
    assert.equal(await results[i].blob.text(), `body:${images[i].url}`);
  }
});

test('fetchImagesWithConcurrency uses peekImageBlob cache hits and fetches only misses', async t => {
  const cachedUrl = '/api/files/generated/cached.png';
  const missedUrl = '/api/files/generated/missed.png';
  const fetchedUrls = [];

  t.mock.method(global, 'fetch', async url => {
    fetchedUrls.push(url);
    return new Response(`net:${url}`, { headers: { 'Content-Type': 'image/png' } });
  });

  // Warm cachedUrl into the real image blob cache
  await cache.warmImageBlob(cachedUrl);
  assert.ok(cache.peekImageBlob(cachedUrl), 'expected cachedUrl to be present in memory blob cache');
  fetchedUrls.length = 0;

  const results = await fetchImagesWithConcurrency([
    { url: cachedUrl },
    { url: missedUrl },
  ]);

  assert.deepEqual(fetchedUrls, [missedUrl]);
  assert.equal(results.length, 2);
  assert.equal(results[0].url, cachedUrl);
  assert.equal(await results[0].blob.text(), `net:${cachedUrl}`);
  assert.equal(results[1].url, missedUrl);
  assert.equal(await results[1].blob.text(), `net:${missedUrl}`);
});

test('fetchImagesWithConcurrency throws Failed to load <url> on non-OK response', async t => {
  const badUrl = '/api/files/generated/missing.png';
  t.mock.method(global, 'fetch', async () => new Response('Not Found', { status: 404 }));

  await assert.rejects(
    () => fetchImagesWithConcurrency([{ url: badUrl }]),
    { message: `Failed to load ${badUrl}` },
  );
});

test('downloadImagesAsZip packages blobs with stripped query names, timestamped prefix, and revokes object URL', async t => {
  const images = [
    { url: '/api/files/generated/alpha.png?v=1&sig=abc' },
    { url: '/api/files/generated/beta.webp?token=xyz' },
  ];

  t.mock.method(global, 'fetch', async url => (
    new Response(`bytes:${url}`, { headers: { 'Content-Type': 'image/png' } })
  ));

  const revokedUrls = [];
  const originalRevoke = URL.revokeObjectURL;
  t.mock.method(URL, 'revokeObjectURL', url => {
    revokedUrls.push(url);
    return originalRevoke.call(URL, url);
  });

  let capturedFilename = null;
  let capturedHref = null;
  let capturedBlob = null;
  let anchorConnectedDuringClick = false;
  t.mock.method(window.HTMLAnchorElement.prototype, 'click', function onClick() {
    capturedFilename = this.download;
    capturedHref = this.href;
    anchorConnectedDuringClick = document.body.contains(this);
    capturedBlob = resolveObjectURL(this.href);
  });

  const count = await downloadImagesAsZip(images, 'lumimuse-Alice');

  assert.equal(count, 2);
  assert.equal(anchorConnectedDuringClick, true);
  assert.equal(document.body.querySelectorAll('a').length, 0, 'temporary anchor must be removed after click');
  assert.deepEqual(revokedUrls, [capturedHref]);
  assert.match(capturedFilename, /^lumimuse-Alice-\d{4}-\d{2}-\d{2}-\d{4}\.zip$/);

  const zip = await JSZip.loadAsync(await capturedBlob.arrayBuffer());
  assert.deepEqual(Object.keys(zip.files).sort(), ['alpha.png', 'beta.webp']);
  assert.equal(await zip.file('alpha.png').async('string'), `bytes:${images[0].url}`);
  assert.equal(await zip.file('beta.webp').async('string'), `bytes:${images[1].url}`);
});

test('downloadImagesAsZip removes anchor and revokes object URL even when click throws', async t => {
  const images = [{ url: '/api/files/generated/fail-click.png' }];
  t.mock.method(global, 'fetch', async url => (
    new Response(`bytes:${url}`, { headers: { 'Content-Type': 'image/png' } })
  ));

  const revokedUrls = [];
  const originalRevoke = URL.revokeObjectURL;
  t.mock.method(URL, 'revokeObjectURL', url => {
    revokedUrls.push(url);
    return originalRevoke.call(URL, url);
  });

  let createdHref = null;
  t.mock.method(window.HTMLAnchorElement.prototype, 'click', function onClick() {
    createdHref = this.href;
    throw new Error('click blocked');
  });

  await assert.rejects(
    () => downloadImagesAsZip(images, 'lumimuse-gallery'),
    { message: 'click blocked' },
  );

  assert.equal(document.body.querySelectorAll('a').length, 0, 'temporary anchor must be removed in finally');
  assert.deepEqual(revokedUrls, [createdHref], 'object URL must be revoked in finally');
});
