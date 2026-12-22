const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const { createCanvas, loadImage } = require('@napi-rs/canvas');
const source = fs.readFileSync(path.join(__dirname, '../artwork-fetcher.user.js'), 'utf8');
const fixture = name => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const googleQueryCount = 5;

function findButton(root, label) {
  return [...root.querySelectorAll('button')].find(button => button.textContent === label || button.title === label);
}

function environment(t, html = '', url = 'https://www.themoviedb.org/movie/990000001-example-movie-four') {
  const dom = new JSDOM(html, { url, runScripts: 'outside-only' });
  const w = dom.window, stored = new Map(), objectURLs = new Map();
  t.after(() => w.close());
  w.module = { exports: {} };
  w.GM_getValue = (key, fallback) => stored.has(key) ? stored.get(key) : fallback;
  w.GM_setValue = (key, value) => stored.set(key, value);
  w.GM_deleteValue = key => stored.delete(key);
  w.GM_listValues = () => [...stored.keys()];
  const tabs = [], listeners = new Map();
  w.GM_addValueChangeListener = (key, callback) => { listeners.set(key, callback); return key; };
  w.GM_removeValueChangeListener = key => assert.ok(listeners.delete(key), 'remove each listener once');
  w.GM_openInTab = (url, options) => {
    const tab = { url, options, closed: false, close() { this.closed = true; } };
    tabs.push(tab);
    return tab;
  };
  let nextURL = 0;
  w.URL.createObjectURL = blob => { const key = 'blob:test-' + nextURL++; objectURLs.set(key, blob); return key; };
  w.URL.revokeObjectURL = key => objectURLs.delete(key);
  w.eval(source);
  return { w, api: w.module.exports, stored, objectURLs, tabs, listeners, doc: html => new w.DOMParser().parseFromString(html, 'text/html') };
}

function helperPage(t, html, job, pageURL = job.url) {
  const id = '11111111-1111-4111-8111-111111111111', key = 'tmdb-artwork-job:' + id;
  const env = environment(t, html, pageURL + '#tmdb-artwork=' + id);
  env.stored.set(key, { ...job, id, state: 'waiting', expires: Date.now() + 60000 });
  return { ...env, key };
}

test('detect movie/series pages and galleries; exclude seasons, episodes and unrelated routes', t => {
  const { api, doc } = environment(t);
  for (const [file, route, title, type] of [
    ['movie-poster-page.html', '/movie/990000001-example-movie-four', 'Example Movie Four', 'movie'],
    ['tv-poster-page.html', '/tv/990000002-example-show/images/posters', 'Example Show', 'tv'],
  ]) {
    const target = api.targetFromPage(doc(fixture(file)), 'https://www.themoviedb.org' + route);
    assert.equal(target.title, title); assert.equal(target.year, '2026'); assert.equal(target.type, type);
  }
  for (const route of ['/tv/990000002/season/1', '/tv/990000002/season/1/episode/2', '/movie/1/edit', '/movie/popular']) {
    assert.equal(api.targetFromPage(doc(fixture('tv-poster-page.html')), 'https://www.themoviedb.org' + route), null);
  }
});

test('regions, title matching, year differences, and provider deduplication', t => {
  const { api } = environment(t);
  assert.deepEqual(Array.from(api.regions('us, gb US;pl')), ['US', 'GB', 'PL']);
  assert.throws(() => api.regions('USA'), /country codes/);
  const data = JSON.parse(fixture('justwatch.json'));
  const target = { title: 'Fixture: A Movie', year: '2017', type: 'movie' };
  const results = api.searchResults([{ country: 'GB', data }, { country: 'US', data }], target);
  assert.equal(results[0].title, target.title);
  assert.equal(results[0].year, 2016);
  assert.equal(results[0].sources.length, 1);
  assert.deepEqual(Array.from(results[0].sources[0].countries), ['GB', 'US']);
  assert.equal(results[0].sources[0].provider, 'Apple TV');
  assert.equal(api.provider('https://amazon.com.evil.test/image'), null);
  assert.equal(api.provider('http://www.amazon.com/title'), null);
  const gti = 'amzn1.dv.gti.00000000-0000-4000-8000-000000000001';
  assert.equal(api.canonicalProvider('https://watch.amazon.com/detail?gti=' + gti), 'https://www.amazon.com/gp/video/detail/' + gti);
  const shows = api.searchResults([{ country: 'GB', data }], { ...target, type: 'tv' });
  assert.ok(shows.length > 0); assert.ok(shows.every(item => item.type === 'SHOW'));
  const offers = [{ presentationType: 'DVD', standardWebURL: 'https://www.amazon.com/dp/DISC' },
    { presentationType: 'HD', standardWebURL: 'https://watch.amazon.com/detail?gti=' + gti },
    { presentationType: 'HD', standardWebURL: 'https://tv.apple.com/us' }];
  const streaming = api.searchResults([{ country: 'US', data: { data: { searchTitles: { edges: [
    { node: { id: 'show1', objectType: 'SHOW', content: { title: 'Example Series Two', originalReleaseYear: 2015 }, offers } },
  ] } } } }], { type: 'tv', title: 'Example Series Two' });
  assert.equal(streaming[0].sources.length, 1); assert.match(streaming[0].sources[0].url, /gp\/video\/detail\/amzn1/);
});

test('Amazon uses current-title hero and packshot, never recommendations', t => {
  const { api, doc } = environment(t);
  const page = doc(fixture('amazon.html'));
  const hero = api.amazonArtwork(page, 'backdrop'); const poster = api.amazonArtwork(page, 'poster');
  assert.equal(hero.length, 1); assert.equal(poster.length, 1);
  assert.match(hero[0].url, /fixture-background/); assert.match(poster[0].url, /fixture-poster/);
  assert.match(hero[0].variants[1], /\._SX4096_FMavif_PQ100_\.jpg$/);
  const fallback = api.amazonArtwork(doc('<div data-automation-id="hero-background"><img src="https://m.media-amazon.com/images/S/pv-target-images/test._SX1080_FMjpg_.jpg" alt="Hero"></div><img src="https://m.media-amazon.com/WRONG.jpg">'), 'backdrop');
  assert.equal(fallback.length, 1); assert.match(fallback[0].variants[0], /test\.jpg$/);
  assert.equal(api.amazonVariants('https://m.media-amazon.com/test.png')[0], 'https://m.media-amazon.com/test.png');
});

test('Apple selects the main title artwork and resolves native dimensions', t => {
  const { api, doc } = environment(t);
  const url = 'https://tv.apple.com/gb/movie/fixture---a-movie/umc.cmc.fixturemovieone';
  const hero = api.appleArtwork(doc(fixture('apple.html')), 'backdrop', url);
  const poster = api.appleArtwork(doc(fixture('apple.html')), 'poster', url);
  assert.equal(hero.length, 1); assert.match(hero[0].url, /1920x1080\.jpg$/);
  assert.equal(poster.length, 1); assert.match(poster[0].url, /2000x3000\.jpg$/);
  assert.equal(api.appleArtwork(doc(fixture('apple.html')), 'poster', url + '-wrong').length, 0);
});

test('Apple title selection tolerates trailing slashes without selecting another title', t => {
  const { api, doc } = environment(t);
  const page = doc(fixture('apple.html'));
  const script = page.querySelector('#serialized-server-data');
  const data = JSON.parse(script.textContent);
  const canonical = new URL(data.data[0].data.canonicalURL);
  const titleURL = canonical.origin + canonical.pathname;

  for (const canonicalSuffix of ['', '/']) {
    data.data[0].data.canonicalURL = titleURL + canonicalSuffix;
    script.textContent = JSON.stringify(data);
    for (const requestedSuffix of ['', '/']) {
      const url = titleURL + requestedSuffix;
      assert.equal(api.appleArtwork(page, 'poster', url).length, 1);
      assert.equal(api.providerMetadata(page, url).title, 'Fixture - A Movie');
    }
    assert.equal(api.appleArtwork(page, 'poster', titleURL + '-wrong/').length, 0);
    assert.throws(() => api.providerMetadata(page, titleURL + '-wrong/'), /unavailable/);
  }
});

function appleCatalogPage() {
  const html = fixture('apple.html');
  const data = JSON.parse(html.match(/<script[^>]*>(.*)<\/script>/s)[1]);
  data.data.unshift({ data: { configureParams: { sfh: 143444, locale: 'en-GB', caller: 'web', v: '100', pfm: 'web' },
    configuration: { utskProps: { utsk: 'fixture-anonymous-catalog-config' } } } });
  return `<script id="serialized-server-data" type="application/json">${JSON.stringify(data)}</script>`;
}

const appleCatalogPageURL = 'https://tv.apple.com/gb/movie/fixture---a-movie/umc.cmc.fixturemovieone';

test('Apple catalog selects the title cover poster rather than tall hero artwork or recommendations', async t => {
  const { api, doc, w } = environment(t);
  const page = doc(appleCatalogPage()), signal = new w.AbortController().signal;
  const assets = await api.fetchApplePoster(page, appleCatalogPageURL + '/', async (url, options) => {
    const u = new URL(url);
    assert.equal(u.origin, 'https://uts-api.itunes.apple.com');
    assert.equal(u.pathname, '/uts/v3/movies/umc.cmc.fixturemovieone');
    assert.equal(u.searchParams.get('sf'), '143444'); assert.equal(u.searchParams.get('locale'), 'en-GB');
    assert.equal(u.searchParams.get('utsk'), 'fixture-anonymous-catalog-config');
    assert.equal(options.signal, signal); assert.equal(options.anonymous, true);
    return fixture('apple-catalog.json');
  }, signal);
  assert.equal(assets.length, 1); assert.equal(assets[0].title, 'Fixture - A Movie');
  assert.match(assets[0].url, /fixture-cover\/ticket.fixture.jpg\/1400x2100CA.TVA23C01.jpg$/);
  assert.equal(assets[0].orientation, 'portrait'); assert.equal(assets[0].variants[0], assets[0].url);
  assert.equal(api.appleCatalogURL(page, appleCatalogPageURL + '-wrong'), null);
  const script = page.querySelector('script'); script.textContent = script.textContent.replaceAll('/movie/', '/show/');
  assert.match(api.appleCatalogURL(page, appleCatalogPageURL.replace('/movie/', '/show/')), /\/uts\/v3\/shows\//);
});

test('Apple catalog rejects mismatched titles, missing posters and unsafe or landscape images', async t => {
  const { api, doc, w } = environment(t);
  const data = JSON.parse(fixture('apple-catalog.json'));
  data.data.content.id = 'umc.cmc.wrongtitle';
  assert.throws(() => api.appleCatalogPoster(data, appleCatalogPageURL), /different title/);
  data.data.content.id = 'umc.cmc.fixturemovieone';
  const poster = data.data.content.images.posterArt;
  delete data.data.content.images.posterArt;
  assert.throws(() => api.appleCatalogPoster(data, appleCatalogPageURL), /no cover poster/);
  data.data.content.images.posterArt = { ...poster, height: 800 };
  assert.throws(() => api.appleCatalogPoster(data, appleCatalogPageURL), /no cover poster/);
  data.data.content.images.posterArt = { ...poster, url: 'https://attacker.test/image.jpg' };
  assert.throws(() => api.appleCatalogPoster(data, appleCatalogPageURL), /unsupported poster URL/);
  const signal = new w.AbortController().signal;
  await assert.rejects(api.fetchApplePoster(doc(appleCatalogPage()), appleCatalogPageURL, async () => { throw new Error('HTTP 503'); }, signal), /HTTP 503/);
  const controller = new w.AbortController();
  await assert.rejects(api.fetchApplePoster(doc(appleCatalogPage()), appleCatalogPageURL, async () => {
    controller.abort(); return fixture('apple-catalog.json');
  }, controller.signal), /Cancelled/);
  const legacy = await api.fetchApplePoster(doc(fixture('apple.html')), appleCatalogPageURL, async () => { assert.fail('Legacy page has no catalog configuration'); }, signal);
  assert.match(legacy[0].url, /fixture-poster\/2000x3000.jpg$/);
});

test('Apple provider records cache cover posters and preserve background fetching even if the catalog fails', async t => {
  const { app, w, api } = mockApp(t);
  const calls = [], signal = new w.AbortController().signal;
  const source = api.manualSource(appleCatalogPageURL);
  // Records saved by previous versions contain the tall hero, so they must be refreshed.
  app.cache.set('provider:' + source.url, { artwork: { poster: [{ url: 'wrong-tall-hero' }] } });
  app.cross = async url => { calls.push(url); return url === source.url ? appleCatalogPage() : fixture('apple-catalog.json'); };
  const record = await app.providerRecord(source, signal);
  assert.match(record.artwork.poster[0].url, /fixture-cover/);
  assert.match(record.artwork.backdrop[0].url, /fixture-background\/1920x1080.jpg$/);
  await app.providerRecord(source, signal); assert.equal(calls.length, 2);
  app.cache.clear();
  app.cross = async url => { if (url !== source.url) throw new Error('HTTP 503'); return appleCatalogPage(); };
  const failed = await app.providerRecord(source, signal);
  assert.equal(failed.artwork.poster, undefined); assert.match(failed.errors.poster, /HTTP 503/);
  assert.equal(failed.artwork.backdrop.length, 1);
});

test('Apple source-tab helper sends the catalog cover poster without catalog configuration or uploading', async t => {
  const { api, w, stored, key } = helperPage(t, appleCatalogPage(), { url: appleCatalogPageURL, kind: 'poster' });
  const calls = [];
  w.GM_xmlhttpRequest = options => {
    calls.push(options);
    options.onload({ status: 200, responseText: fixture('apple-catalog.json') });
    return { abort() {} };
  };
  api.helper(); w.document.body.lastElementChild.shadowRoot.querySelector('button').click(); await tick();
  assert.equal(calls.length, 1); assert.equal(calls[0].method, 'GET'); assert.equal(calls[0].anonymous, true);
  assert.match(calls[0].url, /\/uts\/v3\/movies\/umc.cmc.fixturemovieone\?/);
  const result = stored.get(key);
  assert.equal(result.state, 'ready'); assert.match(result.assets[0].url, /fixture-cover/);
  assert.doesNotMatch(JSON.stringify(result), /fixture-anonymous-catalog-config|utsk/);
});

const kanopyURL = 'https://www.kanopy.com/en/product/justwatch-990000003';

test('Kanopy unwraps native images and selects only the requested title and artwork kind', t => {
  const { api } = environment(t);
  const url = kanopyURL + '?utm_source=justwatch';
  const data = JSON.parse(fixture('kanopy.json'));
  assert.equal(api.provider(url), 'Kanopy');
  assert.equal(api.kanopyAPI(url), 'https://www.kanopy.com/kapi/videos/alias/justwatch-990000003?webshopId=9');
  for (const [kind, hash] of [['backdrop', '11111111-0000'], ['poster', '22222222-0000']]) {
    const assets = api.kanopyArtwork(data, kind, url);
    assert.equal(assets.length, 1); assert.equal(assets[0].title, 'Example Journey');
    assert.match(assets[0].url, new RegExp('^https://static-assets.kanopy.com/video-images/' + hash));
    assert.equal(assets[0].variants.length, 1); assert.doesNotMatch(assets[0].url, /width=|height=|cdn-cgi/);
  }
  assert.throws(() => api.kanopyArtwork(data, 'poster', url.replace('990000003', '99999999')), /matching title/);
  data.video.images.posters = { large: 'https://attacker.test/untrusted.jpeg' };
  assert.throws(() => api.kanopyArtwork(data, 'poster', url), /no poster artwork/);
  const node = { id: 'kanopy1', objectType: 'MOVIE', content: { title: 'Example Journey', originalReleaseYear: 2024 },
    offers: [{ presentationType: 'HD', standardWebURL: url }] };
  const titles = api.searchResults([{ country: 'US', data: { data: { searchTitles: { edges: [{ node }] } } } }], { type: 'movie', title: 'Example Journey' });
  assert.equal(titles[0].sources[0].provider, 'Kanopy');
});

const disneyURL = 'https://www.disneyplus.com/browse/entity-00000000-0000-4000-8000-000000000201';

test('Disney+ recognizes entity and legacy title links in pasted URLs, JustWatch and Google', t => {
  const { api, doc } = environment(t);
  const direct = api.manualSource(disneyURL + '?utm_source=justwatch#tracking');
  assert.equal(direct.provider, 'Disney+'); assert.equal(direct.generic, undefined); assert.equal(direct.url, disneyURL);
  assert.equal(api.provider(disneyURL.replace('www.disneyplus.com', 'disneyplus.com')), 'Disney+');
  assert.equal(api.provider(disneyURL.replace('www.disneyplus.com', 'disneyplus.com.evil.test')), null);
  for (const path of ['/browse', '/browse/entity-invalid', '/login', '/browse/entity-00000000-0000-4000-8000-000000000201/extra']) {
    assert.equal(api.manualSource('https://www.disneyplus.com' + path).generic, true);
  }
  const movie = 'https://www.disneyplus.com/movies/a-movie/ABC123';
  const show = 'https://www.disneyplus.com/en-gb/series/a-show/XYZ789';
  assert.equal(api.manualSource(movie).provider, 'Disney+'); assert.equal(api.manualSource(show).generic, undefined);
  const node = { id: 'disney1', objectType: 'SHOW', content: { title: 'Example Series', originalReleaseYear: 2026 },
    offers: [{ presentationType: 'HD', standardWebURL: disneyURL + '?utm_source=justwatch' }] };
  const results = api.searchResults([{ country: 'US', data: { data: { searchTitles: { edges: [{ node }] } } } }], { type: 'tv' });
  assert.equal(results[0].sources[0].url, disneyURL); assert.equal(results[0].sources[0].provider, 'Disney+');
  const google = doc(`<a href="${disneyURL}"><h3>Example Series | Watch Full Episodes | Disney+</h3></a>
    <a href="${disneyURL.replace('/browse/', '/en-gb/browse/')}"><h3>Duplicate</h3></a>
    <a href="${movie}"><h3>A Movie | Disney+</h3></a><a href="${show}"><h3>A Show | Disney+</h3></a>`);
  const titles = api.googleResults(google, 'tv');
  assert.equal(titles.length, 2); assert.equal(titles[0].title, 'Example Series');
  assert.equal(api.googleResults(google, 'movie').length, 2);
  assert.equal(new URL(api.googleQueries('Example Series')[2]).searchParams.get('q'), 'Example Series disney plus');
});

test('Disney+ extracts native current-title artwork and metadata without logos, episodes or recommendations', t => {
  const { api, doc } = environment(t); const page = doc(fixture('disney.html'));
  const background = api.extract(page, disneyURL, 'backdrop'); const poster = api.extract(page, disneyURL, 'poster');
  assert.equal(background.length, 1); assert.equal(poster.length, 1);
  assert.match(background[0].url, /11111111-0000-4000-8000-000000000202/);
  assert.match(poster[0].url, /22222222-0000-4000-8000-000000000203/);
  assert.doesNotMatch(poster[0].url, /aspectRatio|width=|max=/);
  assert.equal(poster[0].variants.length, 1); assert.equal(poster[0].orientation, 'portrait');
  assert.equal(background[0].orientation, 'landscape'); assert.equal(poster[0].title, 'Example Series');
  const metadata = api.providerMetadata(page, disneyURL + '/');
  assert.equal(metadata.title, 'Example Series'); assert.equal(metadata.year, '2026'); assert.equal(metadata.type, 'TV series');
  const wrong = disneyURL.replace('00000000', 'ffffffff');
  assert.throws(() => api.extract(page, wrong, 'poster'), /No title artwork/);
  assert.throws(() => api.providerMetadata(page, wrong), /unavailable/);
  assert.equal(api.disneyArtwork(doc('<p>Sign in</p>'), 'poster', disneyURL).length, 0);
  const script = page.querySelector('#__NEXT_DATA__'); const data = JSON.parse(script.textContent);
  const blocks = data.props.pageProps.stitchDocument.mainContent;
  const social = blocks.find(b => b._type === 'Metadata').metaTags.find(tag => tag.property === 'twitter:image');
  social.content = 'https://disney.images.edge.bamgrid.com.evil.test/ripcut-delivery/v2/variant/disney/test/compose';
  script.textContent = JSON.stringify(data);
  assert.equal(api.disneyArtwork(page, 'poster', disneyURL).length, 0);
  social.content = 'https://m.media-amazon.com/wrong.jpg'; script.textContent = JSON.stringify(data);
  assert.equal(api.disneyArtwork(page, 'poster', disneyURL).length, 0);
});

const netflixURL = 'https://www.netflix.com/de-en/title/990000004';
const netflixCDN = 'https://occ-0-1.1.nflxso.net/dnm/api/v6/images/';

test('Netflix recognizes localized title links and groups duplicate JustWatch and Google results', t => {
  const { api, doc } = environment(t);
  const direct = api.manualSource(netflixURL + '?source=tracking#share');
  assert.equal(direct.provider, 'Netflix'); assert.equal(direct.url, netflixURL);
  assert.equal(api.manualSource('https://netflix.com/pl/title/990000004/').provider, 'Netflix');
  assert.equal(api.provider(netflixURL.replace('netflix.com', 'netflix.com.evil.test')), null);
  for (const path of ['/browse', '/watch/990000004', '/title/invalid', '/title/990000004/extra']) {
    assert.equal(api.manualSource('https://www.netflix.com' + path).generic, true);
  }
  const data = JSON.parse(fixture('justwatch.json'));
  const [movie] = api.searchResults([{ country: 'GB', data }], { type: 'movie', title: 'Fixture Drama' });
  const offers = movie.sources.filter(source => source.provider === 'Netflix');
  assert.equal(offers.length, 1); assert.equal(offers[0].url, 'https://www.netflix.com/title/990000004');
  const google = doc(`<a href="${netflixURL}"><h3>Watch Example | Netflix Official Site</h3></a>
    <a href="${offers[0].url}">Duplicate</a><a href="${netflixURL.replace('/title/', '/watch/')}">Playback</a>`);
  const titles = api.googleResults(google, 'movie');
  assert.equal(titles.length, 1); assert.equal(titles[0].title, 'Example');
  assert.equal(new URL(api.googleQueries('Example')[3]).searchParams.get('q'), 'Example netflix');
});

test('Netflix prefers the full billboard, preserves its signed URL and excludes other titles', t => {
  const { api, doc } = environment(t); const page = doc(fixture('netflix.html'));
  const url = netflixURL.replace('/de-en/', '/');
  const assets = api.extract(page, url, 'backdrop');
  assert.equal(assets.length, 1); assert.equal(assets[0].orientation, 'landscape');
  assert.equal(assets[0].url, netflixCDN + 'full.jpg?r=abc');
  assert.deepEqual({ ...api.providerMetadata(page, url) }, { title: 'Fixture Drama', year: '2005', type: 'Movie' });
  assert.throws(() => api.extract(page, url, 'poster'), /Netflix has no poster/);
  page.querySelector('script[type="application/ld+json"]').textContent = '{"@type":"Movie","name":"Unrelated Movie"}';
  assert.throws(() => api.extract(page, url + '1', 'backdrop'), /No title artwork/);
  assert.throws(() => api.providerMetadata(page, url + '1'), /unavailable/);
  page.querySelector('meta[property="og:url"]').remove();
  assert.throws(() => api.extract(page, url + '1', 'backdrop'), /No title artwork/);
  assert.throws(() => api.providerMetadata(page, url + '1'), /unavailable/);
});

test('partial Netflix responses keep the matching video and billboard', t => {
  const { api, doc } = environment(t);
  const page = doc(fixture('netflix.html').replace('"query":', '"missing":null,"query":')
    .replace('"nodes":[', '"nodes":[null,').replace('"videos":[', '"videos":[null,'));
  assert.equal(api.extract(page, netflixURL, 'backdrop')[0].url, netflixCDN + 'full.jpg?r=abc');
  assert.equal(api.providerMetadata(page, netflixURL).year, '2005');
});

test('Netflix accepts a title portrait and avoids treating a later season year as the premiere', async t => {
  const { api, doc, w } = environment(t);
  const page = doc(fixture('netflix.html').replace('"type":"Movie"', '"type":"Show"').replace('"similarVideos":', `
    "seasons":{"edges":[{},{}]},
    "boxshot600":{"width":600,"height":840,"url":"${netflixCDN}poster.jpg"},
    "similarVideos":`));
  const metadata = api.providerMetadata(page, netflixURL);
  assert.equal(metadata.type, 'TV series'); assert.equal(metadata.year, '');
  const [poster] = api.extract(page, netflixURL, 'poster');
  assert.equal(poster.url, netflixCDN + 'poster.jpg'); assert.equal(poster.orientation, 'portrait');
  w.Image = class { async decode() { this.naturalWidth = 1920; this.naturalHeight = 1080; } };
  const app = new api.App({}, { cross: async () => new w.Blob(['image']) });
  await assert.rejects(app.prepare(poster, {}, app.newRequest()), /requested orientation/);
});

test('Netflix falls back to matching public artwork and rejects untrusted or unrelated images', t => {
  const { api, doc, w } = environment(t);
  const page = doc(fixture('netflix.html').replace('"small":', '"missing":'));
  assert.equal(api.extract(page, netflixURL, 'backdrop')[0].url, netflixCDN + 'cropped.jpg');
  page.querySelector('script:not([type])').textContent = 'netflix.reactContext = {models: window.executed = true};';
  assert.equal(api.extract(page, netflixURL, 'backdrop')[0].url, netflixCDN + 'social.jpg?r=abc');
  assert.equal(w.executed, undefined);
  for (const url of [netflixCDN.replace('https:', 'http:'), netflixCDN.replace('.net/', '.net.evil.test/'),
    'https://m.media-amazon.com/', 'https://occ-0-1.1.nflxso.net/other/']) {
    page.querySelector('meta[property="og:image"]').content = url + 'wrong.jpg';
    assert.throws(() => api.extract(page, netflixURL, 'backdrop'), /No title artwork/);
  }
  assert.throws(() => api.extract(doc('<p>Sign in</p>'), netflixURL, 'backdrop'), /No title artwork/);
});

const hboId = '00000000-0000-4000-8000-000000000501';
const hboURL = 'https://www.hbomax.com/de/en/show/' + hboId;
const hboCDN = 'https://beam-images.warnermediacdn.com/BEAM_LWM_DELIVERABLES/' + hboId + '/';

test('HBO Max resolves localized, season and JustWatch episode links to the public series page', t => {
  const { api, doc } = environment(t);
  const episode = hboURL + '/s1/e1-the-crossing/00000000-0000-4000-8000-000000000503';
  const movie = 'https://www.hbomax.com/movie/00000000-0000-4000-8000-000000000504';
  for (const url of [hboURL + '/?ref=test#share', hboURL + '/s2', episode]) {
    const source = api.manualSource(url);
    assert.equal(source.provider, 'HBO Max'); assert.equal(source.url, hboURL);
  }
  assert.equal(api.manualSource(movie.replace('www.', 'play.') + '?utm_source=test').url, movie);
  for (const url of [hboURL.replace('.com', '.com.evil.test'), hboURL + '/other', hboURL.slice(0, -1),
    'https://play.hbomax.com/video/watch/' + hboId, 'https://www.hbomax.com/shows']) {
    assert.equal(api.manualSource(url).generic, true);
  }
  const data = JSON.parse(fixture('justwatch.json'));
  const node = data.data.searchTitles.edges.find(edge => edge.node.objectType === 'SHOW').node;
  node.offers = [{ standardWebURL: episode }, { preAffiliatedStandardWebURL: hboURL }];
  const [result] = api.searchResults([{ country: 'DE', data }], { type: 'tv', title: node.content.title });
  assert.equal(result.sources.length, 1); assert.equal(result.sources[0].url, hboURL);
  const google = doc(`<a href="${hboURL}"><h3>Watch Example Ferry | HBO Max</h3></a>
    <a href="${hboURL.replace('/de/en/', '/')}">Duplicate</a><a href="${movie}">Watch Example Film | HBO Max</a>`);
  assert.deepEqual(Array.from(api.googleResults(google, 'tv'), item => item.title), ['Example Ferry']);
  assert.deepEqual(Array.from(api.googleResults(google, 'movie'), item => item.title), ['Example Film']);
  assert.ok(api.googleQueries('Example').some(url => new URL(url).searchParams.get('q') === 'Example hbo max'));
});

test('JustWatch keeps an alternate HBO Max title link when the first link is playback only', t => {
  const { api } = environment(t);
  const movie = 'https://www.hbomax.com/movie/' + hboId;
  const node = { id: 'fixture-film', objectType: 'MOVIE', content: { title: 'The Example Lighthouse' },
    offers: [{ standardWebURL: 'https://play.hbomax.com/video/watch/00000000-0000-4000-8000-000000000505',
      preAffiliatedStandardWebURL: movie + '?ref=test' }] };
  const data = { data: { searchTitles: { edges: [{ node }] } } };
  const [result] = api.searchResults([{ country: 'US', data }], { type: 'movie', title: node.content.title });
  assert.deepEqual(Array.from(result.sources, source => source.url), [movie]);
});

test('HBO Max reads the matching title, native 16:9 background and portrait without episode artwork', t => {
  const { api, doc } = environment(t);
  const page = doc(fixture('hbomax.html')), url = hboURL.replace('/de/en/', '/');
  const metadata = { title: 'The Night Ferry to Example Island', year: '2019', type: 'TV series' };
  assert.deepEqual({ ...api.providerMetadata(page, url) }, metadata);
  for (const [kind, file, orientation] of [['poster', 'poster.jpg', 'portrait'], ['backdrop', 'scene', 'landscape']]) {
    const assets = api.extract(page, url, kind);
    assert.equal(assets.length, 1); assert.equal(assets[0].title, metadata.title);
    assert.equal(assets[0].url, hboCDN + file + '?host=images.example.test&partner=beamcom');
    assert.equal(assets[0].orientation, orientation);
  }
  const movieURL = url.replace('/show/', '/movie/');
  const script = page.querySelector('#__NEXT_DATA__'), data = JSON.parse(script.textContent);
  const props = data.props.pageProps;
  props.canonicalURL = movieURL; props.contentType = 'movie';
  delete props.mappedData.idref23.images.default;
  delete props.mappedData.idref23.images['poster-with-logo'];
  script.textContent = JSON.stringify(data);
  assert.equal(api.providerMetadata(page, movieURL).type, 'Movie');
  assert.equal(api.extract(page, movieURL, 'backdrop')[0].url, hboCDN + 'centered.jpg');
  assert.throws(() => api.extract(page, movieURL, 'poster'), /No title artwork/);
});

test('HBO Max rejects wrong titles, unrelated images, untrusted CDN URLs and landscape posters', async t => {
  const { api, doc, w } = environment(t);
  const html = fixture('hbomax.html'), wrong = hboId.replace(/1$/, '2');
  for (const page of [doc('<p>Sign in</p>'), doc(html.replace(hboId, wrong)),
    doc(html.replace('"hbomaxId":"' + hboId, '"hbomaxId":"' + wrong))]) {
    assert.throws(() => api.extract(page, hboURL, 'poster'), /No title artwork/);
    assert.throws(() => api.providerMetadata(page, hboURL), /unavailable/);
  }
  for (const base of [hboCDN.replace(hboId, wrong), hboCDN.replace('https:', 'http:'),
    hboCDN.replace('.com/', '.com.evil.test/'), hboCDN.replace('BEAM_LWM_DELIVERABLES', 'other'), 'https://m.media-amazon.com/']) {
    const page = doc(html.replace(hboCDN + 'poster', base + 'poster'));
    assert.throws(() => api.extract(page, hboURL, 'poster'), /No title artwork/);
  }
  const [poster] = api.extract(doc(html), hboURL, 'poster');
  w.Image = class { async decode() { this.naturalWidth = 1920; this.naturalHeight = 1080; } };
  const app = new api.App({}, { cross: async () => new w.Blob(['image']) });
  await assert.rejects(app.prepare(poster, {}, app.newRequest()), /requested orientation/);
});

test('direct URLs preserve provider handlers and accept arbitrary web sources', t => {
  const { api, doc } = environment(t);
  const prime = api.manualSource(' https://www.primevideo.com/-/de/detail/TESTMOVIE000000000000000001, ');
  assert.equal(prime.url, 'https://www.primevideo.com/-/de/detail/TESTMOVIE000000000000000001');
  const url = 'https://tv.apple.com/us/movie/example-i-love-you/umc.cmc.fixturemovietwo';
  assert.equal(api.manualSource(url).provider, 'Apple TV');
  const assets = api.appleArtwork(doc(fixture('apple-unavailable.html')), 'backdrop', url);
  assert.equal(assets.length, 1); assert.equal(assets[0].title, 'Example, I Love You');
  assert.match(assets[0].url, /1920x1080\.jpg$/);
  const config = api.uploadConfig(doc(fixture('movie-poster.html')), 'poster', { type: 'movie' });
  assert.equal(api.cropPlan(400, 574, config).valid, false);
  for (const bad of ['javascript:alert(1)', 'file:///tmp/test.jpg', 'data:image/png;base64,AA', 'https://user:password@tv.apple.com/us/movie/test/umc.cmc.123']) {
    assert.throws(() => api.manualSource(bad));
  }
  const urlWithYear = api.streamingURL('Example, I Love You', { type: 'movie', year: '2025' });
  assert.equal(new URL(urlWithYear).searchParams.get('q'), 'Example, I Love You 2025 online');
  assert.equal(api.manualSource('https://example.test/image?size=large&signature=abc,').url, 'https://example.test/image?size=large&signature=abc,');
  assert.equal(api.manualSource('https://tv.apple.com/us/search?term=test').generic, true);
  assert.equal(api.manualSource('https://watch.amazon.com/detail?gti=amzn1.dv.gti.abc-123').url, 'https://www.amazon.com/gp/video/detail/amzn1.dv.gti.abc-123');
  assert.equal(api.manualSource('https://www.kanopy.com/en/product/justwatch-990000003,').provider, 'Kanopy');
});

test('TMDB upload forms provide crop limits via JSON criteria or legacy attributes', t => {
  const { api, doc } = environment(t);
  for (const [name, type, kind] of [
    ['movie-poster', 'movie', 'poster'], ['tv-poster', 'tv', 'poster'], ['tv-backdrop', 'tv', 'backdrop'],
  ]) {
    const c = api.uploadConfig(doc(fixture(name + '.html')), kind, { type });
    assert.equal(c.token, 'fixture-token');
    assert.equal(c.mediaType, type === 'tv' ? 'TvSeries' : 'Movie');
    assert.deepEqual([c.ratioWidth, c.ratioHeight, c.minWidth, c.minHeight, c.maxWidth, c.maxHeight],
      kind === 'poster' ? [2, 3, 500, 750, 2000, 3000] : [16, 9, 1280, 720, 3840, 2160]);
  }
});

test('rejects unexpected TMDB forms and malformed or incomplete crop settings', t => {
  const { api, doc } = environment(t);
  assert.throws(() => api.uploadConfig(doc('<p>Sign in</p>'), 'poster', { type: 'movie' }), /Sign in/);
  assert.throws(() => api.uploadConfig(doc(fixture('tv-poster.html')), 'poster', { type: 'movie' }), /unexpected/);
  const incomplete = doc(fixture('movie-poster.html'));
  incomplete.querySelector('.image_cropper').removeAttribute('data-aspect-ratio');
  assert.throws(() => api.uploadConfig(incomplete, 'poster', { type: 'movie' }), /missing required settings/);
  const form = doc(fixture('tv-poster.html'));
  const settings = form.querySelector('.image_cropper').dataset;
  const criteria = JSON.parse(settings.criteria);
  settings.criteria = '{';
  assert.throws(() => api.uploadConfig(form, 'poster', { type: 'tv' }), /invalid crop criteria/);
  for (const change of [{ aspect_ratio: 2 }, { aspect_ratio: '2/3/4' }, { min_crop_width: 0 }, { max_crop_height: undefined }]) {
    settings.criteria = JSON.stringify({ ...criteria, ...change });
    assert.throws(() => api.uploadConfig(form, 'poster', { type: 'tv' }), /missing required settings/);
  }
});

test('center cropping respects maximum size, exact ratio and no upscaling', t => {
  const { api, doc } = environment(t);
  const c = api.uploadConfig(doc(fixture('tv-backdrop.html')), 'backdrop', { type: 'tv' });
  const p = api.cropPlan(4096, 2304, c);
  assert.equal(p.width, 3840); assert.equal(p.height, 2160); assert.equal(p.valid, true);
  const square = api.cropPlan(2000, 2000, c);
  assert.equal(square.x, 0); assert.equal(square.y, 437.5); assert.equal(square.width / square.height, 16 / 9);
  const small = api.cropPlan(640, 480, c);
  assert.equal(small.valid, false); assert.equal(small.width, 640);
  const reduced = api.cropPlan(4096, 2304, c, { scale: 10, x: -40, y: 5000 });
  assert.deepEqual([reduced.x, reduced.y, reduced.cropWidth, reduced.cropHeight], [0, 1584, 1280, 720]);
  assert.equal(reduced.width, 1280); assert.equal(reduced.height, 720);
  const enlarged = api.cropPlan(1920, 1080, c, { scale: 240 });
  assert.equal(enlarged.cropWidth, 1920); assert.equal(enlarged.width, 1920);
});

test('multipart uses a JPEG file and the captured field names; response parses safely', t => {
  const { api, w, doc } = environment(t);
  const c = api.uploadConfig(doc(fixture('movie-poster.html')), 'poster', { type: 'movie' });
  const form = api.multipart(new w.Blob(['jpeg'], { type: 'image/jpeg' }), 'poster.jpg', c);
  assert.equal(form.get('upload_files').name, 'poster.jpg');
  assert.equal(form.get('upload_files').type, 'image/jpeg');
  assert.equal(form.get('media_type'), 'Movie'); assert.equal(form.get('authenticity_token'), 'fixture-token');
  assert.equal(form.get('crop_area'), ''); assert.equal(form.get('translate'), 'false');
  const result = api.uploadResult(JSON.parse(fixture('upload-response.json')));
  assert.equal(result.id, '6aa570adad664af83832f79d'); assert.equal(result.processing, true);
  assert.throws(() => api.uploadResult({ success: false, message: 'Duplicate image' }), /Duplicate/);
  assert.equal(api.uploadResult({ success: true, html: '<script>bad()</script>' }).id, null);
  assert.match(api.filename({ title: 'A / Title: Ünicode', year: '2020' }, 'poster'), /^\d+_a-title-ünicode-2020_poster\.jpg$/);
});

function mockApp(t, customRequest) {
  const env = environment(t, fixture('movie-poster-page.html'));
  const { api, w } = env; const calls = [];
  const request = async (url, options = {}) => {
    calls.push({ url, ...options });
    if (customRequest) { const custom = await customRequest(url, options); if (custom !== undefined) return custom; }
    if (url.endsWith('/backdrops/upload')) return fixture('tv-backdrop.html').replace('TvSeries', 'Movie');
    if (url.endsWith('/posters/upload')) return fixture('movie-poster.html');
    if (url === '/image') return JSON.parse(fixture('upload-response.json'));
    return { success: true };
  };
  const target = api.targetFromPage(w.document, w.location.href);
  const app = new api.App(target, { request, waf: async () => {}, cross: async () => fixture('justwatch.json') });
  const posterConfig = api.uploadConfig(env.doc(fixture('movie-poster.html')), 'poster', target);
  app.prepare = async (asset, config = posterConfig) => ({
    blob: new w.Blob(['jpeg'], { type: 'image/jpeg' }), crop: api.cropPlan(2000, 3000, config),
    original: new w.Blob(['source'], { type: 'image/avif' }), sourceURL: asset.url, sourceWidth: 2000, sourceHeight: 3000,
  });
  t.after(() => app.cleanup());
  const search = t.mock.method(app, 'search', () => {});
  app.open();
  search.mock.restore();
  return { ...env, app, calls, posterConfig };
}

async function addPreview(env) {
  const { app, posterConfig, w } = env;
  const card = w.document.createElement('div'); app.results.append(card);
  await app.addAssets([{ title: 'Test image', url: 'https://m.media-amazon.com/test.jpg', variants: [] }], {}, card, posterConfig, app.controller.signal);
  return findButton(card, 'Upload this image');
}

test('Save original keeps the chosen source bytes and format separate from the preview JPEG', async t => {
  const env = mockApp(t);
  const { app, calls, objectURLs } = env;
  const prepared = await app.prepare({ url: 'https://example.test/variant.jpg' });
  app.prepare = async () => prepared;
  await addPreview(env);
  const original = app.results.querySelector('.save-original');
  const jpeg = app.results.querySelector('.save-jpeg');
  assert.equal(original.download, jpeg.download.replace(/\.jpg$/, '_original.avif'));
  assert.equal(objectURLs.get(original.href), prepared.original);
  assert.equal(objectURLs.get(jpeg.href), prepared.blob);
  assert.equal(jpeg.href, app.results.querySelector('img').src);
  const actions = app.results.querySelector('.artwork-actions');
  assert.deepEqual([...actions.children].map(el => el.title || el.textContent), ['Upload this image', 'Save JPEG', 'Save original']);
  const crop = app.results.querySelector('.crop-icon');
  assert.equal(crop.parentNode, app.results.querySelector('.artwork-image').parentNode);
  for (const [control, hint] of [[crop, 'Adjust crop'], [jpeg, 'Save JPEG'], [original, 'Save original']]) {
    assert.equal(control.title, hint); assert.equal(control.getAttribute('aria-label'), hint);
    assert.equal(control.textContent, ''); assert.ok(control.querySelector('svg[aria-hidden=true]'));
  }
  assert.notEqual(jpeg.querySelector('path').getAttribute('d'), original.querySelector('path').getAttribute('d'));
  assert.equal(calls.length, 0);
  app.close.click(); assert.equal(objectURLs.size, 0);
});

test('the size row shows matching dimensions once and keeps the full JPEG file size', async t => {
  const env = mockApp(t);
  const { app, w } = env;
  const prepare = app.prepare;
  app.prepare = async (...args) => ({ ...await prepare(...args),
    blob: new w.Blob([new Uint8Array(1430 * 1024)], { type: 'image/jpeg' }) });
  await addPreview(env);
  assert.equal(app.results.querySelector('.artwork-size').textContent, 'JPEG 2000×3000 · 1430 KB');
});

test('original downloads fall back to the selected URL and avoid opening active content', async t => {
  for (const [type, extension] of [['application/octet-stream', 'png'], ['image/svg+xml', 'svg']]) {
    const env = mockApp(t);
    const { app, objectURLs } = env;
    const original = new Blob(['source'], { type });
    const prepare = app.prepare;
    app.prepare = async asset => ({ ...await prepare(asset), original, sourceURL: 'https://example.test/variant.PNG?size=large' });
    await addPreview(env);
    const link = app.results.querySelector('.save-original');
    assert.ok(link.download.endsWith('_original.' + extension));
    assert.equal(objectURLs.get(link.href).type, 'application/octet-stream');
    assert.equal(await objectURLs.get(link.href).text(), 'source');
  }
});

async function cropPreview(t, width, height) {
  const env = mockApp(t);
  const { app, api, w } = env;
  const prepare = app.prepare;
  app.prepare = async (asset, config) => ({ ...await prepare(asset, config), sourceWidth: width, sourceHeight: height,
    crop: api.cropPlan(width, height, config) });
  const upload = await addPreview(env);
  const original = app.results.querySelector('.save-original');
  const jpeg = app.results.querySelector('.save-jpeg');
  const image = new w.Image(), draws = [];
  app.decode = async blob => {
    assert.equal(blob, env.objectURLs.get(original.href));
    return { image, width, height, close() {} };
  };
  w.HTMLCanvasElement.prototype.getContext = () => ({ fillRect() {}, drawImage(...args) { draws.push(args); } });
  w.HTMLCanvasElement.prototype.toBlob = callback => callback(new w.Blob([new Uint8Array(2048)], { type: 'image/jpeg' }));
  const button = text => findButton(app.shadow, text);
  const edit = async () => {
    button('Adjust crop').click(); await tick();
    const frame = app.viewer.querySelector('.crop-frame');
    Object.defineProperties(frame, { clientWidth: { value: width / 4 }, clientHeight: { value: height / 4 } });
    frame.setPointerCapture = id => { frame.hasPointerCapture = pointer => pointer === id; };
    return frame;
  };
  const drag = (target, dx, dy) => {
    for (const [type, clientX, clientY] of [['pointerdown', 0, 0], ['pointermove', dx, dy]]) {
      const event = new w.MouseEvent(type, { clientX, clientY, cancelable: true, bubbles: true });
      target.dispatchEvent(Object.assign(event, { isPrimary: true, pointerId: 1 }));
      if (type === 'pointerdown') assert.equal(event.defaultPrevented, true);
    }
  };
  return { ...env, image, draws, upload, original, jpeg, button, edit, drag };
}

test('dragging a poster crop updates the preview, JPEG download and confirmed upload together', async t => {
  const { app, image, draws, upload, original, jpeg, objectURLs, calls, button, edit, drag } = await cropPreview(t, 1600, 1200);
  const before = jpeg.getAttribute('href'), source = original.href;
  const frame = await edit();
  const box = frame.querySelector('.crop-box');
  assert.equal(app.viewer.querySelector('input[type=range]'), null);
  assert.equal(app.viewer.querySelector('.crop-dimensions').textContent, '800×1200');
  assert.equal(box.style.left, '25%');
  drag(frame, 300, 0);
  assert.equal(app.shadow.activeElement, frame, 'dragging keeps keyboard shortcuts inside the editor');
  assert.equal(box.style.left, '50%');
  assert.equal(jpeg.getAttribute('href'), before); assert.equal(draws.length, 0);
  button('Apply crop').click(); await tick();
  assert.deepEqual(draws, [[image, 800, 0, 800, 1200, 0, 0, 800, 1200]]);
  assert.equal(app.viewer, null); assert.equal(app.shadow.activeElement, button('Adjust crop'));
  assert.equal(objectURLs.has(before), false);
  assert.equal(original.href, source); assert.equal(objectURLs.size, 2);
  assert.equal(app.results.querySelector('img').src, jpeg.href);
  assert.match(app.results.textContent, /JPEG 800×1200 · 2 KB/);
  app.results.querySelector('.artwork-image').click();
  assert.equal(app.viewer.querySelector('img').src, jpeg.href); app.closeImage();
  assert.equal(calls.length, 0);
  upload.click(); await tick();
  const file = calls.find(call => call.url === '/image').body.get('upload_files');
  assert.equal(file.name, jpeg.download); assert.equal(file.size, objectURLs.get(jpeg.href).size);
  app.close.click(); assert.equal(objectURLs.size, 0);
});

test('resizing an exact-ratio poster allows two-axis movement and persists the applied size', async t => {
  const { app, image, draws, original, edit, button, drag } = await cropPreview(t, 1000, 1500);
  const source = original.href;
  const size = app.results.querySelector('.artwork-size');
  assert.equal(size.textContent, 'JPEG 1000×1500 · 0 KB');
  await edit();
  const box = app.viewer.querySelector('.crop-box');
  assert.equal(box.querySelectorAll('.crop-handle').length, 4);
  drag(box.querySelector('[data-corner=nw]'), 50, 75);
  assert.deepEqual([box.style.left, box.style.top, box.style.width, box.style.height], ['20%', '20%', '80%', '80%']);
  assert.equal(app.viewer.querySelector('.crop-dimensions').textContent, '800×1200');
  drag(box, -25, -50);
  button('Apply crop').click(); await tick();
  assert.deepEqual(draws, [[image, 100, 100, 800, 1200, 0, 0, 800, 1200]]);
  assert.equal(size.textContent, '1000×1500 → JPEG 800×1200 · 2 KB');
  assert.equal(original.href, source);
  const preview = app.results.querySelector('.artwork-image img');
  assert.equal(preview.width, 800); assert.equal(preview.height, 1200);
  await edit();
  assert.equal(app.viewer.querySelector('.crop-box').style.width, '80%');
  assert.equal(app.viewer.querySelector('.crop-box').style.left, '10%');
  button('Apply crop').click(); await tick();
  assert.deepEqual(draws[1], draws[0]);
});

test('corner resizing preserves the opposite corner and stops at the source and TMDB limits', async t => {
  const { app, edit, drag } = await cropPreview(t, 1000, 1500);
  await edit();
  const box = app.viewer.querySelector('.crop-box');
  for (const [corner, dx, dy] of [['se', -1, -1], ['ne', -1, 1], ['sw', 1, -1], ['nw', 1, 1]]) {
    const handle = box.querySelector(`[data-corner=${corner}]`);
    drag(handle, 500 * dx, 500 * dy);
    assert.equal(box.style.left, dx > 0 ? '50%' : '0%');
    assert.equal(box.style.top, dy > 0 ? '50%' : '0%');
    assert.equal(box.style.width, '50%'); assert.equal(box.style.height, '50%');
    drag(handle, -500 * dx, -500 * dy);
    assert.equal(box.style.width, '100%'); assert.equal(box.style.height, '100%');
  }
});

test('the focused crop supports keyboard resizing and movement without sliders', async t => {
  const { app, w, image, draws, edit, button } = await cropPreview(t, 1600, 1200);
  const frame = await edit();
  frame.focus();
  for (const key of ['-', '-', 'ArrowLeft', 'ArrowDown']) {
    frame.dispatchEvent(new w.KeyboardEvent('keydown', { key, bubbles: true }));
  }
  assert.equal(app.viewer.querySelector('.crop-dimensions').textContent, '796×1194');
  button('Apply crop').click(); await tick();
  assert.deepEqual(draws, [[image, 401, 4, 796, 1194, 0, 0, 796, 1194]]);
});

test('Center preserves the resized crop and the minimum-size source needs no crop controls', async t => {
  const { image, draws, edit, button, drag } = await cropPreview(t, 1600, 1200);
  const frame = await edit();
  drag(frame.querySelector('[data-corner=se]'), -500, -500);
  button('Center').click();
  button('Apply crop').click(); await tick();
  assert.deepEqual(draws, [[image, 550, 225, 500, 750, 0, 0, 500, 750]]);
  const minimum = await cropPreview(t, 500, 750);
  assert.equal(minimum.app.results.querySelector('.crop-icon'), null);
});

test('vertical crop positions persist on reopen and cancelling a reset preserves the last JPEG', async t => {
  const { app, w, draws, image, jpeg, button, edit, drag } = await cropPreview(t, 800, 2400);
  drag(await edit(), 0, -200);
  assert.equal(app.viewer.querySelector('.crop-box').style.top, '0%');
  button('Apply crop').click(); await tick();
  assert.deepEqual(draws, [[image, 0, 0, 800, 1200, 0, 0, 800, 1200]]);
  const saved = jpeg.getAttribute('href');
  const reopened = await edit();
  assert.equal(reopened.querySelector('.crop-box').style.top, '0%');
  button('Center').click();
  assert.equal(app.viewer.querySelector('.crop-box').style.top, '25%');
  reopened.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(app.viewer, null); assert.equal(jpeg.href, saved); assert.equal(draws.length, 1);
});

test('a failed or cancelled crop never replaces a usable JPEG or revives a closed viewer', async t => {
  const { app, w, jpeg, objectURLs, calls, button, edit, drag } = await cropPreview(t, 1600, 1200);
  let finish;
  w.HTMLCanvasElement.prototype.toBlob = callback => { finish = callback; };
  const before = jpeg.getAttribute('href');
  const frame = await edit();
  drag(frame, -100, 0);
  button('Apply crop').click(); assert.equal(button('Center').disabled, true);
  frame.dispatchEvent(Object.assign(new w.MouseEvent('pointermove', { clientX: 100 }), { isPrimary: true, pointerId: 1 }));
  assert.equal(frame.querySelector('.crop-box').style.left, '0%');
  finish(null); await tick();
  assert.match(app.viewer.textContent, /JPEG conversion failed/);
  assert.equal(button('Center').disabled, false); assert.equal(jpeg.getAttribute('href'), before);
  button('Apply crop').click();
  app.viewer.querySelector('[aria-label="Close crop editor"]').click();
  finish(new w.Blob(['late'], { type: 'image/jpeg' })); await tick();
  assert.equal(app.viewer, null); assert.equal(jpeg.href, before);
  assert.equal(objectURLs.size, 2); assert.equal(calls.length, 0);
});

test('image viewer supports detail inspection, keyboard navigation, dismissal and focus restoration without uploading', async t => {
  const env = mockApp(t);
  const { app, w, calls, objectURLs } = env;
  await addPreview(env);
  const trigger = app.panel.querySelector('.artwork-image');
  trigger.focus(); trigger.click();
  const viewer = app.viewer;
  const close = viewer.querySelector('[aria-label="Close image preview"]');
  const stage = viewer.querySelector('.viewer-stage');
  const zoom = viewer.querySelector('.viewer-controls button');
  const image = stage.querySelector('img');
  assert.equal(image.src, trigger.querySelector('img').src, 'inspect the exact JPEG shown in the card');
  assert.equal(image.width, 2000); assert.equal(image.height, 3000);
  assert.equal(app.panel.inert, true); assert.equal(app.panel.getAttribute('aria-hidden'), 'true');
  assert.equal(app.shadow.activeElement, close);
  close.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
  assert.equal(app.shadow.activeElement, zoom, 'Shift+Tab wraps inside the image dialog');
  zoom.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
  assert.equal(app.shadow.activeElement, close);
  zoom.click();
  assert.equal(stage.classList.contains('actual-size'), true);
  assert.equal(zoom.textContent, 'Fit to screen'); assert.equal(zoom.getAttribute('aria-pressed'), 'true');
  stage.scrollTop = 100; stage.scrollLeft = 50; zoom.click();
  assert.equal(stage.classList.contains('actual-size'), false);
  assert.equal(stage.scrollTop, 0); assert.equal(stage.scrollLeft, 0);
  image.click(); assert.equal(app.viewer, viewer, 'clicking artwork keeps it open');
  zoom.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(app.viewer, null); assert.equal(app.panel.inert, false);
  assert.equal(app.panel.hasAttribute('aria-hidden'), false); assert.equal(app.shadow.activeElement, trigger);
  assert.equal(objectURLs.size, 2, 'closing the viewer keeps both downloads usable');
  trigger.click(); app.viewer.querySelector('.viewer-stage').click(); assert.equal(app.viewer, null);
  trigger.click(); app.viewer.querySelector('[aria-label="Close image preview"]').click(); assert.equal(app.viewer, null);
  trigger.click(); app.cleanup();
  assert.equal(app.viewer, null); assert.equal(objectURLs.size, 0, 'cleanup closes the viewer before releasing the JPEG');
  assert.equal(calls.length, 0, 'inspecting the image never submits an upload');
});

test('typing a language stays inside the popup and leaves normal keyboard behavior available', async t => {
  const env = mockApp(t);
  const { app, w, calls } = env;
  await addPreview(env);
  const language = app.panel.querySelector('[aria-label="Language"]');
  const pageKeys = [];
  const inputKeys = [];
  for (const type of ['keydown', 'keypress', 'keyup']) {
    w.document.addEventListener(type, event => pageKeys.push(event.key));
    language.addEventListener(type, event => inputKeys.push(event.key));
  }
  language.focus();
  for (const key of ['e', 'Tab', 'ArrowDown']) {
    for (const type of ['keydown', 'keypress', 'keyup']) {
      const event = new w.KeyboardEvent(type, { key, bubbles: true, composed: true, cancelable: true });
      language.dispatchEvent(event);
      assert.equal(event.defaultPrevented, false, 'typing, tabbing, and datalist navigation must remain available');
    }
  }
  assert.equal(inputKeys.length, 9);
  assert.deepEqual(pageKeys, [], 'TMDB shortcuts must not receive keys typed into the popup');
  assert.equal(calls.length, 0, 'typing must not submit an image');

  w.document.body.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'e', bubbles: true }));
  assert.deepEqual(pageKeys, ['e'], 'page shortcuts still work outside the popup');
});

test('isolating popup keyboard events preserves Enter actions in search and provider fields', t => {
  const { app, w, stored } = mockApp(t);
  const queries = [];
  const titles = [];
  const pageKeys = [];
  app.search = query => queries.push(query);
  app.fetchTitle = title => titles.push(title);
  w.document.addEventListener('keydown', event => pageKeys.push(event.key));
  app.open();
  queries.length = 0;

  const search = app.panel.querySelector('[aria-label="Search title"]');
  search.value = 'Example Movie Five';
  search.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, composed: true }));
  assert.deepEqual(queries, ['Example Movie Five']);

  const provider = app.panel.querySelector('[aria-label="Image or webpage URL"]');
  provider.value = 'https://www.amazon.com/gp/video/detail/TESTMOVIE2';
  provider.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, composed: true }));
  assert.equal(titles[0].sources[0].url, provider.value);
  assert.deepEqual(Array.from(stored.get(`direct-sources:${app.target.type}:${app.target.id}`)), [provider.value]);

  app.settings();
  const regions = app.panel.querySelector('[aria-label="JustWatch regions"]');
  regions.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'e', bubbles: true, composed: true }));
  assert.deepEqual(pageKeys, []);
});

test('preview is local; only a confirmation click uploads; double-click cannot duplicate it', async t => {
  const env = mockApp(t); const { app, calls } = env;
  const upload = await addPreview(env);
  assert.equal(calls.length, 0);
  upload.click(); upload.click();
  await tick();
  assert.equal(calls.filter(c => c.url === '/image').length, 1);
  assert.equal(calls.filter(c => c.url.endsWith('/language')).length, 1);
  assert.equal(calls.find(c => c.url === '/image').body.get('upload_files').type, 'image/jpeg');
  assert.equal(upload.disabled, true); assert.equal(app.busy, false);
  assert.match(app.panel.textContent, /TMDB is processing/);
});

test('complete search-to-preview UI keeps successful regions and waits for upload confirmation', async t => {
  const env = mockApp(t); const { app, stored, calls } = env;
  stored.set('regions', ['US', 'GB']);
  app.cross = async (url, options) => {
    if (url.includes('justwatch')) {
      if (options.json.variables.country === 'US') throw new Error('Search temporarily unavailable');
      return fixture('justwatch.json');
    }
    return fixture('apple.html');
  };
  await app.open();
  assert.match(app.status.textContent, /US: Search temporarily unavailable/);
  const fetchButton = [...app.results.querySelectorAll('button')].find(b => b.textContent === 'Fetch poster' && !b.disabled);
  assert.ok(fetchButton); fetchButton.click(); await tick();
  assert.equal(app.results.querySelectorAll('img').length, 1);
  assert.equal(calls.filter(c => c.body).length, 0);
  const upload = findButton(app.results, 'Upload this image');
  upload.click(); await tick();
  assert.equal(calls.filter(c => c.url === '/image').length, 1);
});

test('one failed provider does not discard another provider preview', async t => {
  const env = mockApp(t); const { app, calls } = env;
  app.cross = async url => {
    if (url.includes('amazon')) throw new Error('Provider blocked');
    return fixture('apple.html');
  };
  await app.fetchTitle({ sources: [
    { provider: 'Apple TV', countries: ['GB'], url: 'https://tv.apple.com/gb/movie/fixture/umc.cmc.fixturemovieone' },
    { provider: 'Amazon', countries: ['US'], url: 'https://www.amazon.com/gp/video/detail/test' },
  ] }, 'poster');
  assert.equal(app.results.querySelectorAll('img').length, 1);
  assert.match(app.results.textContent, /Provider blocked/);
  assert.match(app.results.textContent, /Open source tab/);
  assert.equal(calls.filter(c => c.body).length, 0);
});

test('identical artwork URLs across Amazon regions prepare once and share one card with both source links', async t => {
  const { app, api, calls, objectURLs } = mockApp(t);
  const reads = [], prepared = [];
  app.cross = async url => { reads.push(url); return fixture('amazon.html'); };
  const originalPrepare = app.prepare;
  app.prepare = async (asset, ...args) => { prepared.push(asset.url); return originalPrepare(asset, ...args); };
  const title = { sources: [
    api.manualSource('https://www.amazon.com/gp/video/detail/TESTMOVIE1'),
    api.manualSource('https://www.amazon.co.uk/gp/video/detail/TESTMOVIE1'),
  ] };
  await app.fetchTitle(title, 'poster');
  assert.equal(reads.length, 2, 'read each regional page to discover whether its artwork differs');
  assert.equal(prepared.length, 1, 'skip downloading, decoding and encoding the duplicate asset');
  assert.equal(app.results.querySelectorAll('.card').length, 1, 'omit the empty regional card');
  assert.equal(app.results.querySelectorAll('.artwork-image').length, 1);
  assert.deepEqual([...app.results.querySelectorAll('.artwork-sources a')].map(a => a.href), title.sources.map(s => s.url));
  assert.equal(app.results.querySelectorAll('.artwork-footer').length, 1);
  assert.equal(objectURLs.size, 2); assert.equal(calls.filter(c => c.body).length, 0);
  app.back(); await app.fetchTitle(title, 'poster');
  assert.equal(prepared.length, 2, 'a new preview restores its own image and controls');
  assert.equal(app.results.querySelectorAll('.artwork-image').length, 1);
  assert.equal(objectURLs.size, 2, 'previous preview URLs are released');
});

test('overlapping source responses share preparation while distinct URLs and artwork kinds remain separate', async t => {
  const { app, w, posterConfig: config } = mockApp(t);
  const signal = app.controller.signal;
  const asset = { title: 'Shared', url: 'https://m.media-amazon.com/shared.jpg', variants: ['https://m.media-amazon.com/shared.jpg'] };
  const sources = [
    { provider: 'Amazon', countries: ['US'], url: 'https://www.amazon.com/gp/video/detail/TESTMOVIE1' },
    { provider: 'Amazon', countries: ['GB'], url: 'https://www.amazon.co.uk/gp/video/detail/TESTMOVIE1' },
  ];
  const cards = sources.map(() => { const card = w.document.createElement('div'); app.results.append(card); return card; });
  let release, prepares = 0;
  const originalPrepare = app.prepare;
  app.prepare = async (...args) => { prepares++; await new Promise(resolve => { release = resolve; }); return originalPrepare(...args); };
  const first = app.addAssets([asset, asset], sources[0], cards[0], config, signal);
  const second = app.addAssets([asset], sources[1], cards[1], config, signal);
  assert.equal(prepares, 1); release(); await Promise.all([first, second]);
  assert.equal(app.results.querySelectorAll('.artwork-image').length, 1);
  assert.equal(app.results.querySelectorAll('.artwork-sources a').length, 2);
  assert.equal(app.results.querySelector('.artwork-sources').textContent, 'Amazon · US · GB');
  assert.deepEqual([...app.results.querySelectorAll('.artwork-sources a')].map(a => [a.textContent, a.href, a.getAttribute('aria-label')]),
    sources.map(s => [s.countries[0], s.url, `${s.provider} · ${s.countries[0]}`]));
  assert.equal(cards[1].isConnected, false);
  app.prepare = async (...args) => { prepares++; return originalPrepare(...args); };
  await app.addAssets([{ ...asset, url: asset.url + '?language=pl' }], sources[0], cards[0], config, signal);
  await app.addAssets([asset], sources[0], cards[0], { ...config, kind: 'backdrop' }, signal);
  assert.equal(prepares, 3); assert.equal(app.results.querySelectorAll('.artwork-image').length, 3);
});

test('failed image preparation does not prevent another region from retrying the same URL', async t => {
  const { app, w, posterConfig: config } = mockApp(t);
  const asset = { url: 'https://m.media-amazon.com/retry.jpg', variants: ['https://m.media-amazon.com/retry.jpg'] };
  const card = w.document.createElement('div'); app.results.append(card);
  const originalPrepare = app.prepare;
  app.prepare = async () => { throw new Error('Temporary download failure'); };
  await assert.rejects(app.addAssets([asset], {}, card, config, app.controller.signal), /Temporary download failure/);
  app.prepare = originalPrepare;
  await app.addAssets([asset], {}, card, config, app.controller.signal);
  assert.equal(card.querySelectorAll('.artwork-image').length, 1);
});

test('Kanopy performs an anonymous visitor handshake and retains the upload confirmation gate', async t => {
  const env = mockApp(t); const { app, calls } = env;
  const reads = [];
  app.cross = async (url, options) => { reads.push({ url, options }); return fixture(url.endsWith('/handshake') ? 'kanopy-handshake.json' : 'kanopy.json'); };
  await app.fetchTitle({ sources: [env.api.manualSource(kanopyURL)] }, 'poster');
  assert.equal(reads.length, 2); assert.ok(reads.every(r => r.options.anonymous));
  assert.match(reads[0].url, /\/kapi\/handshake$/);
  assert.equal(reads[0].options.headers.Authorization, undefined);
  assert.equal(reads[1].options.headers.Authorization, 'Bearer synthetic-visitor-token');
  assert.match(reads[1].url, /\/kapi\/videos\/alias\/justwatch-990000003\?webshopId=9$/);
  assert.ok(!JSON.stringify([...env.stored]).includes('synthetic-visitor-token'));
  assert.equal(app.results.querySelectorAll('img').length, 1);
  assert.equal(calls.filter(c => c.body).length, 0);
});

test('Disney+ reuses both artwork kinds without uploading', async t => {
  const { app, api, calls } = mockApp(t);
  let reads = 0;
  app.cross = async (_url, options) => { reads++; assert.equal(options.anonymous, true); return fixture('disney.html'); };
  const title = { sources: [api.manualSource(disneyURL)] };
  await app.fetchTitle(title, 'poster');
  assert.equal(app.results.querySelectorAll('img').length, 1);
  app.back(); await app.fetchTitle(title, 'backdrop');
  assert.equal(app.results.querySelectorAll('img').length, 1); assert.equal(reads, 1);
  assert.equal(calls.filter(c => c.body).length, 0);
});

test('a provider tab returns native Disney+ artwork only to the requesting preview', async t => {
  const { app, api, calls, stored, tabs, listeners } = mockApp(t);
  app.cross = async () => { throw new Error('Provider blocked'); };
  await app.fetchTitle({ sources: [api.manualSource(disneyURL)] }, 'poster');
  findButton(app.results, 'Open source tab').click();
  const [[key, receive]] = listeners;
  const helper = environment(t, fixture('disney.html'), tabs[0].url);
  helper.stored.set(key, stored.get(key));
  helper.api.start();
  helper.w.document.body.lastElementChild.shadowRoot.querySelector('button').click();
  const result = helper.stored.get(key);
  assert.equal(result.state, 'ready'); assert.equal(result.assets.length, 1);
  assert.match(result.assets[0].url, /22222222-0000/); assert.doesNotMatch(result.assets[0].url, /width=|aspectRatio=/);
  await receive(key, null, { ...result, id: 'another-request' });
  assert.equal(app.results.querySelector('img'), null);
  await receive(key, null, result);
  assert.equal(app.results.querySelector('img').alt, result.assets[0].title);
  assert.doesNotMatch(app.results.textContent, /Provider blocked|Open source tab|resolve any challenge/);
  assert.equal(listeners.size, 0); assert.equal(stored.has(key), false);
  assert.equal(calls.filter(c => c.body).length, 0);
});

test('a provider tab that cannot open releases its request and allows retry', async t => {
  const { app, api, w, stored, listeners } = mockApp(t);
  app.cross = async () => { throw new Error('Provider blocked'); };
  w.GM_openInTab = () => { throw new Error('Tab unavailable'); };
  await app.fetchTitle({ sources: [api.manualSource(disneyURL)] }, 'poster');
  const opener = findButton(app.results, 'Open source tab');
  opener.click();
  assert.match(app.results.textContent, /Tab unavailable/);
  assert.equal(opener.disabled, false);
  assert.equal(listeners.size, 0); assert.equal(stored.size, 0);
});

test('a source timeout during another upload allows retry after unlock and ignores late replies', async t => {
  let finishUpload;
  const { app, api, w, stored, listeners } = mockApp(t, async url => {
    if (url === '/image') await new Promise(resolve => { finishUpload = resolve; });
  });
  app.cross = async url => {
    if (url === disneyURL) throw new Error('Provider blocked');
    return fixture('apple.html');
  };
  await app.fetchTitle({ sources: [api.manualSource(disneyURL), api.manualSource(appleCatalogPageURL)] }, 'poster');
  const opener = findButton(app.results, 'Open source tab');
  let expire;
  w.setTimeout = callback => { expire = callback; };
  opener.click();
  const [[key, receive]] = listeners;
  const reply = { ...stored.get(key), state: 'ready', assets: [{ variants: ['https://untrusted.test/poster'] }] };
  await receive(key, null, reply);
  assert.match(app.results.textContent, /Invalid source response/);
  assert.equal(opener.disabled, false);
  opener.click();
  const [[retryKey, retry]] = listeners;
  const late = { ...stored.get(retryKey), state: 'ready', assets: [{ variants: ['https://m.media-amazon.com/late.jpg'] }] };
  findButton(app.results, 'Upload this image').click(); await tick();
  expire();
  assert.match(app.results.textContent, /Request expired/);
  assert.equal(opener.disabled, true);
  finishUpload(); await tick();
  assert.equal(opener.disabled, false);
  await retry(retryKey, null, late);
  assert.equal(listeners.size, 0); assert.equal(app.results.querySelectorAll('img').length, 1);
});

test('Disney+ rejects a landscape social asset as a poster and releases its decoded image', async t => {
  const { api, w, doc, objectURLs } = environment(t);
  w.Image = class { async decode() { this.naturalWidth = 3840; this.naturalHeight = 2160; } };
  const asset = api.disneyArtwork(doc(fixture('disney.html')), 'poster', disneyURL)[0];
  const config = api.uploadConfig(doc(fixture('movie-poster.html')), 'poster', { type: 'movie' });
  const app = new api.App({}, { cross: async () => new w.Blob(['image']) });
  await assert.rejects(app.prepare(asset, config, app.newRequest()), /requested orientation/);
  assert.equal(objectURLs.size, 0);
});

test('Netflix caches an anonymous background even when the poster is missing and keeps helpers bound to the title', async t => {
  const { api, app, calls } = mockApp(t);
  const reads = [], title = { sources: [api.manualSource(netflixURL)] };
  app.cross = async (url, options) => { reads.push([url, options.anonymous]); return fixture('netflix.html'); };
  await app.fetchTitle(title, 'poster');
  assert.match(app.results.textContent, /Netflix has no poster/); assert.equal(app.results.querySelector('img'), null);
  await app.fetchTitle(title, 'backdrop');
  assert.equal(app.results.querySelector('img').alt, 'Fixture Drama');
  assert.deepEqual(reads, [[netflixURL, true]]); assert.ok(calls.every(call => !call.body));

  for (const [url, expected] of [[netflixURL.replace('/de-en/', '/'), 'ready'], [netflixURL + '1', 'waiting']]) {
    const helper = helperPage(t, fixture('netflix.html'), { url, kind: 'backdrop' }, netflixURL);
    helper.api.start(); helper.w.document.body.lastElementChild.shadowRoot.querySelector('button').click();
    const result = helper.stored.get(helper.key);
    assert.equal(result.state, expected);
    if (expected === 'ready') assert.equal(result.assets[0].url, netflixCDN + 'full.jpg?r=abc');
  }
});

test('HBO Max reuses the anonymous page for both previews and binds helper replies to the requested title', async t => {
  const { api, app, calls } = mockApp(t);
  const reads = [], title = { sources: [api.manualSource(hboURL)] };
  app.cross = async (url, options) => { reads.push([url, options.anonymous]); return fixture('hbomax.html'); };
  for (const kind of ['poster', 'backdrop']) {
    await app.fetchTitle(title, kind);
    assert.equal(app.results.querySelector('img').alt, 'The Night Ferry to Example Island');
  }
  assert.deepEqual(reads, [[hboURL, true]]); assert.ok(calls.every(call => !call.body));
  for (const [url, expected] of [[hboURL.replace('/de/en/', '/'), 'ready'], [hboURL.replace(/1$/, '2'), 'waiting']]) {
    const helper = helperPage(t, fixture('hbomax.html'), { url, kind: 'poster' }, hboURL);
    helper.api.start(); helper.w.document.body.lastElementChild.shadowRoot.querySelector('button').click();
    assert.equal(helper.stored.get(helper.key).state, expected);
  }
});

test('direct URL UI fetches and remembers a source even if JustWatch returns nothing', async t => {
  const env = mockApp(t); const { app, stored, calls } = env;
  app.cross = async url => url.includes('justwatch') ? '{"data":{"searchTitles":{"edges":[]}}}' : fixture('apple-unavailable.html');
  await app.open();
  const input = app.panel.querySelector('[aria-label="Image or webpage URL"]');
  input.value = 'https://tv.apple.com/us/movie/example-i-love-you/umc.cmc.fixturemovietwo';
  app.directKind.value = 'poster';
  findButton(app.panel, 'Fetch from URL').click();
  await tick();
  assert.equal(app.results.querySelectorAll('img').length, 1);
  assert.equal(stored.get('direct-sources:movie:990000001')[0], input.value);
  assert.equal(calls.filter(c => c.body).length, 0);
  assert.match(app.panel.textContent, /Saved Apple TV link/);
});

test('Kanopy API denial offers a source tab; helper sends only artwork metadata using same-origin fetch', async t => {
  const env = mockApp(t); env.app.cross = async () => { throw new Error('Source returned HTTP 401.'); };
  await env.app.fetchTitle({ sources: [env.api.manualSource(kanopyURL)] }, 'poster');
  assert.match(env.app.results.textContent, /Open source tab/);
  assert.equal(env.calls.filter(c => c.body).length, 0);
  const helper = helperPage(t, '', { url: kanopyURL, kind: 'poster' });
  const reads = [];
  helper.w.fetch = async (url, options) => { reads.push({ url, options }); return { ok: true, text: async () => fixture(url.endsWith('/handshake') ? 'kanopy-handshake.json' : 'kanopy.json') }; };
  helper.api.helper(); helper.w.document.body.lastElementChild.shadowRoot.querySelector('button').click(); await tick();
  assert.equal(reads.length, 2); assert.equal(reads[0].options.credentials, 'same-origin');
  assert.equal(reads[1].options.headers.Authorization, 'Bearer synthetic-visitor-token');
  const result = helper.stored.get(helper.key);
  assert.equal(result.state, 'ready'); assert.match(result.assets[0].url, /static-assets.kanopy.com/);
  assert.equal(result.video, undefined); assert.equal(result.cookies, undefined);
  assert.doesNotMatch(JSON.stringify(result), /synthetic-visitor-token/);
});

test('Kanopy validates initialization, uses the returned region, and stops on cancellation', async t => {
  const { api, w } = environment(t);
  let calls = 0;
  await assert.rejects(api.fetchKanopy(kanopyURL, 'poster', async () => { calls++; return '{}'; }), /initialization failed/);
  assert.equal(calls, 1);
  const controller = new w.AbortController();
  await assert.rejects(api.fetchKanopy(kanopyURL, 'poster', async () => {
    controller.abort(); return fixture('kanopy-handshake.json');
  }, controller.signal), /Cancelled/);
  await api.fetchKanopy(kanopyURL, 'poster', async (url, options) => {
    if (url.endsWith('/handshake')) return JSON.stringify({ jwt: 'fake', webshopId: 12 });
    assert.match(url, /webshopId=12$/); assert.equal(options.headers.Authorization, 'Bearer fake');
    return fixture('kanopy.json');
  });
});

test('cross-origin transport forwards visitor headers and omits cookies', async t => {
  const { api, w } = environment(t);
  let options;
  w.GM_xmlhttpRequest = input => {
    options = input; queueMicrotask(() => input.onload({ status: 200, responseText: '{}' })); return { abort() {} };
  };
  await api.crossRequest('https://www.kanopy.com/kapi/handshake', { headers: { 'X-Version': 'test' } });
  assert.equal(options.anonymous, true); assert.equal(options.headers['X-Version'], 'test');
});

test('Google parsing accepts title links, unwraps redirects, deduplicates storefronts, and filters media type', t => {
  const { api, doc } = environment(t);
  const results = api.googleResults(doc(fixture('google.html')), 'movie');
  assert.equal(results.length, 2);
  assert.equal(results[0].sources[0].provider, 'Amazon');
  assert.equal(results[1].sources[0].provider, 'Apple TV');
  assert.match(results[1].title, /Example/);
  assert.equal(api.googleResults(doc('<p>Enable JavaScript / consent / challenge</p>'), 'movie').length, 0);
  assert.equal(api.googleResults(doc(fixture('google.html')), 'tv').filter(r => r.sources[0].provider === 'Apple TV').length, 1);
  assert.equal(new URL(api.googleQueries('Example, I Love You')[0]).searchParams.get('q'), 'Example, I Love You prime video');
});

test('Google title cleanup separates provider labels and relative crawl dates', t => {
  const { api, doc } = environment(t);
  const url = 'https://www.primevideo.com/detail/TESTMOVIE2';
  const results = api.googleResults(doc(`<a href="${url}"><h3>Example Mystery<span>Prime Video</span><span>1 month ago</span></h3></a>`), 'movie');
  assert.equal(results[0].title, 'Example Mystery');
  assert.equal(api.cleanGoogleTitle('Watch Fixture - A Movie - Apple TV'), 'Fixture - A Movie');
  assert.equal(api.cleanGoogleTitle('A Movie from 1984'), 'A Movie from 1984');
});

test('provider metadata reads captured release years only from the current title', t => {
  const { api, doc } = environment(t);
  const amazon = 'https://www.amazon.com/gp/video/detail/TESTMOVIE1';
  const apple = 'https://tv.apple.com/gb/movie/fixture/umc.cmc.fixturemovieone';
  for (const [file, url] of [['amazon-metadata.html', amazon], ['apple-metadata.html', apple]]) {
    const result = api.providerMetadata(doc(fixture(file)), url);
    assert.equal(result.title, 'Fixture - A Movie'); assert.equal(result.year, '2017'); assert.equal(result.type, 'Movie');
  }
  assert.throws(() => api.providerMetadata(doc(fixture('apple-metadata.html')), apple + '-wrong'), /unavailable/);
  const noYear = api.providerMetadata(doc(fixture('amazon.html')), amazon);
  assert.equal(noYear.year, '');
  const ld = '<script type="application/ld+json">' + JSON.stringify({ '@type': 'Movie', name: 'Example Mystery', datePublished: '1965-07-24', url: amazon }) + '</script>';
  assert.equal(api.providerMetadata(doc(ld), amazon).year, '1965');
  assert.throws(() => api.providerMetadata(doc(ld.replace('TESTMOVIE1', 'TESTMOVIE2')), amazon), /unavailable/);
  assert.throws(() => api.providerMetadata(doc('<p>Movie recommendation 2020 · crawled 2026</p>'), amazon), /unavailable/);
});

test('Google cards enrich titles and years, highlight matches, and show one deduplicated count below results', async t => {
  const { app, calls, w } = mockApp(t);
  app.target = { ...app.target, title: 'Fixture: A Movie', year: '2017' };
  const amazon = 'https://www.amazon.com/gp/video/detail/TESTMOVIE1';
  const apple = 'https://tv.apple.com/gb/movie/fixture/umc.cmc.fixturemovieone';
  const search = `<a href="${amazon}"><h3>FixturePrime Video1 month ago</h3></a><a href="${apple}"><h3>Fixture - Apple TV</h3></a>`;
  const reads = [];
  app.cross = async url => {
    reads.push(url);
    if (url.includes('justwatch')) return '{}';
    if (url.includes('google.com')) return search;
    return fixture(url === amazon ? 'amazon-metadata.html' : 'apple-metadata.html');
  };
  await app.search(app.target.title);
  assert.equal(reads.filter(url => url === amazon).length, 1); assert.equal(reads.filter(url => url === apple).length, 1);
  const section = app.results.querySelector('.google-section');
  assert.equal(section.querySelector('.google-heading').textContent, 'Google Search results');
  assert.doesNotMatch(section.textContent, /No exact JustWatch match|Check the title|month ago/);
  assert.equal(section.querySelectorAll('.google-card.exact-match').length, 2);
  for (const card of section.querySelectorAll('.google-card')) {
    assert.equal(card.querySelector('strong').textContent, 'Fixture - A Movie');
    assert.match(card.querySelector('.google-meta').textContent, /Movie · 2017$/);
    assert.equal(card.querySelector('.match-label').hidden, false);
    assert.equal(card.querySelector('.google-actions').children.length, 3);
  }
  const summary = section.querySelector('.google-summary');
  assert.equal(summary.textContent, '2 provider pages found'); assert.equal(section.lastElementChild, summary);
  assert.ok(section.querySelector('.grid').compareDocumentPosition(summary) & w.Node.DOCUMENT_POSITION_FOLLOWING);
  assert.equal(calls.length, 0);

  app.cross = async url => {
    if (url.includes('justwatch')) return '{}';
    if (url.includes('google.com')) return search;
    if (url === amazon) throw new Error('HTTP 403');
    return fixture('apple-metadata.html').replace('2017', '2016');
  };
  app.cache.clear();
  await app.search(app.target.title);
  assert.equal(app.results.querySelectorAll('.google-card').length, 2);
  assert.equal(app.results.querySelectorAll('.google-card.exact-match').length, 0);
  assert.match(app.results.textContent, /Year unknown/); assert.match(app.results.textContent, /Movie · 2016/);
  assert.equal(app.results.querySelector('.google-summary').textContent, '2 provider pages found');
  assert.equal(calls.length, 0);
});

test('cancelling Google provider enrichment ignores late metadata and never highlights or uploads', async t => {
  const { app, calls } = mockApp(t);
  const release = [];
  app.cross = async url => {
    if (url.includes('justwatch')) return '{}';
    if (url.includes('google.com')) return fixture('google.html');
    return new Promise(resolve => release.push(resolve));
  };
  const pending = app.search('Example'); await tick();
  const before = app.results.textContent;
  app.close.click(); release.forEach(resolve => resolve(fixture('amazon-metadata.html'))); await pending;
  assert.equal(app.results.querySelectorAll('.exact-match').length, 0);
  assert.doesNotMatch(app.results.textContent, /Fixture/);
  assert.match(before, /Reading year/); assert.equal(calls.length, 0);
});

test('Google fallback handles empty or unrelated JustWatch matches and requires source selection before preview', async t => {
  const env = mockApp(t); const { app, calls } = env;
  let jw = '{"data":{"searchTitles":{"edges":[]}}}'; const reads = [];
  app.cross = async url => {
    reads.push(url);
    if (url.includes('justwatch')) return jw;
    if (url.includes('google.com')) return fixture('google.html');
    return fixture('apple-unavailable.html');
  };
  await app.search('Example, I Love You');
  assert.equal(app.results.querySelectorAll('button').length, 4); // Two artwork actions per source.
  assert.equal(app.results.querySelectorAll('img').length, 0); assert.equal(calls.length, 0);
  jw = fixture('justwatch.json');
  app.cache.clear();
  await app.search('Example, I Love You');
  assert.equal(reads.filter(url => url.includes('google.com')).length, 2 * googleQueryCount);
  const apple = [...app.results.querySelectorAll('.google-card')].find(card => card.querySelector('.google-meta')?.textContent.includes('Apple TV'));
  findButton(apple, 'Fetch poster').click(); await tick();
  assert.equal(app.results.querySelectorAll('img').length, 1);
  assert.equal(calls.filter(c => c.body).length, 0);
});

test('an exact usable JustWatch match skips Google; missing offers triggers it', async t => {
  const { app } = mockApp(t); let searches = 0;
  const data = JSON.parse(fixture('justwatch.json'));
  app.cross = async url => {
    if (url.includes('google.com')) { searches++; return ''; }
    return JSON.stringify(data);
  };
  await app.search('Fixture: A Movie'); assert.equal(searches, 0);
  for (const { node } of data.data.searchTitles.edges) node.offers = [];
  app.cache.clear();
  await app.search('Fixture: A Movie'); assert.equal(searches, googleQueryCount);
  assert.match(app.results.textContent, /Searching in a background tab/);
});

test('Google errors retain readable results; closing aborts late search output', async t => {
  const { app, calls } = mockApp(t);
  app.cross = async url => {
    if (url.includes('justwatch')) throw new Error('JustWatch unavailable');
    if (new URL(url).searchParams.get('q').endsWith('prime video')) throw new Error('HTTP 429');
    return fixture('google.html');
  };
  await app.search('Example');
  assert.match(app.results.textContent, /Example, I Love You/);
  assert.match(app.results.textContent, /Searching in a background tab/);
  const releases = [];
  app.cross = async url => url.includes('justwatch') ? '{}' : new Promise(resolve => { releases.push(resolve); });
  const pending = app.search('Another title'); await tick();
  app.close.click(); releases.forEach(resolve => resolve(fixture('google.html'))); await pending;
  assert.equal(app.results.querySelectorAll('button').length, 0);
  assert.equal(calls.filter(c => c.body).length, 0);
});

test('Google background exchange is automatic, request-specific, closes tabs, and never uploads artwork', async t => {
  const { app, stored, calls, tabs, listeners } = mockApp(t);
  app.cross = async () => '{}'; await app.search('Example, I Love You');
  assert.equal(listeners.size, googleQueryCount); assert.equal(tabs.length, googleQueryCount);
  assert.ok(tabs.every(tab => !tab.options.active));
  const opened = tabs[0].url;
  const [key] = listeners.keys();
  const helper = environment(t, fixture('google.html') + '<a href="https://www.netflix.com/title/990000004">Example | Netflix</a>', opened);
  helper.stored.set(key, stored.get(key)); helper.api.start();
  const result = helper.stored.get(key);
  assert.equal(result.state, 'ready'); assert.equal(result.titles.length, 3); assert.equal(result.assets, undefined);
  await listeners.get(key)(key, null, result);
  assert.match(app.results.textContent, /Example, I Love You/);
  assert.ok(app.results.querySelector('.google-card a[href="https://www.netflix.com/title/990000004"]'));
  assert.equal(tabs[0].closed, true);
  assert.equal(calls.length, 0);
  const expired = environment(t, fixture('google.html'), opened);
  expired.stored.set(key, { ...result, state: 'waiting', expires: Date.now() - 1 }); expired.api.start();
  assert.equal(expired.stored.has(key), false);
  const wrong = environment(t, fixture('google.html'), opened.replace('Example', 'Different'));
  wrong.stored.set(key, { ...result, state: 'waiting' }); wrong.api.helper();
  assert.equal(wrong.stored.get(key).state, 'waiting');
  const [[lateKey, lateReply]] = listeners;
  const lateResult = { ...result, id: stored.get(lateKey).id };
  app.close.click();
  assert.ok(tabs.every(tab => tab.closed)); assert.equal(listeners.size, 0);
  assert.equal(stored.has(key), false); assert.equal(stored.has(lateKey), false);
  const before = app.results.textContent;
  await lateReply(lateKey, null, lateResult);
  assert.equal(app.results.textContent, before);
});

test('Google helper collects delayed results without a click and ignores cancelled or changed searches', async t => {
  const url = 'https://www.google.com/search?q=Example';
  for (const [scenario, expected] of [['results', 'ready'], ['cancel', undefined], ['navigate', 'waiting']]) {
    const { api, w, key, stored } = helperPage(t, '<p>Loading…</p>', { url, mode: 'search', type: 'movie' });
    let scan;
    w.setTimeout = callback => { scan = callback; };
    api.start();
    if (scenario === 'cancel') stored.delete(key);
    if (scenario === 'navigate') w.history.replaceState(null, '', '/search?q=SomethingElse');
    w.document.body.innerHTML = fixture('google.html');
    await tick(); // Let the mutation observer schedule its scan.
    scan();
    assert.equal(stored.get(key)?.state, expected);
  }
});

test('Google attention recovery opens only on request, and pending background tabs expire', async t => {
  const { app, w, stored, calls, tabs, listeners } = mockApp(t);
  const timers = [];
  w.setTimeout = (fn, delay) => { timers.push({ fn, delay }); return timers.length; };
  w.clearTimeout = () => {};
  app.cross = async () => '{}'; await app.search('Example');
  assert.ok(tabs.every(tab => !tab.options.active));
  timers.find(timer => timer.delay === 20000).fn();
  const recover = findButton(app.results, 'Open Google to resolve');
  assert.ok(recover); recover.click(); assert.equal(tabs[0].closed, true); assert.equal(tabs.at(-1).options.active, true);
  timers.filter(timer => timer.delay === 600000).forEach(timer => timer.fn());
  assert.ok(tabs.every(tab => tab.closed)); assert.equal(stored.size, 0); assert.equal(listeners.size, 0);
  recover.click(); assert.equal(tabs.length, googleQueryCount + 1); assert.equal(calls.length, 0);
});

test('exact-match highlighting requires the TMDB title and known year; popup uses an accessible corner close', async t => {
  const env = mockApp(t); const { app, api, w } = env;
  const target = { title: "It's: A Test!", year: '2020' };
  assert.equal(api.exactMatch({ title: 'ITS A TEST', year: 2020 }, target), true);
  for (const item of [{ title: 'ITS A TEST', year: 2021 }, { title: 'ITS A TEST' }, { title: 'Test', year: 2020 }]) {
    assert.equal(api.exactMatch(item, target), false);
  }
  assert.equal(api.exactMatch({ title: 'Test' }, { title: 'Test' }), false);
  app.cross = async () => JSON.stringify({ data: { searchTitles: { edges: [
    { node: { id: '1', objectType: 'MOVIE', content: { title: 'EXAMPLE MOVIE, FOUR!', originalReleaseYear: 2026 }, offers: [] } },
    { node: { id: '2', objectType: 'MOVIE', content: { title: 'Example Movie Four', originalReleaseYear: 2025 }, offers: [] } },
  ] } } });
  await app.open();
  const details = app.panel.querySelector('details');
  assert.ok(app.results.compareDocumentPosition(details) & w.Node.DOCUMENT_POSITION_FOLLOWING);
  assert.equal(app.results.querySelectorAll('.exact-match').length, 1);
  assert.match(app.results.querySelector('.exact-match').textContent, /Title & year match/);
  await app.search('Different edited query');
  assert.equal(app.results.querySelectorAll('.exact-match').length, 1); // Still compares with TMDB.
  assert.equal(app.close.getAttribute('aria-label'), 'Close'); assert.equal(app.close.textContent, '×');
  assert.equal(app.close.parentElement.className, 'dialog-header');
  app.close.click(); assert.equal(app.overlay.isConnected, false);
});

test('closing a preview and cancelling search never upload', async t => {
  const env = mockApp(t); const upload = await addPreview(env);
  env.app.close.click();
  assert.equal(env.app.controller.signal.aborted, true);
  assert.equal(env.calls.length, 0);
  assert.equal(env.app.overlay.isConnected, false);
  // Detached controls must not submit after cancellation.
  upload.click(); await tick();
  assert.equal(env.calls.filter(c => c.url === '/image').length, 0);
});

test('ambiguous upload failure cannot be retried with the same confirmation', async t => {
  const env = mockApp(t, async url => { if (url === '/image') throw new Error('Timed out'); });
  const upload = await addPreview(env); upload.click(); await tick(); upload.click();
  assert.equal(env.calls.filter(c => c.url === '/image').length, 1);
  assert.match(env.app.panel.textContent, /may already have reached TMDB/);
  assert.equal(upload.disabled, true);
});

test('language-only retry never sends the image again', async t => {
  let failures = 2;
  const env = mockApp(t, async url => { if (url.endsWith('/language') && failures-- > 0) throw new Error('Language offline'); });
  const upload = await addPreview(env); upload.click(); await tick();
  const retry = findButton(env.app.panel, 'Retry language only');
  assert.ok(retry); retry.click(); await tick();
  assert.equal(env.calls.filter(c => c.url === '/image').length, 1);
  assert.equal(env.calls.filter(c => c.url.endsWith('/language')).length, 2);
  assert.equal(upload.disabled, true);
  assert.equal(retry.disabled, false);
  assert.match(env.app.panel.textContent, /Image is already uploaded. Language update failed/);
  retry.click(); await tick();
  assert.equal(env.calls.filter(c => c.url === '/image').length, 1);
  assert.equal(env.calls.filter(c => c.url.endsWith('/language')).length, 3);
  assert.equal(upload.disabled, true); assert.match(env.app.panel.textContent, /language updated/);
});

test('expired form or changed media ID blocks submission before POST', async t => {
  const env = mockApp(t, async url => {
    if (url.endsWith('/upload')) return fixture('movie-poster.html').replace('68689dbbdc61d3bf9653f314', 'different-title');
  });
  const upload = await addPreview(env); upload.click(); await tick();
  assert.equal(env.calls.filter(c => c.url === '/image').length, 0);
  assert.match(env.app.panel.textContent, /settings changed/);
});

test('a lower limit in refreshed TMDB crop criteria blocks uploading an oversized preview', async t => {
  let form = fixture('tv-poster.html').replace('TvSeries', 'Movie');
  const { app, api, calls } = mockApp(t, url => url.endsWith('/posters/upload') ? form : undefined);
  app.cross = async () => fixture('disney.html');
  await app.fetchTitle({ sources: [api.manualSource(disneyURL)] }, 'poster');
  assert.equal(app.results.querySelector('img').width, 2000);
  form = form.replace('2000', '1600').replace('3000', '2400');
  findButton(app.results, 'Upload this image').click(); await tick();
  assert.match(app.results.textContent, /settings changed/);
  assert.equal(calls.filter(c => c.body).length, 0);
});

test('source helper requires a current matching request and cannot upload', t => {
  const url = 'https://www.amazon.com/gp/video/detail/title';
  const { api, w, stored, key } = helperPage(t, fixture('amazon.html'), { url, kind: 'poster' });
  const job = stored.get(key);
  stored.delete(key);
  let requestCount = 0; w.fetch = () => { requestCount++; }; w.GM_xmlhttpRequest = () => { requestCount++; };
  api.helper(); assert.equal(w.document.body.children.length, 0);
  stored.set(key, job);
  api.helper(); const host = w.document.body.lastElementChild;
  host.shadowRoot.querySelector('button').click();
  assert.equal(stored.get(key).state, 'ready');
  assert.equal(stored.get(key).assets.length, 1);
  assert.equal(requestCount, 0);
});

test('real JPEG encoding preserves center crop and chooses larger source without upscaling', async t => {
  const { api, w, objectURLs, doc } = environment(t);
  // Use a native canvas only in tests. The shipped script uses the browser canvas.
  const canvases = new WeakMap(); const sourceCanvas = createCanvas(2400, 3200); const ctx = sourceCanvas.getContext('2d');
  ctx.fillStyle = 'red'; ctx.fillRect(0, 0, 2400, 3200);
  ctx.fillStyle = 'blue'; ctx.fillRect(200, 0, 2000, 3200);
  const input = new Blob([sourceCanvas.toBuffer('image/png')], { type: 'image/png' });
  const smaller = createCanvas(500, 750);
  const smallInput = new Blob([smaller.toBuffer('image/png')], { type: 'image/png' });
  w.GM_xmlhttpRequest = options => {
    queueMicrotask(() => options.onload({ status: 200, response: options.url.includes('SX4096') ? smallInput : input }));
    return { abort() {} };
  };
  let decodes = 0;
  w.Image = class {
    async decode() {
      decodes++;
      this.native = await loadImage(Buffer.from(await objectURLs.get(this.src).arrayBuffer()));
      this.naturalWidth = this.native.width;
      this.naturalHeight = this.native.height;
    }
  };
  w.HTMLCanvasElement.prototype.getContext = function () {
    const canvas = createCanvas(this.width, this.height); canvases.set(this, canvas);
    const ctx = canvas.getContext('2d'); const draw = ctx.drawImage.bind(ctx); ctx.drawImage = (image, ...args) => draw(image.native, ...args); return ctx;
  };
  let quality;
  w.HTMLCanvasElement.prototype.toBlob = function (callback, type, q) {
    assert.equal(type, 'image/jpeg'); quality = q;
    callback(new Blob([canvases.get(this).toBuffer('image/jpeg', Math.round(q * 100))], { type }));
  };
  const config = api.uploadConfig(doc(fixture('movie-poster.html')), 'poster', { type: 'movie' });
  const app = new api.App({});
  const result = await app.prepare({ variants: api.amazonVariants('https://m.media-amazon.com/test.jpg') }, config, app.newRequest());
  assert.equal(decodes, 2, 'decode each downloaded variant once');
  const bytes = Buffer.from(await result.blob.arrayBuffer());
  assert.equal(bytes.subarray(0, 3).toString('hex'), 'ffd8ff'); assert.equal(quality, 0.9);
  const image = await loadImage(bytes); assert.equal(image.width, 2000); assert.equal(image.height, 3000);
  assert.equal(result.sourceWidth, 2400); assert.equal(result.sourceHeight, 3200);
  assert.equal(result.original, input);
  assert.equal(result.sourceURL, 'https://m.media-amazon.com/test.jpg');
  assert.equal(objectURLs.size, 0);
  app.cross = async () => { throw new Error('The winning download must be reused'); };
  const url = 'https://example.test/extensionless';
  const direct = await app.prepare({ generic: true, url, variants: [url], blob: input }, config, app.newRequest());
  const directBytes = Buffer.from(await direct.blob.arrayBuffer());
  assert.equal(direct.original, input);
  assert.equal(directBytes.subarray(0, 3).toString('hex'), 'ffd8ff');
  assert.equal((await loadImage(directBytes)).height, 3000); assert.equal(objectURLs.size, 0);
});

test('single toolbar entry opens dual artwork actions and exact streaming search links', async t => {
  const { app, api, w } = mockApp(t);
  const toolbar = app.shadow.querySelector('.toolbar');
  assert.deepEqual([...toolbar.querySelectorAll('button')].map(b => b.textContent), ['Fetch artwork', 'Settings']);
  app.target.title = 'Fixture: A Movie';
  toolbar.querySelector('button').click(); await tick();
  const card = app.results.querySelector('.card');
  assert.deepEqual([...card.querySelectorAll('button')].map(b => b.textContent), ['Fetch background', 'Fetch poster']);
  assert.equal(app.directKind.value, 'backdrop');
  const input = app.panel.querySelector('[aria-label="Search title"]');
  input.value = 'Changed title'; input.dispatchEvent(new w.Event('input'));
  const links = app.discovery.querySelectorAll('details a');
  assert.equal(links.length, 1);
  assert.equal(new URL(links[0].href).searchParams.get('q'), `Changed title ${app.target.year} online`);
  assert.equal(new URL(api.streamingURL('Example Series', { type: 'tv', year: '2004' })).searchParams.get('q'), 'Example Series tv show online');
  assert.equal(new URL(api.streamingURL('Example Movie', { type: 'movie' })).searchParams.get('q'), 'Example Movie online');
});

test('Back preserves discovery state, ignores late work, and remains available on form failure', async t => {
  const { app, api, calls } = mockApp(t);
  app.target.title = 'Fixture: A Movie';
  await app.open();
  const results = app.results, status = app.status, before = results.textContent;
  app.panel.querySelector('[aria-label="Search title"]').value = 'Kept query';
  app.panel.querySelector('[aria-label="Image or webpage URL"]').value = 'https://example.test/kept';
  app.panel.scrollTop = 83;
  let release;
  app.cross = () => new Promise(resolve => { release = resolve; });
  const selected = { sources: [api.manualSource('https://tv.apple.com/gb/movie/fixture/umc.cmc.fixturemovieone')] };
  const pending = app.fetchTitle(selected, 'poster'); await tick();
  const oldSignal = app.controller.signal;
  assert.equal(app.status.textContent, '');
  app.backButton.click();
  assert.equal(oldSignal.aborted, true); assert.equal(app.results, results); assert.equal(app.status, status);
  assert.equal(app.panel.scrollTop, 83); assert.equal(app.discovery.hidden, false);
  assert.equal(app.panel.querySelector('[aria-label="Search title"]').value, 'Kept query');
  assert.equal(app.panel.querySelector('[aria-label="Image or webpage URL"]').value, 'https://example.test/kept');
  assert.equal(app.directKind.value, 'poster');
  release(fixture('apple.html')); await pending;
  assert.equal(results.textContent, before); assert.equal(calls.filter(c => c.body).length, 0);
  let reads = 0;
  app.cross = async () => { reads++; return fixture('apple.html'); };
  await app.fetchTitle(selected, 'poster');
  assert.equal(reads, 1, 'a cancelled provider response must not be cached');
  app.back();
  app.request = async () => { throw new Error('Sign in first'); };
  await app.fetchTitle(selected, 'poster'); assert.match(app.status.textContent, /Sign in first/);
  app.back(); assert.equal(app.results, results);
});

test('Back after upload allows another kind and cached provider artwork uses fresh TMDB forms', async t => {
  let reads = 0, releaseUpload;
  const { app, api, calls } = mockApp(t, async url => {
    if (url === '/image') await new Promise(resolve => { releaseUpload = resolve; });
  });
  app.cross = async () => { reads++; return fixture('apple.html'); };
  const selected = { sources: [api.manualSource('https://tv.apple.com/gb/movie/fixture/umc.cmc.fixturemovieone')] };
  await app.fetchTitle(selected, 'poster');
  const oldBlock = app.results;
  const upload = findButton(oldBlock, 'Upload this image');
  upload.click(); await tick();
  assert.equal(app.backButton.disabled, true);
  app.back(); assert.equal(oldBlock.isConnected, true);
  releaseUpload(); await tick();
  assert.equal(app.backButton.disabled, false);
  assert.match(oldBlock.textContent, /Uploaded/);
  app.back(); await app.fetchTitle(selected, 'backdrop');
  assert.equal(reads, 1);
  assert.deepEqual(calls.filter(call => call.url.endsWith('/upload')).map(call => call.url),
    ['posters', 'posters', 'backdrops'].map(kind => `${app.target.path}/images/${kind}/upload`));
  assert.equal(app.results.querySelector('[aria-label="Language"]').value, 'xx-XX');
  upload.click(); await tick(); assert.equal(calls.filter(c => c.url === '/image').length, 1);
});

test('manual Google adds cards beside JustWatch and deduplicates concurrent and repeated searches', async t => {
  const { app } = mockApp(t); const reads = [];
  app.target.title = 'Fixture: A Movie';
  app.cross = async url => {
    reads.push(url);
    if (url.includes('justwatch')) return fixture('justwatch.json');
    if (url.includes('google.com')) return fixture('google.html');
    return fixture('apple-unavailable.html');
  };
  await app.open();
  const first = app.results.firstElementChild;
  assert.equal(app.results.querySelector('.google-section'), null);
  await Promise.all([app.manualGoogle('Example'), app.manualGoogle('Example')]);
  await app.manualGoogle('Example');
  assert.equal(app.results.firstElementChild, first);
  assert.equal(app.results.querySelectorAll('.google-section').length, 1);
  assert.equal(app.results.querySelectorAll('.google-card').length, 2);
  assert.equal(reads.filter(url => url.includes('google.com')).length, googleQueryCount);
});

test('cache shares results across app instances, isolates query/region keys, expires and clears without deleting preferences', async t => {
  const { app, api, w, stored } = mockApp(t);
  let now = 1000, reads = 0; w.Date.now = () => now;
  app.cross = async () => { reads++; return fixture('justwatch.json'); };
  await app.search('Fixture: A Movie');
  const second = new api.App(app.target, { cross: app.cross }); t.after(() => second.cleanup());
  second.shell('Second'); second.results = w.document.createElement('div'); second.status = w.document.createElement('p');
  await second.search('Fixture: A Movie'); assert.equal(reads, 1);
  stored.set('regions', ['US', 'GB']);
  await second.search('Fixture: A Movie'); assert.equal(reads, 2);
  now += 15 * 60 * 1000 + 1;
  await second.search('Fixture: A Movie'); assert.equal(reads, 4);
  await app.cached('query:one', app.controller.signal, async () => ++reads);
  await app.cached('query:two', app.controller.signal, async () => ++reads); assert.equal(reads, 6);
  stored.set('direct-sources:movie:1', ['https://example.test/image']);
  second.settings(); findButton(second.panel, 'Clear cache').click();
  assert.ok(stored.has('regions')); assert.ok(stored.has('direct-sources:movie:1'));
  assert.equal([...stored.keys()].filter(k => k.startsWith('tmdb-artwork-cache:')).length, 0);
});

test('cache limits, failed/cancelled requests and unavailable storage preserve uncached fetching', async t => {
  const { app, api, stored, w } = mockApp(t);
  const cache = new api.Cache(); let time = 0; w.Date.now = () => ++time;
  for (let i = 0; i < 201; i++) cache.set(String(i), i);
  assert.equal(cache.get('0'), undefined); assert.equal(cache.records().length, 200);
  cache.clear();
  cache.set('large1', 'x'.repeat(1500000)); cache.set('large2', 'x'.repeat(1500000));
  assert.equal(cache.get('large1'), undefined); assert.ok(cache.get('large2'));
  cache.set('too-large', 'x'.repeat(3 * 1024 * 1024)); assert.equal(cache.get('too-large'), undefined);
  let attempts = 0;
  for (let i = 0; i < 2; i++) await assert.rejects(app.cached('fail', app.controller.signal, async () => { attempts++; throw new Error('Denied'); }), /Denied/);
  assert.equal(attempts, 2); assert.equal(cache.get('fail'), undefined);
  const controller = new w.AbortController();
  await assert.rejects(app.cached('cancel', controller.signal, async () => { controller.abort(); return 'late'; }), /Cancelled/);
  assert.equal(cache.get('cancel'), undefined);
  w.GM_getValue = w.GM_setValue = w.GM_listValues = () => { throw new Error('Storage unavailable'); };
  assert.equal(await app.cached('offline-storage', app.controller.signal, async () => 'network result'), 'network result');
  assert.ok(stored.size > 0);
});

test('image cache expires and evicts dimensions with their source bytes', t => {
  const { api, w } = environment(t);
  const cache = new api.Cache();
  let now = 0;
  w.Date.now = () => now;
  const blob = { size: 30 * 1024 * 1024 };
  const dimensions = { width: 1000, height: 1500 };
  cache.setImage('one', blob, dimensions);
  cache.setImage('two', blob, dimensions);
  assert.equal(cache.getImage('one'), undefined);
  assert.equal(cache.getImage('two').blob, blob);
  assert.equal(cache.getImage('two').width, dimensions.width);
  cache.setImage('huge', { size: 51 * 1024 * 1024 }, dimensions);
  assert.equal(cache.getImage('huge'), undefined);
  now = 15 * 60 * 1000;
  assert.equal(cache.getImage('two'), undefined);
});

test('detailed cross-origin responses preserve MIME and redirected URL without changing old callers', async t => {
  const { api, w } = environment(t); const blob = new w.Blob(['image'], { type: 'image/png' });
  w.GM_xmlhttpRequest = options => {
    queueMicrotask(() => options.onload({ status: 200, response: blob, responseText: 'text', responseHeaders: 'Content-Type: image/png\r\n', finalUrl: 'https://cdn.test/final' }));
    return { abort() {} };
  };
  const response = await api.crossRequest('https://example.test/redirect', { blob: true, detailed: true });
  assert.equal(response.body, blob); assert.equal(response.contentType, 'image/png'); assert.equal(response.finalURL, 'https://cdn.test/final');
  assert.equal(await api.crossRequest('https://example.test/old'), 'text');
});

test('generic HTML discovers responsive, lazy, structured and inline images relative to the redirected base', t => {
  const { api, doc } = environment(t);
  const html = `<base href="../assets/"><meta property="og:image" content="poster.jpg"><meta name="twitter:image" content="poster.jpg">
    <picture><source srcset="small.jpg 400w, large.jpg 2000w"><img src="fallback.jpg" width="9000" height="12000" data-original="lazy.jpg" data-srcset="lazy2.jpg 2x"></picture>
    <div style="background-image:url('wide.jpg')"></div>
    <script type="application/ld+json">{"image":[{"url":"structured.jpg"}],"subjectOf":{"@type":"ImageObject","contentUrl":"nested.jpg"}}</script>
    <img src="javascript:alert(1)"><img src="https://user:password@host.test/private"><img src="/root.jpg?size=large&token=abc,">`;
  const urls = Array.from(api.pageImages(doc(html), 'https://example.test/redirect/page'));
  assert.deepEqual(urls, ['small.jpg', 'large.jpg', 'fallback.jpg', 'lazy.jpg', 'lazy2.jpg', '/root.jpg?size=large&token=abc,', 'poster.jpg', 'wide.jpg', 'structured.jpg', 'nested.jpg'].map(p => new URL(p, 'https://example.test/assets/').href));
  assert.deepEqual(Array.from(api.pageImages(doc('<base href="javascript:bad"><img src="a.jpg">'), 'https://example.test/path/page')), ['https://example.test/path/a.jpg']);
});

function genericApp(t) {
  const env = mockApp(t); const { app } = env; const reads = []; const sizes = new Map();
  const pageURL = 'https://example.test/page?keep=1';
  app.decode = async blob => {
    if (!blob.dimensions) throw new Error('Not an image');
    return { ...blob.dimensions, close() {} };
  };
  app.cross = async (url, options) => {
    reads.push(url);
    if (options.detailed) return { body: new Blob([`<img src="/a.jpg" width="99999" height="99999"><img src="/b.jpg"><img src="/wide.jpg"><img src="/square.jpg"><img src="/broken.jpg">`], { type: 'text/html' }), contentType: 'text/html', finalURL: pageURL };
    if (!sizes.has(url)) throw new Error('HTTP 404');
    return { size: 100, dimensions: sizes.get(url) };
  };
  sizes.set('https://example.test/a.jpg', { width: 1000, height: 1500 });
  sizes.set('https://example.test/b.jpg', { width: 2000, height: 3000 });
  sizes.set('https://example.test/wide.jpg', { width: 3840, height: 2160 });
  sizes.set('https://example.test/square.jpg', { width: 6000, height: 6000 });
  return { ...env, reads, sizes, pageURL, source: env.api.manualSource(pageURL), config: env.posterConfig };
}

test('generic selection measures actual size, filters orientation, caches candidates and reuses the winning blob', async t => {
  const { app, source, config, reads, stored, w } = genericApp(t); const signal = app.controller.signal;
  let now = 1000; w.Date.now = () => now;
  const poster = await app.genericAssets(source, config, signal);
  assert.equal(poster[0].url, 'https://example.test/b.jpg'); assert.ok(poster[0].blob);
  const entry = [...stored.keys()].find(key => key.includes('page:'));
  const expiry = stored.get(entry).expires; now += 10000;
  const before = reads.length;
  const background = await app.genericAssets(source, { ...config, kind: 'backdrop', ratioWidth: 16, ratioHeight: 9 }, signal);
  assert.equal(background[0].url, 'https://example.test/wide.jpg');
  assert.equal(reads.length, before + 1); // Only the failed candidate is retried.
  assert.equal(reads.filter(url => url === source.url).length, 1);
  assert.equal(app.cache.getImage('https://example.test/a.jpg').width, 1000);
  assert.equal(stored.get(entry).expires, expiry);
});

test('generic candidates limit concurrency, skip small crops, and rank equal areas by aspect ratio', async t => {
  const { app, source, config, sizes } = genericApp(t); let active = 0, maxActive = 0;
  const cross = app.cross;
  app.cross = async (url, options) => {
    if (options.detailed) return cross(url, options);
    active++; maxActive = Math.max(maxActive, active);
    await tick(); const result = await cross(url, options).finally(() => active--); return result;
  };
  sizes.set('https://example.test/a.jpg', { width: 1500, height: 4000 }); // Same area, poorer crop.
  sizes.set('https://example.test/wide.jpg', { width: 200, height: 90000 }); // Largest area, too narrow.
  const assets = await app.genericAssets(source, config, app.controller.signal);
  assert.equal(assets[0].url, 'https://example.test/b.jpg'); assert.equal(maxActive, 3);
});

test('direct extensionless images support redirects and non-image responses fail without caching', async t => {
  const { app, source, config, reads } = genericApp(t);
  const blob = { size: 100, dimensions: { width: 1600, height: 2400 } }; let requests = 0;
  app.cross = async () => { requests++; return { body: blob, contentType: 'application/octet-stream', finalURL: 'https://cdn.test/no-extension' }; };
  const assets = await app.genericAssets(source, config, app.controller.signal);
  assert.equal(assets[0].blob, blob); assert.equal(assets[0].generic, true);
  await app.genericAssets(source, config, app.controller.signal); assert.equal(requests, 1);
  app.cache.clear();
  app.cross = async () => ({ body: new Blob(['<h1>Nothing here</h1>']), contentType: 'application/octet-stream', finalURL: source.url });
  await assert.rejects(app.genericAssets(source, config, app.controller.signal), /No suitable image/);
  assert.equal(app.cache.get('page:' + source.url), undefined); assert.equal(reads.length, 0);
});

test('generic fetch cancellation discards late images and no matching orientation gives an actionable error', async t => {
  const { app, source, config, sizes } = genericApp(t);
  for (const key of sizes.keys()) sizes.set(key, { width: 2000, height: 1000 });
  await assert.rejects(app.genericAssets(source, config, app.controller.signal), /No suitable image/);
  assert.equal(app.cache.get('page:' + source.url), undefined);
  app.cache.clear(); let release;
  app.cross = () => new Promise(resolve => { release = resolve; });
  const pending = app.genericAssets(source, config, app.controller.signal);
  app.controller.abort(); release({ body: new Blob(['']), contentType: 'text/html', finalURL: source.url });
  await assert.rejects(pending, /Cancelled/); assert.equal(app.cache.get('page:' + source.url), undefined);
});

test('returning from preview retries interrupted Google work without duplicate or stale cards', async t => {
  const { app, api } = mockApp(t); const pending = [];
  app.cross = async url => url.includes('justwatch') ? '{}' : url.includes('google.com') ? fixture('google.html') : new Promise(resolve => pending.push(resolve));
  const searching = app.search('Example'); await tick();
  assert.equal(app.results.querySelectorAll('.google-card').length, 2);
  const provider = api.manualSource(kanopyURL);
  app.config = async () => { throw new Error('No session'); };
  await app.fetchTitle({ sources: [provider] }, 'poster'); app.back();
  assert.match(app.results.textContent, /Search paused/);
  assert.doesNotMatch(app.results.textContent, /Reading year/);
  app.cross = async () => fixture('apple-unavailable.html');
  await app.manualGoogle('Example');
  pending.forEach(resolve => resolve(fixture('amazon-metadata.html'))); await searching;
  assert.equal(app.results.querySelectorAll('.google-section').length, 1);
  assert.equal(app.results.querySelectorAll('.google-card').length, 2);
  assert.doesNotMatch(app.results.textContent, /Fixture|Search paused|Reading year/);
});

test('retrying an expired Google section closes any remaining old helpers', async t => {
  const { app, tabs } = mockApp(t);
  app.cross = async () => '{}'; await app.search('Example');
  const section = app.results.querySelector('.google-section');
  section.dataset.interrupted = 'true';
  await app.manualGoogle('Example');
  assert.equal(tabs.length, 2 * googleQueryCount); assert.ok(tabs.slice(0, googleQueryCount).every(tab => tab.closed));
  assert.equal(app.results.querySelectorAll('.google-section').length, 1);
  app.cleanup(); assert.ok(tabs.every(tab => tab.closed));
});

test('Back cancels JPEG preparation and provider helpers, with no stale previews or upload controls', async t => {
  const { app, api, objectURLs, w, tabs, listeners } = mockApp(t); let release;
  const selected = { sources: [api.manualSource('https://tv.apple.com/gb/movie/fixture/umc.cmc.fixturemovieone')] };
  app.cross = async () => fixture('apple.html');
  app.prepare = () => new Promise(resolve => { release = resolve; });
  const pending = app.fetchTitle(selected, 'poster'); await tick();
  app.back();
  release({ blob: new w.Blob(['jpeg']), crop: { width: 2000, height: 3000 }, sourceWidth: 2000, sourceHeight: 3000 });
  await pending;
  assert.equal(objectURLs.size, 0); assert.equal(app.results.querySelectorAll('img').length, 0);
  app.cache.clear(); app.cross = async () => { throw new Error('Provider challenge'); };
  await app.fetchTitle(selected, 'poster');
  findButton(app.results, 'Open source tab').click();
  app.back(); assert.equal(tabs[0].closed, true); assert.equal(listeners.size, 0);
});

test('a cached page skips images that become unavailable after eviction', async t => {
  const { app, source, config, sizes } = genericApp(t);
  await app.genericAssets(source, config, app.controller.signal);
  app.cache.images.clear(); sizes.delete('https://example.test/b.jpg');
  const assets = await app.genericAssets(source, config, app.controller.signal);
  assert.equal(assets[0].url, 'https://example.test/a.jpg');
});

test('upload retains its preview kind even if the next selection changes', async t => {
  const env = mockApp(t); const upload = await addPreview(env);
  env.app.directKind.value = 'backdrop';
  upload.click(); await tick();
  assert.ok(env.calls.some(c => c.url.endsWith('/posters/upload')));
  assert.ok(!env.calls.some(c => c.url.endsWith('/backdrops/upload')));
  assert.equal(env.calls.filter(c => c.url === '/image').length, 1);
});
