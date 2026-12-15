/**
 * NETTR - Clean Ad-Free Mobile App Logic
 * Enhanced with Instant Offline Caching, HD-Only Engine & Favorites Bottom Navigation
 */

// App State
const state = {
    currentTab: 'tab-movies',
    currentCategory: 'all',
    currentPage: 1,
    isLoading: false,
    dramas: [],
    // anime tab state
    currentAnimeCategory: 'anime-all',
    currentAnimePage: 1,
    isAnimeLoading: false,
    animeLoadToken: 0,
    animes: [],
    searchDramas: [],
    selectedDrama: null,
    selectedEpId: null,
    activeAudioTrack: 'พากย์ไทย',
    // Anime providers are independent; NETTR Own Player extracts media from each provider iframe
    fairyPlayerMain: null,
    fairyPlayerBackup: null,
    fairyPlayerMode: 'main', // 'main' | 'backup' — เริ่มด้วยหลัก (f/), สำรองคือรอง (v/)
    // โทเคนกันผลลัพธ์เก่าที่ตอบกลับมาช้า (เปิด/ปิดหลายเรื่องเร็วๆ แล้วเล่นเรื่องเก่า)
    detailToken: 0,
    playToken: 0,
    history: [],
    favorites: []
};

// Target Website Base
const BASE_URL = 'https://wow-drama.com';

// HTTP Fetcher (Bridge to Android Native or Web Fetch fallback)
// Async bridge: Java does the network on a background thread and calls back here, so the
// UI/JS thread is never frozen while a page is downloading (this was the main cause of scroll stutter).
const _pendingHttp = new Map();
let _httpSeq = 0;
window.__nettrHttp = function (id, res) {
    const p = _pendingHttp.get(id);
    if (!p) return;
    _pendingHttp.delete(id);
    p(res);
};

// Identical GET requests that are already running share one download
const _inflightGet = new Map();

function _bridgeFetch(url, method, headers, body, timeoutMs) {
    return new Promise((resolve, reject) => {
        const id = 'h' + (++_httpSeq);
        const timer = setTimeout(() => {
            if (_pendingHttp.delete(id)) reject(new Error('HTTP timeout'));
        }, timeoutMs > 0 ? timeoutMs : 40000);
        _pendingHttp.set(id, (res) => {
            clearTimeout(timer);
            if (res && res.status >= 200 && res.status < 400) resolve(res.data);
            else reject(new Error((res && res.error) || `HTTP error ${res && res.status}`));
        });
        try {
            window.AndroidBridge.httpFetchAsync(id, url, method, JSON.stringify(headers), body);
        } catch (e) {
            clearTimeout(timer);
            _pendingHttp.delete(id);
            reject(e);
        }
    });
}

async function requestHttp(url, method = 'GET', headers = {}, body = '', timeoutMs = 0) {
    if (window.AndroidBridge && window.AndroidBridge.httpFetchAsync) {
        const isGet = method === 'GET';
        if (isGet && _inflightGet.has(url)) return _inflightGet.get(url);
        const p = _bridgeFetch(url, method, headers, body, timeoutMs);
        if (isGet) {
            _inflightGet.set(url, p);
            const clear = () => _inflightGet.delete(url);
            p.then(clear, clear);
        }
        return p;
    } else if (window.AndroidBridge && window.AndroidBridge.httpFetch) {
        // Older native build: blocking fallback
        try {
            const resStr = window.AndroidBridge.httpFetch(url, method, JSON.stringify(headers), body);
            const res = JSON.parse(resStr);
            if (res.status >= 200 && res.status < 400) {
                return res.data;
            } else {
                throw new Error(res.error || `HTTP error ${res.status}`);
            }
        } catch (e) {
            console.error("AndroidBridge fetch error:", e);
            throw e;
        }
    } else {
        const opts = { method, headers };
        if (body && (method === 'POST' || method === 'PUT')) opts.body = body;
        const res = await fetch(url, opts);
        return await res.text();
    }
}

// ==========================================
// Instant Caching Helpers
// ==========================================

function getCachedCategory(category) {
    try {
        const cached = localStorage.getItem(`nettr_cache_cat_${category}`);
        return cached ? JSON.parse(cached) : null;
    } catch (e) {
        return null;
    }
}

function setCachedCategory(category, data) {
    try {
        localStorage.setItem(`nettr_cache_cat_${category}`, JSON.stringify(data));
    } catch (e) {}
}

function getCachedDetail(dramaUrl) {
    try {
        const cached = localStorage.getItem(`nettr_cache_dt_${dramaUrl}`);
        if (!cached) return null;
        const parsed = JSON.parse(cached);
        // Cache detail for 1 hour
        if (Date.now() - parsed.timestamp < 3600000) {
            return parsed.detail;
        }
        return null;
    } catch (e) {
        return null;
    }
}

function setCachedDetail(dramaUrl, detail) {
    const payload = JSON.stringify({ timestamp: Date.now(), detail: detail });
    try {
        localStorage.setItem(`nettr_cache_dt_${dramaUrl}`, payload);
    } catch (e) {
        // Storage full: drop expired / oldest detail caches, then retry once
        try {
            const rows = [];
            for (let i = 0; i < localStorage.length; i++) {
                const k = localStorage.key(i);
                if (k && k.startsWith('nettr_cache_dt_')) {
                    let ts = 0;
                    try { ts = JSON.parse(localStorage.getItem(k)).timestamp || 0; } catch (_) {}
                    rows.push([k, ts]);
                }
            }
            rows.sort((a, b) => a[1] - b[1]);
            rows.slice(0, Math.max(10, Math.ceil(rows.length / 2))).forEach(r => localStorage.removeItem(r[0]));
            localStorage.setItem(`nettr_cache_dt_${dramaUrl}`, payload);
        } catch (_) {}
    }
}

// ==========================================
// Scraper / Extractor Module
// ==========================================

function parseMoviesFromHtml(html) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(html, 'text/html');
    const movieCards = doc.querySelectorAll('div.-movie, div.movie-card, article.post');
    const list = [];
    const seenUrls = new Set();

    movieCards.forEach(m => {
        try {
            const a = m.querySelector('a[href]');
            if (!a) return;
            const url = a.getAttribute('href');
            if (!url || seenUrls.has(url) || url.includes('/category/') || url.includes('/genre/')) return;
            seenUrls.add(url);

            const title = a.getAttribute('title') || a.getAttribute('alt') || (m.querySelector('h2') ? m.querySelector('h2').textContent.trim() : a.textContent.trim());
            const labelEl = m.querySelector('.qa-label');
            const audioEl = m.querySelector('.imdb');
            const img = m.querySelector('img');
            const imgSrc = img ? (img.getAttribute('data-wpfc-original-src') || img.getAttribute('data-src') || img.getAttribute('src') || '') : '';

            if (url && title) {
                list.push({
                    title: title.replace(/\s+/g, ' ').trim(),
                    url: url,
                    status: labelEl ? labelEl.textContent.trim() : '',
                    audio: audioEl ? audioEl.textContent.trim() : '',
                    img: imgSrc
                });
            }
        } catch (err) {
            console.error("Error parsing movie card:", err);
        }
    });

    return list;
}

// Anime providers: AnimeRuka + FairyAnime. Each adapter keeps its own URLs, detail pages and PLAYER:
//  - AnimeRuka : native provider-page player overlay (autoplay / resume via player_inject.js)
//  - FairyAnime: the original NETTRfff player flow (playback/f + playback/v in the app iframe)
// 'animewaku' stays only so old history/favourites saved from it can still be opened.
const ANIME_PROVIDERS = {
    animeruka: { name: 'AnimeRuka', base: 'https://animeruka.com' },
    fairyanime: { name: 'FairyAnime', base: 'https://fairyanime.net' },
    animewaku: { name: 'Anime-Waku', base: 'https://anime-waku.com', hidden: true }
};
const ACTIVE_ANIME_PROVIDERS = ['animeruka', 'fairyanime'];

// ---------- FairyAnime (copied from NETTRfff: list / search / detail) ----------
// แปลงลิงก์ทุกรูปแบบ (/watch/x.html, //fairyanime.net/..., http://...) ให้เป็น https://fairyanime.net/... แบบเต็ม
function toFairyUrl(href) {
    if (!href) return href;
    try { return new URL(href, 'https://fairyanime.net/').href; } catch (e) { return href; }
}
function isFairyItem(d) {
    if (!d) return false;
    return d.source === 'fairyanime' || !!(d.url && String(d.url).includes('fairyanime.net'));
}
function parseFairyAnimeFromHtml(html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const cards = doc.querySelectorAll('.latest-movie-img-container, .movie-img, .movie-title');
    const list = [];
    const seenUrls = new Set();
    cards.forEach(card => {
        try {
            const titleA = card.querySelector('.movie-title a') || card.querySelector('a:not(.ico-play)') || (card.tagName === 'A' ? card : null);
            if (!titleA) return;
            const rawHref = titleA.getAttribute('href');
            if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('javascript')) return;
            const url = toFairyUrl(rawHref);
            if (!url || seenUrls.has(url) || url.includes('/category/') || url.includes('/genre/')) return;
            seenUrls.add(url);
            const title = titleA.textContent.trim();
            const img = card.querySelector('img:not(.play-svg)') || card.querySelector('img');
            let imgSrc = '';
            if (img) {
                imgSrc = img.getAttribute('src') || img.getAttribute('data-src') || '';
                if (imgSrc.includes('thumbnail.jpg') || imgSrc.includes('play-button')) imgSrc = img.getAttribute('data-src') || imgSrc;
                if (imgSrc && !imgSrc.startsWith('data:')) imgSrc = toFairyUrl(imgSrc);
            }
            const isTh = url.includes('thai') || url.includes('-th') || title.includes('พากย์ไทย') || title.includes('เสียงไทย');
            const audioBadge = card.querySelector('.ribbon-lang')?.textContent.trim() || (isTh ? 'พากย์ไทย' : 'ซับไทย');
            if (title && url) {
                const cleanTitle = title.replace(/\s+/g, ' ').trim();
                list.push({
                    title: cleanTitle, url, img: imgSrc, audio: audioBadge, status: 'การ์ตูน',
                    source: 'fairyanime',
                    sources: [{ provider: 'fairyanime', name: 'FairyAnime', url, title: cleanTitle }]
                });
            }
        } catch (e) {}
    });
    return list;
}
function fairyListingUrl(category, page) {
    const base = 'https://fairyanime.net';
    let path = '/';
    if (category === 'anime-sub') path = `/category/${encodeURIComponent('ซับไทย')}/`;
    else if (category === 'anime-dub') path = `/category/${encodeURIComponent('พากย์ไทย')}/`;
    else if (category.startsWith('anime-genre-')) path = `/genre/${category.slice('anime-genre-'.length)}/`;
    if (page > 1) path = path.replace(/\/$/, '') + `/page/${page}/`;
    return base + path;
}
async function searchFairyAnime(query) {
    // FairyAnime uses POST to https://fairyanime.net/query/ with query body!
    const postBody = `query=${encodeURIComponent(query)}`;
    const headers = {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
        'Referer': 'https://fairyanime.net/search/'
    };
    const html = await requestHttp('https://fairyanime.net/query/', 'POST', headers, postBody, 6000);
    return parseFairyAnimeFromHtml(html);
}
async function fetchFairyDetail(dramaUrl) {
    const html = await requestHttp(dramaUrl);
    const doc = new DOMParser().parseFromString(html, 'text/html');
    // ไม่ใช้ '.movie-title h3' เพราะหน้าเรื่องมีการ์ตูนแนะนำ/ล่าสุดที่ใช้คลาสเดียวกัน อาจดึงชื่อเรื่องอื่นมาผิด
    const title = doc.querySelector('h1')?.textContent.trim() ||
                  doc.querySelector('meta[property="og:title"]')?.getAttribute('content')?.replace(/\s*-\s*FairyAnime.*$/i, '').trim() ||
                  doc.title.replace(/\s*-\s*FairyAnime.*$/i, '').trim();
    const img = doc.querySelector('.movie-img img, meta[property="og:image"]');
    const poster = img ? (img.getAttribute('content') || img.getAttribute('data-src') || img.getAttribute('src') || '') : '';
    const synEl = doc.getElementById('synopsis') || doc.querySelector('.synopsis');
    const descMeta = doc.querySelector('meta[name="description"]')?.getAttribute('content') ||
                     doc.querySelector('meta[property="og:description"]')?.getAttribute('content');
    const synopsis = (synEl ? synEl.textContent.trim() : '') || descMeta || 'เรื่องย่อการ์ตูนอนิเมะ สามารถรับชมได้ครบทุกตอนในคุณภาพระดับ HD';
    // Parse Episodes strictly sequentially: ตอนที่ 1, ตอนที่ 2, ...
    const eps = [];
    doc.querySelectorAll('table.table-episode tr').forEach(row => {
        const a = row.querySelector('a[href]');
        if (a) eps.push({ id: toFairyUrl(a.getAttribute('href')), title: `ตอนที่ ${eps.length + 1}` });
    });
    const isThai = title.includes('พากย์ไทย') || title.includes('เสียงไทย') || dramaUrl.includes('-th');
    const trackName = isThai ? 'พากย์ไทย' : 'ซับไทย';
    const audioTabs = [{ name: trackName, target: 'fairy-ep-grid' }];
    const audioGroups = {};
    audioGroups[trackName] = eps;
    const detailObj = { url: dramaUrl, title, poster, nonce: '', synopsis, audioTabs, audioGroups, defaultEpisodes: eps, source: 'fairyanime' };
    setCachedDetail(dramaUrl, detailObj);
    return detailObj;
}
function absoluteAnimeUrl(href, base) {
    if (!href) return '';
    try { return new URL(href, base).href; } catch (_) { return ''; }
}
function cleanAnimeTitle(value) {
    return String(value || '').replace(/\s+/g, ' ').replace(/ดูอนิเมะ|อนิเมะออนไลน์|ดูการ์ตูนออนไลน์/g, '').trim();
}
// Themes use several lazy-load conventions. Prefer a real URL over transparent placeholders.
function animeImageUrlFromValue(value, base) {
    if (!value) return '';
    let raw = String(value).trim();
    if (!raw || /^(data:image\/(?:gif|svg)|about:blank)/i.test(raw)) return '';
    // srcset: choose the largest candidate (last URL in the list).
    if (raw.includes(',') && /\s(?:\d+w|\d+(?:\.\d+)?x)(?:,|$)/.test(raw)) {
        raw = raw.split(',').map(x => x.trim().split(/\s+/)[0]).filter(Boolean).pop() || '';
    }
    return absoluteAnimeUrl(raw, base);
}
function extractAnimeCardImage(card, base) {
    const img = card.querySelector('img');
    const candidates = [];
    if (img) {
        ['data-src','data-lazy-src','data-original','data-lazyload','data-cfsrc','data-wpfc-original-src','data-srcset','data-lazy-srcset','srcset','src'].forEach(k => candidates.push(img.getAttribute(k)));
        const parent = img.closest('a, .thumb, .bsx, .film-poster, .poster');
        if (parent) {
            const bg = parent.getAttribute('style') || getComputedStyle(parent).backgroundImage || '';
            const m = bg.match(/url\([\"']?(.*?)[\"']?\)/i);
            if (m) candidates.unshift(m[1]);
        }
    }
    const pictureSource = card.querySelector('picture source[srcset], source[data-srcset]');
    if (pictureSource) candidates.unshift(pictureSource.getAttribute('data-srcset'), pictureSource.getAttribute('srcset'));
    for (const candidate of candidates) {
        const url = animeImageUrlFromValue(candidate, base);
        if (url && !/placeholder|no-image|blank\.(?:gif|png)/i.test(url)) return url;
    }
    const meta = card.querySelector('meta[property="og:image"]');
    return meta ? animeImageUrlFromValue(meta.getAttribute('content'), base) : '';
}
function animeMatchKey(title) {
    return cleanAnimeTitle(title).toLowerCase()
        .replace(/\[(?:ซับไทย|พากย์ไทย|sub|dub).*?\]/gi, ' ')
        .replace(/(?:ซับไทย|พากย์ไทย|เสียงไทย|subthai|dubthai|ซับไทย\sและ\sพากย์ไทย)/gi, ' ')
        .replace(/ตอนที่?\s*[\d\s\-–]+/g, ' ')
        .replace(/จบแล้ว|ยังไม่จบ/g, ' ')
        .replace(/(\d+)\s*(?:st|nd|rd|th)\b/g, '$1')
        .replace(/[：:「」『』【】()[\]{}.,!?'"“”–—_-]/g, ' ')
        .replace(/\s+/g, ' ').trim();
}
function sameAnimeHost(url, base) {
    try {
        const norm = h => h.replace(/^www\./i, '').toLowerCase();
        return norm(new URL(url).hostname) === norm(new URL(base).hostname);
    } catch (_) { return false; }
}
function parseAnimeProviderList(html, provider) {
    const base = ANIME_PROVIDERS[provider].base;
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const selectors = [
        '.bsx', '.bs .bsx', '.film_list-wrap .flw-item', '.listupd .bs',
        '.latest-movie-img-container', '.movie-img', '.movie-card', 'article.post',
        '.anime-item', '.item', '.post-item', '.result-item article', 'article.item'
    ].join(',');
    const cards = Array.from(doc.querySelectorAll(selectors));
    const list = [];
    const seen = new Set();
    const BADGE_ONLY = /^(?:movie|tv|ova|ona|special|sp|ซีรี่ย์|ซีรีส์|เดอะมูฟวี่|ตอนใหม่|new|hd)$/i;
    const add = (card) => {
        // DooPlay search/list cards: the poster link only holds a "MOVIE"/"TV" badge, the real title is in .title/.data
        const titleLink = card.matches?.('a[href]') ? null
            : card.querySelector('.details .title a, .data h3 a, .data h2 a, .title a, h3 a, h2 a, .tt a');
        const a = titleLink || (card.matches?.('a[href]') ? card : card.querySelector('a[href]'));
        if (!a) return;
        const url = absoluteAnimeUrl(a.getAttribute('href'), base);
        if (!url || !sameAnimeHost(url, base) || /\/(genre|category|tag|page)\//i.test(new URL(url).pathname)) return;
        if (seen.has(url)) return;
        const candidates = [
            a.getAttribute('title'), a.getAttribute('aria-label'),
            titleLink && titleLink.textContent,
            card.querySelector('.tt, .film-name, h2, h3, .movie-title')?.textContent,
            card.querySelector('img')?.getAttribute('alt'),
            a.textContent
        ].map(cleanAnimeTitle);
        const title = candidates.find(t => t && t.length >= 2 && !BADGE_ONLY.test(t)) || '';
        if (!title || title.length < 2) return;
        seen.add(url);
        const text = card.textContent || '';
        const hasDub = /พากย์ไทย|เสียงไทย|\bdub\b/i.test(text);
        const hasSub = /ซับไทย|\bsub\b/i.test(text);
        const audio = hasDub && hasSub ? 'ซับไทย + พากย์ไทย' : (hasDub ? 'พากย์ไทย' : (hasSub ? 'ซับไทย' : ''));
        const imgSrc = extractAnimeCardImage(card, base);
        list.push({ title, url, img: imgSrc, audio, status: /จบแล้ว|completed/i.test(text) ? 'จบแล้ว' : (/ยังไม่จบ|ongoing/i.test(text) ? 'ยังไม่จบ' : 'อนิเมะ'), source: provider, sources: [{ provider, name: ANIME_PROVIDERS[provider].name, url, title, audio }] });
    };
    cards.forEach(add);
    // Fallback for themes where cards do not expose a known wrapper.
    if (!list.length) {
        const NAV = /^\/(?:|page|genre|category|tag|catalog|search|wp-|feed|login|register|contact|dmca|player)(?:\/|$)/i;
        doc.querySelectorAll('a[href]').forEach(a => {
            const href = absoluteAnimeUrl(a.getAttribute('href'), base);
            if (!href || !sameAnimeHost(href, base)) return;
            let path = '';
            try { path = new URL(href).pathname; } catch (_) { return; }
            if (NAV.test(path)) return;
            const title = cleanAnimeTitle(a.getAttribute('title') || a.querySelector('img')?.getAttribute('alt') || a.textContent);
            if (!title || title.length < 3 || BADGE_ONLY.test(title)) return;
            if (!a.querySelector('img') && !/\/(?:anime|movie|series|tvshows|watch|ดูอนิเมะ)\//i.test(path)) return;
            add(a.closest('article, .bsx, .item, li') || a);
        });
    }
    return list;
}
function mergeAnimeSources(items) {
    const merged = new Map();
    for (const item of items) {
        const key = animeMatchKey(item.title);
        const mkey = key || ('url:' + item.url);
        // Exact normalized title only: conservative matching avoids merging different seasons.
        const existing = merged.get(mkey);
        if (!existing) merged.set(mkey, { ...item, sources: [...(item.sources || [])] });
        else {
            const refs = item.sources || [{ provider: item.source, name: ANIME_PROVIDERS[item.source]?.name || item.source, url: item.url, title: item.title }];
            refs.forEach(ref => { if (!existing.sources.some(x => x.provider === ref.provider && x.url === ref.url)) existing.sources.push(ref); });
            if (!existing.img && item.img) existing.img = item.img;
            if (!existing.audio && item.audio) existing.audio = item.audio;
            if ((!existing.status || existing.status === 'อนิเมะ') && item.status) existing.status = item.status;
        }
    }
    return Array.from(merged.values()).map(x => ({ ...x, sourceLabel: Array.from(new Set(x.sources.map(s => s.name))).join(' + ') }));
}
function describeAnimeHtml(html) {
    const t = ((String(html).match(/<title[^>]*>([^<]*)/i) || [])[1] || '').trim().slice(0, 40);
    const challenge = /just a moment|cf-chl|challenge-platform|attention required|checking your browser/i.test(html);
    return `${challenge ? 'ติดระบบกันบอท' : 'ไม่พบรายการ หรืออ่านโครงสร้างหน้าไม่ได้'} (html ${String(html).length}, title "${t}")`;
}
const _animeToastShown = new Set();
function animeIssueToast(provider, msg) {
    const k = provider + '|' + msg.slice(0, 24);
    if (_animeToastShown.has(k)) return;
    _animeToastShown.add(k);
    console.warn('[NETTR]', provider, msg);
    if (window.AndroidBridge && window.AndroidBridge.showToast) window.AndroidBridge.showToast(`${ANIME_PROVIDERS[provider].name}: ${msg}`);
}
// Every listing page to try for a provider (AnimeRuka). FairyAnime has its own listing code.
function animeListingUrls(provider, category, page) {
    const base = ANIME_PROVIDERS[provider].base;
    if (provider === 'animewaku' && category === 'anime-all') {
        return ['/catalog/ซับไทย/', '/catalog/พากย์ไทย/'].map(p => base + (page > 1 ? p.replace(/\/$/, '') + `/page/${page}/` : p));
    }
    return [animeListingUrl(provider, category, page)];
}
function animeListingUrl(provider, category, page) {
    const base = ANIME_PROVIDERS[provider].base;
    let path = provider === 'animeruka' ? '/anime/' : '/';
    if (category === 'anime-sub') path = provider === 'animewaku' ? '/catalog/ซับไทย/' : '/anime/';
    else if (category === 'anime-dub') path = provider === 'animewaku' ? '/catalog/พากย์ไทย/' : '/anime/';
    else if (category.startsWith('anime-genre-')) path = `/genre/${category.slice('anime-genre-'.length)}/`;
    if (page > 1) path = path.replace(/\/$/, '') + `/page/${page}/`;
    return base + path;
}
// ---------- Provider health (circuit breaker) ----------
// A provider that times out/fails is skipped for a while, so a dead FairyAnime can never slow down
// AnimeRuka. Pressing refresh (top bar) clears this and retries everything.
const _providerHealth = {};
const PROVIDER_LIST_TIMEOUT = { fairyanime: 7000, animeruka: 25000, animewaku: 15000 };
const PROVIDER_SEARCH_TIMEOUT = { fairyanime: 6000, animeruka: 12000, animewaku: 12000 };
function providerDown(p) { const h = _providerHealth[p]; return !!h && Date.now() < h.downUntil; }
function providerFail(p) {
    const h = _providerHealth[p] || (_providerHealth[p] = { fails: 0, downUntil: 0 });
    h.fails++;
    h.downUntil = Date.now() + Math.min(5 * 60000, 45000 * h.fails);
}
function providerOk(p) { delete _providerHealth[p]; }
function resetProviderHealth() { Object.keys(_providerHealth).forEach(k => delete _providerHealth[k]); }
function withTimeout(promise, ms, msg) {
    return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(msg || 'หมดเวลา')), ms);
        promise.then(v => { clearTimeout(t); resolve(v); }, e => { clearTimeout(t); reject(e); });
    });
}

// One provider's listing page(s) -> array (never throws)
async function _animeListingRaw(provider, category, page, timeoutMs) {
    if (provider === 'fairyanime') {
        const html = await requestHttp(fairyListingUrl(category, page), 'GET', {}, '', timeoutMs);
        const parsed = parseFairyAnimeFromHtml(html);
        if (!parsed.length && page === 1) animeIssueToast(provider, describeAnimeHtml(html));
        return parsed;
    }
    const pages = await Promise.all(animeListingUrls(provider, category, page).map(async url => {
        const html = await requestHttp(url, 'GET', {}, '', timeoutMs);
        const parsed = parseAnimeProviderList(html, provider);
        if (!parsed.length && page === 1) animeIssueToast(provider, describeAnimeHtml(html));
        // Audio hint from the catalog path when the card itself does not say
        const hint = /%E0%B8%9E%E0%B8%B2%E0%B8%81%E0%B8%A2%E0%B9%8C|พากย์ไทย/.test(url) ? 'พากย์ไทย' : (/%E0%B8%8B%E0%B8%B1%E0%B8%9A|ซับไทย/.test(url) ? 'ซับไทย' : '');
        if (hint) parsed.forEach(x => { if (!x.audio) x.audio = hint; });
        return parsed;
    }));
    const parsed = pages.flat();
    if (provider === 'animeruka' && category === 'anime-sub') return parsed.filter(x => x.audio.includes('ซับไทย'));
    if (provider === 'animeruka' && category === 'anime-dub') return parsed.filter(x => x.audio.includes('พากย์ไทย'));
    return parsed;
}
async function fetchAnimeListingFor(provider, category, page) {
    if (providerDown(provider)) return [];
    const ms = PROVIDER_LIST_TIMEOUT[provider] || 15000;
    try {
        const list = await withTimeout(_animeListingRaw(provider, category, page, ms), ms + 800, 'หมดเวลา');
        providerOk(provider);
        return list;
    } catch (e) {
        providerFail(provider);
        animeIssueToast(provider, (e && e.message) || 'เชื่อมต่อไม่ได้');
        return [];
    }
}
// Both providers load IN PARALLEL and INDEPENDENTLY: onPartial(list) fires as soon as each one answers,
// so the fast site is shown immediately while a slow/dead one is still waiting (or skipped).
async function fetchAnimeCombined(category, page, onPartial) {
    const per = {};
    const combined = () => mergeAnimeSources(ACTIVE_ANIME_PROVIDERS.map(p => per[p] || []).flat());
    await Promise.all(ACTIVE_ANIME_PROVIDERS.map(async provider => {
        per[provider] = await fetchAnimeListingFor(provider, category, page);
        if (onPartial && per[provider].length) onPartial(combined());
    }));
    return combined();
}
// ==========================================
// Movie Provider: NUNG2-HDD (www.nung2-hdd.com)
// Used exclusively for the Movie Tab (tab-movies)
// ==========================================
const NUNG2HDD_BASE_URL = 'https://www.nung2-hdd.com';

const NUNG2HDD_CATEGORIES = {
    'movie-thai':   '/category/local-movies/thai-movies/',
    'movie-new':    '/category/local-movies/newmovie-2020/',
    'movie-netflix':'/category/local-movies/netflix-movies/',
    'movie-marvel': '/category/collection-movies/marvel-collection/',
    'movie-inter':  '/category/local-movies/hollywood-movies/',
    'movie-korea':  '/category/local-movies/korea-movies/',
    'movie-china':  '/category/local-movies/china-movies/',
    'movie-action': '/category/action/',
    'movie-comedy': '/category/comedy/',
    'movie-cartoon':'/category/cartoon/',
    'top-imdb':     '/top-imdb/'
};

function parseNung2HddMovies(html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const cards = doc.querySelectorAll('div.moviebox, div.moviefilm, article.post');
    const list = [];
    const seen = new Set();
    cards.forEach(card => {
        try {
            // On NUNG2-HDD, .moviebox wraps .moviefilm; use the inner card for metadata.
            const box = card.matches('.moviefilm') ? card : (card.querySelector('.moviefilm') || card);
            const a = box.querySelector('a[href]') || card.querySelector('a[href]');
            if (!a) return;
            let url = a.getAttribute('href');
            if (!url || url.startsWith('#') || url.startsWith('javascript:')) return;
            url = new URL(url, NUNG2HDD_BASE_URL).href;
            if (seen.has(url) || /\/(category|tag|genre)\//i.test(url)) return;
            seen.add(url);

            const titleNode = box.querySelector('.rama p, .rama a[title], h2, h3, p');
            const title = a.getAttribute('title') || titleNode?.textContent?.trim() || a.textContent.trim();
            const img = box.querySelector('img') || card.querySelector('img');
            let imgSrc = img?.getAttribute('data-lazy-src') ||
                img?.getAttribute('data-src') || img?.getAttribute('src') ||
                img?.getAttribute('data-original') || '';
            if (imgSrc && !imgSrc.startsWith('data:')) imgSrc = new URL(imgSrc, NUNG2HDD_BASE_URL).href;

            const quality = box.querySelector('.movie-corner')?.textContent.trim() || 'HD';
            const audio = box.querySelector('.movies')?.textContent.replace(/\s+/g, ' ').trim() || 'พากย์ไทย';
            const rating = box.querySelector('.imdb')?.textContent.trim() || '';
            if (title && url) list.push({
                title: title.replace(/\s+/g, ' ').trim(), url, img: imgSrc,
                audio, status: quality, rating, source: 'nung2hdd'
            });
        } catch (e) { console.warn('NUNG2-HDD card parse error', e); }
    });
    return list;
}

async function fetchNung2HddMovies(category = 'movie-thai', page = 1) {
    const path = NUNG2HDD_CATEGORIES[category] || NUNG2HDD_CATEGORIES['movie-thai'];
    let url = NUNG2HDD_BASE_URL + path;
    if (page > 1) {
        url = url.replace(/\/$/, '') + `/page/${page}/`;
    }
    try {
        const html = await requestHttp(url);
        const parsed = parseNung2HddMovies(html);
        if (parsed && parsed.length > 0) {
            setCachedCategory(category, parsed);
        }
        return parsed;
    } catch (e) {
        console.error('Nung2Hdd fetch error:', e);
        return [];
    }
}

async function fetchNung2HddDetail(movieUrl) {
    const cached = getCachedDetail(movieUrl);
    if (cached) return cached;

    const html = await requestHttp(movieUrl);
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const title = doc.querySelector('h1')?.textContent.trim() || doc.title || '';
    const img = doc.querySelector('meta[property="og:image"], .moviebox img, .moviefilm img');
    let poster = img ? (img.getAttribute('content') || img.getAttribute('data-src') || img.getAttribute('src') || '') : '';
    if (poster) poster = new URL(poster, NUNG2HDD_BASE_URL).href;
    const synopsis = doc.querySelector('#synopsis, .synopsis, .entry-content')?.textContent.trim()
        || doc.querySelector('meta[name="description"]')?.getAttribute('content')
        || doc.querySelector('meta[property="og:description"]')?.getAttribute('content')
        || 'ดูหนังออนไลน์คุณภาพ HD';

    const playerFrames = [];
    doc.querySelectorAll('.filmcontent iframe[src], .film-content iframe[src], .player-source iframe[src], .playback iframe[src], iframe[src]').forEach(f => {
        let src = (f.getAttribute('src') || '').trim();
        if (!src || src.startsWith('about:') || src.startsWith('javascript:')) return;
        if (src.startsWith('//')) src = 'https:' + src;
        try { src = new URL(src, movieUrl).href; } catch (_) { return; }
        const host = new URL(src).hostname.toLowerCase();
        // The first embed on some detail pages is a YouTube trailer, not the full-movie player.
        if (/(^|\.)youtube\.com$|(^|\.)youtube-nocookie\.com$|(^|\.)youtu\.be$|(^|\.)facebook\.com$|doubleclick|googlesyndication|adservice/i.test(host)) return;
        if (!playerFrames.includes(src)) playerFrames.push(src);
    });

    const eps = [];
    if (playerFrames.length > 0) {
        playerFrames.forEach((frameUrl, idx) => {
            eps.push({ id: frameUrl, title: `รับชมภาพยนตร์ (เซิร์ฟเวอร์ ${idx + 1})` });
        });
    } else {
        eps.push({ id: movieUrl, title: 'รับชมภาพยนตร์ (เต็มเรื่อง)' });
    }

    const detailObj = {
        url: movieUrl,
        title,
        poster,
        nonce: '',
        synopsis,
        audioTabs: [{ name: 'พากย์ไทย/ซับไทย' }],
        audioGroups: { 'พากย์ไทย/ซับไทย': eps },
        defaultEpisodes: eps,
        source: 'nung2hdd'
    };
    setCachedDetail(movieUrl, detailObj);
    return detailObj;
}

async function fetchDramas(category = 'all', page = 1, onPartial = null) {
    if (category.startsWith('movie-') || NUNG2HDD_CATEGORIES[category]) {
        return fetchNung2HddMovies(category, page);
    }
    if (category.startsWith('anime-')) return fetchAnimeCombined(category, page, onPartial);
    let url = BASE_URL + '/';
    if (category === 'all') url = page === 1 ? BASE_URL + '/' : `${BASE_URL}/page/${page}/`;
    else if (category.includes('category') || category.includes('cat_category')) url = page === 1 ? `${BASE_URL}/${category}/` : `${BASE_URL}/${category}/page/${page}/`;
    else {
        const isCatCat = ['cn-2024-th', 'china-sub-1080p', 'korea-thai-sound', 'korea-thai-subtitle'].includes(category);
        const prefix = isCatCat ? 'cat_category' : 'category';
        url = page === 1 ? `${BASE_URL}/${prefix}/${category}/` : `${BASE_URL}/${prefix}/${category}/page/${page}/`;
    }
    return parseMoviesFromHtml(await requestHttp(url));
}
const ANIME_SEARCH_PAGES = 1;
async function searchAnimeProvider(query, provider, issues) {
    if (providerDown(provider)) return [];
    const name = ANIME_PROVIDERS[provider].name;
    const issuesBefore = issues ? issues.length : 0;
    const all = [];
    let finished = false;
    const inner = searchAnimeProviderInner(query, provider, issues, all).then(() => { finished = true; });
    await Promise.race([inner, new Promise(r => setTimeout(r, PROVIDER_SEARCH_TIMEOUT[provider] || 8000))]);
    const hadError = issues && issues.length > issuesBefore;
    if (!finished) { providerFail(provider); if (issues) issues.push(`${name}: ตอบช้า ข้ามไปก่อน`); }
    else if (hadError && !all.length) providerFail(provider);
    else providerOk(provider);
    return all.slice();
}
async function searchAnimeProviderInner(query, provider, issues, all) {
    if (provider === 'fairyanime') {
        try { (await searchFairyAnime(query)).forEach(x => all.push(x)); }
        catch (e) { if (issues) issues.push(`FairyAnime: ${(e && e.message) || 'เชื่อมต่อไม่ได้'}`); }
        return all;
    }
    const base = ANIME_PROVIDERS[provider].base;
    const q = encodeURIComponent(query);
    // Fast search URL: use primary search endpoint directly (1 request instead of 3)
    const pageUrls = n => n === 1 ? [`${base}/?s=${q}`] : [];
    const seen = new Set();
    let lastErr = '';
    let lastDiag = '';
    for (let n = 1; n <= ANIME_SEARCH_PAGES; n++) {
        let got = 0;
        for (const url of pageUrls(n)) {
            try {
                const html = await requestHttp(url);
                const list = parseAnimeProviderList(html, provider);
                if (!list.length && n === 1) lastDiag = describeAnimeHtml(html);
                const fresh = list.filter(x => !seen.has(x.url));
                if (fresh.length) {
                    fresh.forEach(x => { seen.add(x.url); all.push(x); });
                    got = fresh.length;
                    break;
                }
            } catch (e) { lastErr = (e && e.message) || String(e); }
        }
        if (!got) break;   // no more pages
    }
    if (!all.length && issues && (lastErr || lastDiag)) issues.push(`${ANIME_PROVIDERS[provider].name}: ${lastErr || lastDiag}`);
    return all;
}
async function searchDramasQuery(query, onPartial = null) {
    if (state.searchScope === 'anime') {
        // Cartoon page: AnimeRuka + FairyAnime, searched in parallel; results are pushed as each site answers
        const issues = [];
        const per = {};
        const combined = () => mergeAnimeSources(ACTIVE_ANIME_PROVIDERS.map(p => per[p] || []).flat());
        await Promise.all(ACTIVE_ANIME_PROVIDERS.map(async provider => {
            per[provider] = await searchAnimeProvider(query, provider, issues);
            if (onPartial && per[provider].length) onPartial(combined());
        }));
        issues.forEach(msg => animeIssueToast(msg.startsWith('FairyAnime') ? 'fairyanime' : 'animeruka', msg.replace(/^[^:]+:\s*/, '')));
        return combined();
    }
    // Series page: wow-drama.com only (same code as NETTR_full_project_fixed__7_)
    try {
        const url = `${BASE_URL}/?s=${encodeURIComponent(query)}`;
        const html = await requestHttp(url);
        return parseMoviesFromHtml(html);
    } catch (e) { return []; }
}

// "Otome Game ... ตอนที่ 1 (25) ซับไทย" -> "ตอนที่ 1"
function animeEpisodeLabel(text, href) {
    const m = String(href || '').match(/[-_/]ep-?(\d+)(?:\/|$|\?)/i)
        || String(text || '').match(/ตอนที่\s*(\d+)/)
        || String(text || '').match(/\bep(?:isode)?\.?\s*(\d+)/i);
    return m ? `ตอนที่ ${parseInt(m[1], 10)}` : '';
}

async function fetchAnimeProviderDetail(dramaUrl, provider) {
    const base = ANIME_PROVIDERS[provider].base;
    const html = await requestHttp(dramaUrl, 'GET', { 'Referer': base + '/' });
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const title = cleanAnimeTitle(doc.querySelector('h1')?.textContent || doc.querySelector('meta[property="og:title"]')?.getAttribute('content') || doc.title);
    const posterMeta = doc.querySelector('meta[property="og:image"]');
    const posterNode = doc.querySelector('.wp-post-image, .anime-poster img, .thumb img, .poster img, .film-poster img');
    const poster = animeImageUrlFromValue(posterMeta?.getAttribute('content'), base) ||
        (posterNode ? extractAnimeCardImage(posterNode.parentElement || doc.body, base) : '');
    const synopsis = doc.querySelector('.entry-content, .description, .synopsis, .summary, .entry-inner')?.textContent.trim() || doc.querySelector('meta[name="description"]')?.getAttribute('content') || '';
    const groups = {};
    const episodeAnchors = Array.from(doc.querySelectorAll('a[href]')).filter(a => /ตอนที่|episode|ep\.?\s*\d+/i.test(a.textContent));
    const seenEpisodes = new Set();
    episodeAnchors.forEach(a => {
        const href = absoluteAnimeUrl(a.getAttribute('href'), base);
        if (!href || href === dramaUrl || seenEpisodes.has(href)) return;
        seenEpisodes.add(href);
        const text = a.textContent.trim();
        const track = /พากย์ไทย|เสียงไทย|\bdub\b/i.test(text) ? 'พากย์ไทย' : 'ซับไทย';
        (groups[track] ||= []).push({ id: href, title: animeEpisodeLabel(text, href) || text || `ตอนที่ ${groups[track].length + 1}`, source: provider, url: href });
    });
    if (!Object.keys(groups).length) {
        // AnimeWaku and AnimeRuka both expose episode links in their own detail page;
        // retain a safe fallback link if the theme changes rather than fabricating episode IDs.
        const fallback = doc.querySelector('.player iframe[src], iframe[src], .video-container a[href]');
        if (fallback) groups['ซับไทย'] = [{ id: absoluteAnimeUrl(fallback.getAttribute('src') || fallback.getAttribute('href'), base), title: 'รับชม', source: provider }];
    }
    return { url: dramaUrl, title, poster, synopsis, audioGroups: groups, audioTabs: Object.keys(groups).map(name => ({ name })), defaultEpisodes: Object.values(groups).flat(), source: provider };
}

async function fetchDramaDetail(dramaUrl) {
    const cached = getCachedDetail(dramaUrl);
    if (cached) return cached;

    if (isFairyItem({ url: dramaUrl })) return fetchFairyDetail(dramaUrl);
    if (dramaUrl && (dramaUrl.includes('nung2-hdd.com') || (state.selectedDrama && state.selectedDrama.source === 'nung2hdd'))) {
        return fetchNung2HddDetail(dramaUrl);
    }

    const html = await requestHttp(dramaUrl);
    const parser = new DOMParser();
    const doc = parser.parseFromString(html, 'text/html');

    // Title & Poster
    const title = doc.querySelector('h1')?.textContent.trim() || doc.title || '';
    const img = doc.querySelector('.attachment-post-thumbnail, .wp-post-image, .miru-video-container img, meta[property="og:image"]');
    const poster = img ? (img.getAttribute('content') || img.getAttribute('data-wpfc-original-src') || img.getAttribute('src') || '') : '';

    // Nonce
    let miruNonce = '';
    const nonceMatch = html.match(/var miruNonce\s*=\s*["']([^"']+)["']/);
    if (nonceMatch) miruNonce = nonceMatch[1];

    // Extract Synopsis
    let synopsis = '';
    const metaDiv = doc.querySelector('div.meta');
    if (metaDiv) {
        const ps = Array.from(metaDiv.querySelectorAll('p'))
            .map(p => p.textContent.trim())
            .filter(t => t.length > 0);
        if (ps.length > 0) {
            synopsis = ps.join('\n\n');
        }
    }
    if (!synopsis) {
        const descMeta = doc.querySelector('meta[name="description"]')?.getAttribute('content') ||
                         doc.querySelector('meta[property="og:description"]')?.getAttribute('content');
        synopsis = descMeta || 'เรื่องราวความสนุกสุดเข้มข้นที่คุณไม่ควรพลาด ติดตามรับชมได้ครบทุกตอนในคุณภาพระดับ HD';
    }

    // Audio Tabs (พากย์ไทย / ซับไทย)
    const audioTabs = [];
    const tabBtns = doc.querySelectorAll('.miru-group-tabs .miru-tab-btn, .miru-tab-btn');
    tabBtns.forEach(btn => {
        const target = btn.getAttribute('data-target');
        const name = btn.textContent.trim();
        if (target && name) {
            audioTabs.push({ name, target });
        }
    });

    // Episode Groups by Audio Track
    const audioGroups = {};
    if (audioTabs.length > 0) {
        audioTabs.forEach(t => {
            const grid = doc.getElementById(t.target);
            const eps = [];
            if (grid) {
                grid.querySelectorAll('.miru-ep-btn').forEach((btn, idx) => {
                    eps.push({
                        id: btn.getAttribute('data-ep-id'),
                        title: `ตอนที่ ${idx + 1}`
                    });
                });
            }
            audioGroups[t.name] = eps;
        });
    }

    // Default episodes fallback
    let defaultEpisodes = [];
    const epMatch = html.match(/var epData\s*=\s*({[\s\S]*?});/);
    if (epMatch) {
        try {
            const epData = JSON.parse(epMatch[1]);
            let epIdx = 1;
            for (const [epId, data] of Object.entries(epData)) {
                defaultEpisodes.push({
                    id: epId,
                    title: `ตอนที่ ${epIdx++}`,
                    embed: data.embed || ''
                });
            }
        } catch (e) {
            console.error("epData parse error:", e);
        }
    }

    const detailObj = {
        url: dramaUrl,
        title,
        poster,
        nonce: miruNonce,
        synopsis,
        audioTabs,
        audioGroups,
        defaultEpisodes
    };

    setCachedDetail(dramaUrl, detailObj);
    return detailObj;
}

// Fetch Player URL — fairyanime:
// - หลัก (Main)  = playback/v/ (streaming.tonytonychopper.com — ตัวเล่นตรง ไม่มีโฆษณา pre-roll ของ playback/f/)
// - รอง (Backup) = playback/y/ หรือ playback/e/ (เซิร์ฟเวอร์สำรองเมื่อหลักขัดข้อง)
async function fetchPlayerUrl(dramaUrl, epId, nonce, token) {
    const isStale = () => token !== undefined && token !== state.playToken;
    const selected = state.selectedDrama || {};
    if (selected.source === 'nung2hdd') {
        if (typeof epId === 'string' && /^https?:\/\//i.test(epId)) return epId;
        throw new Error('ไม่พบลิงก์ตัวเล่นของภาพยนตร์เรื่องนี้');
    }
    if (selected.source === 'animeruka' || selected.source === 'animewaku') {
        if (typeof epId === 'string' && /^https?:\/\//i.test(epId)) return epId;
        throw new Error('ไม่พบลิงก์ตอนจากแหล่ง ' + (ANIME_PROVIDERS[selected.source]?.name || selected.source));
    }
    if (epId && /\/watch\/[A-Za-z0-9_-]+\.html/.test(epId)) {
        epId = toFairyUrl(epId);
        state.fairyWatchUrl = epId; // หน้าเว็บจริงของตอนนี้ — ใช้เป็นแผนสำรองสุดท้ายเมื่อตัวเล่นในแอปเล่นไม่ได้
        const codeMatch = epId.match(/watch\/([A-Za-z0-9_-]+)\.html/);
        if (codeMatch) {
            const codeId = codeMatch[1];
            const baseUrl = `https://fairyanime.net/base/${codeId}/`;
            try {
                const baseScript = await requestHttp(baseUrl, 'GET', { 'Referer': epId });
                if (isStale()) return null; // มีการปิด/เปลี่ยนตอนไปแล้ว ไม่เขียนทับ state

                // หลัก (Primary) = playback/v/ (ตัวเล่นตรง ไม่มี exemplar/base.js โฆษณา; ถ้ามีเฉพาะ f/ ให้แปลงเป็น v/)
                const vMatch = baseScript.match(/playback\/v\/([A-Za-z0-9_-]+)\//);
                const fMatch = baseScript.match(/playback\/f\/([A-Za-z0-9_-]+)\//);
                const mainId = (vMatch && vMatch[1]) || (fMatch && fMatch[1]) || null;

                // รอง (Secondary) = เซิร์ฟเวอร์สำรอง (y/ หรือ e/ หรือ x/ หรือ z/)
                const backupMatch = baseScript.match(/playback\/([yexz])\/([A-Za-z0-9_-]+)\//);

                state.fairyPlayerMain = mainId
                    ? `https://streaming.tonytonychopper.com/playback/v/${mainId}/`
                    : null;
                state.fairyPlayerBackup = backupMatch
                    ? `https://streaming.tonytonychopper.com/playback/${backupMatch[1]}/${backupMatch[2]}/`
                    : (fMatch ? `https://streaming.tonytonychopper.com/playback/f/${fMatch[1]}/` : null);

                // ถ้าหาไม่เจอทั้งคู่ ให้ใช้ตัวแรกที่เจอจากเซิร์ฟเวอร์ที่มี (v, y, e, x, z, f)
                if (!state.fairyPlayerMain && !state.fairyPlayerBackup) {
                    const anyMatch = baseScript.match(/playback\/([vyexzf])\/([A-Za-z0-9_-]+)\//);
                    if (anyMatch) {
                        const url = `https://streaming.tonytonychopper.com/playback/${anyMatch[1]}/${anyMatch[2]}/`;
                        state.fairyPlayerMain = url;
                        state.fairyPlayerBackup = url;
                    }
                }

                // อัพเดตปุ่มสลับตัวเล่น
                updateFairyPlayerToggle(true);

                // คืน URL ตามโหมดที่เลือกไว้ (default = main = หลัก v/, ถ้าไม่มีก็สำรอง)
                if (state.fairyPlayerMain) return state.fairyPlayerMain;
                if (state.fairyPlayerBackup) return state.fairyPlayerBackup;

            } catch (e) {
                console.error("Fairy player extract error:", e);
            }
        }
        updateFairyPlayerToggle(false);
        return epId;
    }

    // wow-drama.com
    if (!nonce && typeof epId === 'string' && /[\/.]/.test(epId)) {
        throw new Error('รูปแบบลิงก์ตอนไม่ถูกต้อง: ' + epId.slice(0, 80));
    }
    updateFairyPlayerToggle(false);
    const ajaxUrl = `${BASE_URL}/wp-admin/admin-ajax.php`;
    const postData = `action=miru_get_api_player_url&ep_id=${epId}&server_idx=1&nonce=${nonce}`;
    const headers = {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Referer': dramaUrl,
        'X-Requested-With': 'XMLHttpRequest'
    };

    const resText = await requestHttp(ajaxUrl, 'POST', headers, postData);
    if (isStale()) return null;
    const res = JSON.parse(resText);
    if (res.success && res.data && res.data.url) {
        return res.data.url;
    }
    throw new Error(res.data?.message || 'ไม่สามารถโหลดลิงก์ตัวเล่น HD ได้');
}

// ==========================================
// Watch Progress Management
// ==========================================

function formatTime(sec) {
    if (!sec || isNaN(sec)) return '0:00';
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}:${s < 10 ? '0' : ''}${s}`;
}

function getProfileKey(suffix) {
    const prof = state.currentProfile || 'ส่วนตัว';
    return `nettr_${suffix}_${prof}`;
}

let _lastPlaybackSave = 0;
function savePlaybackTime(dramaUrl, epId, currentTime, duration) {
    if (!dramaUrl || !epId || currentTime <= 0) return;
    const _now = Date.now();
    if (_now - _lastPlaybackSave < 8000) return; // parse+stringify of the whole map on the UI thread: keep it rare
    _lastPlaybackSave = _now;
    try {
        const key = getProfileKey('playback_times');
        const map = JSON.parse(localStorage.getItem(key) || '{}');
        if (!map[dramaUrl]) map[dramaUrl] = {};
        map[dramaUrl][epId] = {
            currentTime: currentTime,
            duration: duration || 0,
            updatedAt: Date.now()
        };
        localStorage.setItem(key, JSON.stringify(map));
        markCloudDirty();
        scheduleCloudPush(true); // อัปโหลดเวลาที่ดูต่อขึ้น Firebase (throttle ~20 วิ)
    } catch(e) {}
}

function getPlaybackTime(dramaUrl, epId) {
    if (!dramaUrl || !epId) return null;
    try {
        const key = getProfileKey('playback_times');
        const map = JSON.parse(localStorage.getItem(key) || '{}');
        if (map[dramaUrl] && map[dramaUrl][epId]) {
            return map[dramaUrl][epId];
        }
    } catch(e) {}
    return null;
}

function getDramaProgress(dramaUrl) {
    const key = getProfileKey('watch_progress');
    const map = JSON.parse(localStorage.getItem(key) || localStorage.getItem('nettr_watch_progress') || '{}');
    return map[dramaUrl] || null;
}

function saveDramaProgress(dramaUrl, epId, epTitle, audioTrack) {
    const key = getProfileKey('watch_progress');
    const map = JSON.parse(localStorage.getItem(key) || '{}');
    map[dramaUrl] = {
        epId: epId,
        epTitle: epTitle,
        audioTrack: audioTrack,
        time: Date.now()
    };
    localStorage.setItem(key, JSON.stringify(map));
    markCloudDirty();
    scheduleCloudPush(false);
}

function getWatchedEpisodes(dramaUrl) {
    const key = getProfileKey('watched_map');
    const map = JSON.parse(localStorage.getItem(key) || localStorage.getItem('nettr_watched_map') || '{}');
    return map[dramaUrl] || [];
}

function markEpisodeWatched(dramaUrl, epId) {
    const key = getProfileKey('watched_map');
    const map = JSON.parse(localStorage.getItem(key) || '{}');
    if (!map[dramaUrl]) map[dramaUrl] = [];
    if (!map[dramaUrl].includes(epId)) {
        map[dramaUrl].push(epId);
        localStorage.setItem(key, JSON.stringify(map));
        markCloudDirty();
        scheduleCloudPush(false);
    }
}

function addToHistory(drama, epTitle) {
    const item = {
        title: drama.title,
        url: drama.url,
        img: drama.img || drama.poster,
        source: drama.source || '',
        sources: drama.sources || undefined,
        status: drama.status || '',
        audio: drama.audio || '',
        lastEp: `${epTitle} (${state.activeAudioTrack})`,
        time: Date.now()
    };
    state.history = state.history.filter(h => h.url !== drama.url);
    state.history.unshift(item);
    if (state.history.length > 50) state.history.pop();
    saveProfileData();
}

function toggleFavorite(drama) {
    const idx = state.favorites.findIndex(f => f.url === drama.url);
    if (idx >= 0) {
        state.favorites.splice(idx, 1);
        if (window.AndroidBridge) window.AndroidBridge.showToast("นำออกจากรายการโปรดแล้ว");
    } else {
        state.favorites.unshift({
            title: drama.title,
            url: drama.url,
            img: drama.img || drama.poster,
            source: drama.source || '',
            sources: drama.sources || undefined,
            status: drama.status || '',
            audio: drama.audio || ''
        });
        if (window.AndroidBridge) window.AndroidBridge.showToast("บันทึกเป็นรายการโปรดแล้ว ❤️");
    }
    saveProfileData();
    renderFavorites();
}

// ==========================================
// UI & Rendering Module
// ==========================================

const dramaGrid = document.getElementById('drama-grid');
const searchGrid = document.getElementById('search-grid');
const favoritesGrid = document.getElementById('favorites-grid');
const historyGrid = document.getElementById('history-grid');
const favCountEl = document.getElementById('fav-count');
const historyCountEl = document.getElementById('history-count');
const loadMoreBtn = document.getElementById('btn-load-more');
const itemCountBadge = document.getElementById('item-count');

function _fullSizePoster(url) {
    // WordPress thumbnails look like name-185x278.jpg; the original (name.jpg) is much sharper
    if (!url || !/(animeruka|anime-waku)\./i.test(url)) return url;
    return url.replace(/-\d{2,4}x\d{2,4}(?=\.(?:jpe?g|png|webp)(?:\?.*)?$)/i, '');
}
// ป้ายแหล่งที่มาบนปกแบบย่อ
function _sourceShort(name) {
    const n = String(name || '');
    if (/animeruka/i.test(n)) return 'RK';
    if (/fairyanime/i.test(n)) return 'FY';
    if (/anime-?waku/i.test(n)) return 'AW';
    return n;
}
function renderDramaCards(dramas, container, append = false) {
    if (!append) container.innerHTML = '';
    if (!dramas || dramas.length === 0) {
        if (!append) container.innerHTML = '<div class="empty-state">ยังไม่มีรายการในหน้านี้</div>';
        return;
    }

    // Build all cards off-screen and insert once => a single layout pass instead of one per card
    const frag = document.createDocumentFragment();
    dramas.forEach((item, idx) => {
        const card = document.createElement('div');
        card.className = 'drama-card';
        card.tabIndex = 0;
        const isEager = idx < 10;
        const loadingAttr = isEager ? 'eager' : 'lazy';
        const priorityAttr = idx < 6 ? 'fetchpriority="high"' : '';
        card.innerHTML = `
            <div class="poster-wrap">
                <img src="${_fullSizePoster(item.img) || 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'}"
                     alt="${item.title}" class="poster-img" loading="${loadingAttr}" ${priorityAttr} decoding="async">
                ${item.status ? `<div class="card-badge-status ${item.status.includes('ยังไม่จบ') ? 'ongoing' : ''}">${item.status}</div>` : ''}
                ${item.audio ? `<div class="card-badge-audio">${item.audio}</div>` : ''}
                ${item.sources?.length ? `<div class="card-badge-source">${Array.from(new Set(item.sources.map(x => _sourceShort(x.name)))).join(' + ')}</div>` : ''}
            </div>
            <div class="card-title">${item.title}</div>
        `;
        const posterImg = card.querySelector('.poster-img');
        if (posterImg) {
            const _wrap = posterImg.parentElement;
            if (_wrap) _wrap.classList.add('is-loading');
            const _done = () => { posterImg.classList.add('loaded'); if (_wrap) _wrap.classList.remove('is-loading'); };
            posterImg.addEventListener('load', _done);
            posterImg.addEventListener('error', () => {
                // Full-size file missing -> use the thumbnail the site gave us
                if (item.img && !posterImg.dataset.thumb && _fullSizePoster(item.img) !== item.img) {
                    posterImg.dataset.thumb = '1';
                    posterImg.src = item.img;
                    return;
                }
                // Hot-link protection: retry once without a Referer before giving up
                if (item.img && !posterImg.dataset.retried) {
                    posterImg.dataset.retried = '1';
                    posterImg.referrerPolicy = 'no-referrer';
                    posterImg.src = item.img;
                    return;
                }
                // Slow mobile network: retry up to 2 more times with a cache-buster before giving up
                const tries = +(posterImg.dataset.tries || 0);
                if (item.img && tries < 2) {
                    posterImg.dataset.tries = String(tries + 1);
                    setTimeout(() => {
                        const u = _fullSizePoster(item.img);
                        posterImg.src = u + (u.includes('?') ? '&' : '?') + 'nr=' + Date.now();
                    }, 1500 * (tries + 1));
                    return;
                }
                posterImg.classList.add('poster-load-failed');
                posterImg.removeAttribute('src');
            });
        }
        card.addEventListener('click', () => openDramaOrPlay(item));
        card.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                openDramaOrPlay(item);
            }
        });
        frag.appendChild(card);
    });
    container.appendChild(frag);
}

// Load Home Dramas with INSTANT CACHING (Stale-While-Revalidate)
async function loadHomeDramas(append = false) {
    if (state.isLoading) return;

    // 1. If page 1 and not appending: check cache first for 0ms instant display!
    if (state.currentPage === 1 && !append) {
        const cached = getCachedCategory(state.currentCategory);
        if (cached && cached.length > 0) {
            state.dramas = cached;
            renderDramaCards(cached, dramaGrid, false);
            itemCountBadge.textContent = `${cached.length} เรื่อง (อัปเดต)`;
        }
    }

    state.isLoading = true;
    if (state.currentPage === 1 && (!state.dramas || state.dramas.length === 0)) {
        itemCountBadge.textContent = 'กำลังโหลด...';
    }

    try {
        const list = await fetchDramas(state.currentCategory, state.currentPage);
        if (append) {
            state.dramas = state.dramas.concat(list);
            renderDramaCards(list, dramaGrid, true);
        } else {
            // If the fresh list equals what the cache already drew, don't rebuild the grid (avoids flicker/jank)
            const unchanged = dramaGrid.children.length === list.length &&
                JSON.stringify(state.dramas) === JSON.stringify(list);
            state.dramas = list;
            if (!unchanged) renderDramaCards(list, dramaGrid, false);
            // Save cache for instant startup
            setCachedCategory(state.currentCategory, list);
        }
        itemCountBadge.textContent = `${state.dramas.length} เรื่อง`;
    } catch (err) {
        console.error("Load dramas error:", err);
        if (!state.dramas || state.dramas.length === 0) {
            itemCountBadge.textContent = 'โหลดข้อมูลล้มเหลว';
            if (window.AndroidBridge) window.AndroidBridge.showToast("เกิดข้อผิดพลาดในการโหลดข้อมูล");
        }
    } finally {
        state.isLoading = false;
    }
}

// Load Anime from AnimeRuka + FairyAnime
const animeGrid = document.getElementById('anime-grid');
const animeItemCountBadge = document.getElementById('anime-item-count');
const animeSectionTitle = document.getElementById('anime-section-title');
const animeLoadMoreBtn = document.getElementById('btn-anime-load-more');

async function loadAnimeDramas(append = false) {
    // "load more" never stacks, but a category/genre switch ALWAYS starts a new load and replaces the old one
    // (before, one dead provider kept isAnimeLoading=true for 40 s and every genre tap was ignored).
    if (append && state.isAnimeLoading) return;
    const myToken = ++state.animeLoadToken;
    const category = state.currentAnimeCategory;
    const page = state.currentAnimePage;

    if (page === 1 && !append) {
        const cached = getCachedCategory(category);
        if (cached && cached.length > 0) {
            state.animes = cached;
            renderDramaCards(cached, animeGrid, false);
            if (animeItemCountBadge) animeItemCountBadge.textContent = `${cached.length} เรื่อง (อัปเดต)`;
        }
    }

    state.isAnimeLoading = true;
    if (page === 1 && (!state.animes || state.animes.length === 0)) {
        if (animeItemCountBadge) animeItemCountBadge.textContent = 'กำลังโหลด...';
    }

    const renderedUrls = new Set(append ? (state.animes || []).map(x => x.url) : []);
    const apply = (list, isFinal) => {
        if (myToken !== state.animeLoadToken) return; // a newer load took over
        if (append) {
            const fresh = list.filter(x => !renderedUrls.has(x.url));
            fresh.forEach(x => renderedUrls.add(x.url));
            if (fresh.length) {
                state.animes = (state.animes || []).concat(fresh);
                renderDramaCards(fresh, animeGrid, true);
            }
        } else if (list.length || isFinal) {
            const unchanged = animeGrid.children.length === list.length &&
                JSON.stringify(state.animes) === JSON.stringify(list);
            state.animes = list;
            if (!unchanged) renderDramaCards(list, animeGrid, false);
            if (isFinal && list.length) setCachedCategory(category, list);
        }
        if (animeItemCountBadge) {
            animeItemCountBadge.textContent = state.animes.length
                ? `${state.animes.length} เรื่อง${isFinal ? '' : ' · กำลังโหลดเพิ่ม...'}`
                : (isFinal ? 'ไม่พบข้อมูล · กดรีเฟรชเพื่อลองใหม่' : 'กำลังโหลด...');
        }
    };

    try {
        const list = await fetchDramas(category, page, partial => apply(partial, false));
        apply(list, true);
    } catch (err) {
        console.error("Load anime error:", err);
        if (myToken === state.animeLoadToken && (!state.animes || state.animes.length === 0)) {
            if (animeItemCountBadge) animeItemCountBadge.textContent = 'โหลดข้อมูลล้มเหลว';
            if (window.AndroidBridge) window.AndroidBridge.showToast("เกิดข้อผิดพลาดในการโหลดข้อมูล");
        }
    } finally {
        if (myToken === state.animeLoadToken) state.isAnimeLoading = false;
    }
}

const btnToggleSynopsis = document.getElementById('btn-toggle-synopsis');
const btnToggleSynopsisText = document.getElementById('btn-toggle-synopsis-text');

function updateSynopsisView(text) {
    const synopsisEl = document.getElementById('detail-synopsis');
    if (!synopsisEl) return;
    synopsisEl.textContent = text || 'ไม่มีข้อมูลเรื่องย่อ';
    synopsisEl.classList.add('collapsed');
    if (btnToggleSynopsis) {
        btnToggleSynopsis.classList.remove('expanded');
        if (btnToggleSynopsisText) btnToggleSynopsisText.textContent = 'อ่านเพิ่มเติม';
        if (text && text.length > 120) {
            btnToggleSynopsis.style.display = 'inline-flex';
        } else {
            btnToggleSynopsis.style.display = 'none';
        }
    }
}

if (btnToggleSynopsis) {
    btnToggleSynopsis.addEventListener('click', () => {
        const synopsisEl = document.getElementById('detail-synopsis');
        if (!synopsisEl) return;
        const isCollapsed = synopsisEl.classList.contains('collapsed');
        if (isCollapsed) {
            synopsisEl.classList.remove('collapsed');
            btnToggleSynopsis.classList.add('expanded');
            if (btnToggleSynopsisText) btnToggleSynopsisText.textContent = 'ย่อเนื้อหา';
        } else {
            synopsisEl.classList.add('collapsed');
            btnToggleSynopsis.classList.remove('expanded');
            if (btnToggleSynopsisText) btnToggleSynopsisText.textContent = 'อ่านเพิ่มเติม';
        }
    });
}

// Open Drama Detail in FULL PAGE with instant cached detail
// History / favourites saved before provider info was stored: work out the provider from the URL
function normalizeAnimeItem(item) {
    if (!item || item.source === 'animeruka' || item.source === 'animewaku' || item.source === 'fairyanime') return item;
    const m = /^https?:\/\/(?:www\.)?(animeruka\.com|anime-waku\.com|fairyanime\.net)\//i.exec(item.url || '');
    if (!m) return item;
    const host = m[1].toLowerCase();
    const provider = host === 'animeruka.com' ? 'animeruka' : (host === 'fairyanime.net' ? 'fairyanime' : 'animewaku');
    return { ...item, source: provider,
        sources: (item.sources && item.sources.length) ? item.sources
            : [{ provider, name: ANIME_PROVIDERS[provider].name, url: item.url, title: item.title }] };
}

// หนัง (NUNG2-HDD) มีแค่ "ตอน" เดียว: กดการ์ดแล้วเข้าตัวเล่นทันที เล่นอัตโนมัติ และเล่นต่อจากนาทีเดิมให้เอง
// (ข้ามหน้ารายละเอียด) ถ้าโหลดตัวเล่นไม่ได้จะถอยกลับไปหน้ารายละเอียดแบบเดิม
async function openDramaOrPlay(item) {
    if (!item || item.source !== 'nung2hdd') return openDramaDetail(item);
    if (state.movieDirectBusy) return;
    state.movieDirectBusy = true;
    try {
        state.navReturnEl = (document.activeElement && document.activeElement !== document.body) ? document.activeElement : null;
        if (window.AndroidBridge && window.AndroidBridge.showToast) window.AndroidBridge.showToast('กำลังเปิดตัวเล่น...');
        const detail = await fetchNung2HddDetail(item.url);
        const groups = detail.audioGroups || {};
        const progress = getDramaProgress(item.url);
        const track = (progress && progress.audioTrack && groups[progress.audioTrack]) ? progress.audioTrack : Object.keys(groups)[0];
        const eps = (track && groups[track]) || detail.defaultEpisodes || [];
        if (!eps.length) throw new Error('no player');
        state.detailToken++;
        state.selectedDrama = { ...item, ...detail, title: item.title || detail.title };
        state.activeAudioTrack = track || 'default';
        const resumeEp = (progress && eps.find(e => e.id === progress.epId)) || eps[0];
        state.directMoviePlay = true;
        await playEpisode(resumeEp.id);
    } catch (err) {
        console.error('Direct movie play failed, falling back to detail page:', err);
        state.directMoviePlay = false;
        openDramaDetail(item);
    } finally {
        state.movieDirectBusy = false;
    }
}

async function openDramaDetail(dramaItem) {
    dramaItem = normalizeAnimeItem(dramaItem);
    const detailPage = document.getElementById('detail-page');
    const navTitle = document.getElementById('detail-nav-title');
    const titleEl = document.getElementById('detail-title');
    const posterEl = document.getElementById('detail-poster');
    const badgeStatus = document.getElementById('detail-badge-status');
    const badgeAudio = document.getElementById('detail-badge-audio');
    const synopsisEl = document.getElementById('detail-synopsis');
    const epCountEl = document.getElementById('episodes-count');
    const epGrid = document.getElementById('episodes-grid');
    const btnPlayFirst = document.getElementById('btn-play-first');
    const btnResumePlay = document.getElementById('btn-resume-play');
    const btnResumeText = document.getElementById('btn-resume-text');
    const progressBadge = document.getElementById('detail-progress-badge');
    const progressText = document.getElementById('detail-progress-text');
    const btnFav = document.getElementById('btn-toggle-fav');
    const audioPanel = document.getElementById('audio-panel-container');
    const audioBtnGroup = document.getElementById('audio-btn-group');
    let providerPanel = document.getElementById('anime-provider-panel');
    if (!providerPanel) { providerPanel = document.createElement('div'); providerPanel.id = 'anime-provider-panel'; providerPanel.className = 'anime-provider-panel'; audioPanel.parentNode.insertBefore(providerPanel, audioPanel); }
    const availableSources = (dramaItem.sources || []).filter(src => src.provider === 'animeruka' || src.provider === 'fairyanime');
    providerPanel.innerHTML = '';
    if (availableSources.length > 1) {
        const label = document.createElement('div'); label.className = 'provider-panel-title'; label.textContent = 'เลือกแหล่งรับชม'; providerPanel.appendChild(label);
        availableSources.forEach(src => { const b = document.createElement('button'); b.type = 'button'; b.className = 'provider-choice' + (src.provider === dramaItem.source ? ' active' : ''); const dup = availableSources.filter(x => x.name === src.name).length > 1; b.textContent = dup ? `${src.name} (${src.audio || ('#' + (availableSources.filter(x => x.name === src.name).indexOf(src) + 1))})` : src.name; b.addEventListener('click', () => openDramaDetail({ ...dramaItem, ...src, source: src.provider, url: src.url, sources: availableSources, _providerChosen: true })); providerPanel.appendChild(b); });
        providerPanel.style.display = 'flex';
    } else providerPanel.style.display = 'none';

    state.navReturnEl = (document.activeElement && document.activeElement !== document.body) ? document.activeElement : null;
    // ยกเลิกการโหลดรายละเอียดของเรื่องก่อนหน้า และล้างสถานะเรื่องเก่าทันที
    const detailToken = ++state.detailToken;
    if (dramaItem.sources?.length) {
        const preferred = dramaItem.sources.find(x => x.provider === 'animeruka') || dramaItem.sources[0];
        if (preferred && !dramaItem._providerChosen) dramaItem = { ...dramaItem, ...preferred, source: preferred.provider, url: preferred.url, sources: dramaItem.sources };
    }
    state.directMoviePlay = false;
    state.selectedDrama = { ...dramaItem };
    state.selectedEpId = null;
    btnPlayFirst.onclick = () => {
        if (window.AndroidBridge && window.AndroidBridge.showToast) window.AndroidBridge.showToast('กำลังโหลดรายการตอน กรุณารอสักครู่');
    };
    const _detailScroller = detailPage.querySelector('.detail-scroll-body');
    if (_detailScroller) _detailScroller.scrollTop = 0;

    // Display Full Page Immediately
    detailPage.style.display = 'flex';
    if ((typeof IS_TV !== 'undefined' && IS_TV) || document.body.classList.contains('keynav')) {
        setTimeout(() => { try { btnPlayFirst.focus({ preventScroll: true }); } catch (e) {} }, 60);
    }
    navTitle.textContent = dramaItem.title;
    titleEl.textContent = dramaItem.title;
    posterEl.src = dramaItem.img || '';
    badgeStatus.textContent = dramaItem.status || 'ซีรี่ย์';
    badgeAudio.textContent = dramaItem.audio || 'HD 1080p';

    // Favorites state
    const isFav = state.favorites.some(f => f.url === dramaItem.url);
    btnFav.classList.toggle('active', isFav);

    // Progress
    const progress = getDramaProgress(dramaItem.url);
    if (progress && progress.epId) {
        progressBadge.style.display = 'inline-flex';
        const savedTime = getPlaybackTime(dramaItem.url, progress.epId);
        let timeLabel = '';
        if (savedTime && savedTime.currentTime > 10) {
            timeLabel = ` - นาทีที่ ${formatTime(savedTime.currentTime)}`;
        }
        progressText.textContent = `ดูถึง: ${progress.epTitle} (${progress.audioTrack || 'HD'})${timeLabel}`;
        btnResumePlay.style.display = 'flex';
        btnResumeText.textContent = `รับชมต่อ (${progress.epTitle}${timeLabel})`;
        btnResumePlay.onclick = () => {
            playEpisode(progress.epId);
        };
    } else {
        progressBadge.style.display = 'none';
        btnResumePlay.style.display = 'none';
    }

    // Check Cached Detail for Instant Load
    const cachedDetail = getCachedDetail(dramaItem.url);
    if (cachedDetail) {
        state.selectedDrama = { ...dramaItem, ...cachedDetail, title: dramaItem.title || cachedDetail.title };
        updateSynopsisView(cachedDetail.synopsis || '');
        renderDetailSections(cachedDetail, audioPanel, audioBtnGroup, progress, btnPlayFirst);
    } else {
        updateSynopsisView('กำลังโหลดเรื่องย่อ...');
        epCountEl.textContent = 'กำลังโหลด...';
        epGrid.innerHTML = '<div style="grid-column: 1/-1; text-align: center; padding: 25px; color: var(--text-muted);">กำลังโหลดตอน...</div>';
    }

    try {
        let detail;
        if (dramaItem.source === 'fairyanime' || (dramaItem.url && String(dramaItem.url).includes('fairyanime.net'))) {
            detail = await fetchFairyDetail(dramaItem.url);
        } else if (dramaItem.source === 'animeruka' || dramaItem.source === 'animewaku') {
            detail = await fetchAnimeProviderDetail(dramaItem.url, dramaItem.source);
        } else {
            detail = await fetchDramaDetail(dramaItem.url);
        }
        if (detailToken !== state.detailToken) return; // ผู้ใช้เปิดเรื่องอื่นไปแล้ว
        state.selectedDrama = { ...dramaItem, ...detail, title: dramaItem.title || detail.title };
        updateSynopsisView(detail.synopsis || 'ไม่มีข้อมูลเรื่องย่อ');
        renderDetailSections(detail, audioPanel, audioBtnGroup, progress, btnPlayFirst);
    } catch (err) {
        if (detailToken !== state.detailToken) return;
        console.error("Detail error:", err);
        if (!cachedDetail) {
            updateSynopsisView('ไม่สามารถโหลดเรื่องย่อได้ในขณะนี้');
            epGrid.innerHTML = '<div style="grid-column: 1/-1; text-align: center; padding: 20px; color: #ff4752;">ไม่สามารถโหลดตอนได้</div>';
        }
    }
}

function renderDetailSections(detail, audioPanel, audioBtnGroup, progress, btnPlayFirst) {
    audioBtnGroup.innerHTML = '';
    const tabKeys = Object.keys(detail.audioGroups || {});

    if (tabKeys.length > 0) {
        audioPanel.style.display = 'block';
        const defaultTrack = (progress && progress.audioTrack && tabKeys.includes(progress.audioTrack)) 
            ? progress.audioTrack 
            : (tabKeys.includes('พากย์ไทย') ? 'พากย์ไทย' : tabKeys[0]);

        state.activeAudioTrack = defaultTrack;

        tabKeys.forEach(tName => {
            const btn = document.createElement('button');
            btn.className = 'audio-btn' + (tName === state.activeAudioTrack ? ' active' : '');
            btn.textContent = tName;
            btn.addEventListener('click', () => {
                audioBtnGroup.querySelectorAll('.audio-btn').forEach(b => b.classList.remove('active'));
                btn.classList.add('active');
                state.activeAudioTrack = tName;
                renderEpisodesForActiveTrack();
            });
            audioBtnGroup.appendChild(btn);
        });
    } else {
        audioPanel.style.display = 'none';
        state.activeAudioTrack = 'default';
    }

    renderEpisodesForActiveTrack();

    btnPlayFirst.onclick = () => {
        const eps = getCurrentEpisodesList();
        if (eps && eps.length > 0) {
            playEpisode(eps[0].id);
        }
    };
}

function getCurrentEpisodesList() {
    if (!state.selectedDrama) return [];
    if (state.selectedDrama.audioGroups && state.selectedDrama.audioGroups[state.activeAudioTrack]) {
        return state.selectedDrama.audioGroups[state.activeAudioTrack];
    }
    return state.selectedDrama.defaultEpisodes || [];
}

function renderEpisodesForActiveTrack() {
    const epGrid = document.getElementById('episodes-grid');
    const epCountEl = document.getElementById('episodes-count');
    const eps = getCurrentEpisodesList();

    epCountEl.textContent = eps.length;
    epGrid.innerHTML = '';

    if (eps.length === 0) {
        epGrid.innerHTML = '<div style="grid-column: 1/-1; text-align: center; padding: 20px; color: var(--text-muted);">ไม่พบตอนสำหรับหมวดนี้</div>';
        return;
    }

    const watchedEps = getWatchedEpisodes(state.selectedDrama.url);
    const progress = getDramaProgress(state.selectedDrama.url);

    eps.forEach(ep => {
        const btn = document.createElement('button');
        btn.className = 'ep-btn';
        
        if (progress && progress.epId === ep.id) {
            btn.classList.add('current-watched');
        } else if (watchedEps.includes(ep.id)) {
            btn.classList.add('watched');
        }

        btn.textContent = ep.title;
        btn.addEventListener('click', () => {
            playEpisode(ep.id);
        });
        epGrid.appendChild(btn);
    });
}

// ==========================================
// Ad-Free Video Player Module (HD Player with Instant Autoplay & Auto-Hide Bar)
// ==========================================

const playerModal = document.getElementById('player-modal');
const playerDramaTitle = document.getElementById('player-drama-title');
const playerEpTitle = document.getElementById('player-ep-title');
const playerTrackBadge = document.getElementById('player-track-badge');
const playerSpinner = document.getElementById('player-spinner');
const playerStatusText = document.getElementById('player-status-text');
const btnPlayerNextEp = document.getElementById('btn-player-next-ep');
const epDrawer = document.getElementById('player-ep-drawer');
const drawerEpList = document.getElementById('drawer-ep-list');
const drawerAudioTabs = document.getElementById('drawer-audio-tabs');
const playerTopBar = document.getElementById('player-top-bar');

// Auto-hide the top bar after a few seconds without touch; any touch brings it back.
const PLAYER_BAR_IDLE_MS = 2500;
let _playerBarTimer = null;

function _isPlayerOpen() {
    const m = document.getElementById('player-modal');
    return !!m && m.style.display !== 'none';
}

function _isDrawerOpen() {
    return !!epDrawer && epDrawer.style.display !== 'none';
}

function resetPlayerBarIdle() {
    if (!playerTopBar) return;
    playerTopBar.classList.remove('idle-hidden');
    if (typeof window.__syncProviderBar === 'function') window.__syncProviderBar(); // touch strip follows the bar at once
    clearTimeout(_playerBarTimer);
    _playerBarTimer = setTimeout(() => {
        if (!_isPlayerOpen()) return;
        if (_isDrawerOpen()) { resetPlayerBarIdle(); return; } // drawer is open: keep the bar and check again later
        const ae = document.activeElement;
        if (ae && ae !== document.body && playerTopBar.contains(ae)) { try { ae.blur(); } catch (e) {} }
        playerTopBar.classList.add('idle-hidden');
        if (typeof window.__syncProviderBar === 'function') window.__syncProviderBar();
    }, PLAYER_BAR_IDLE_MS);
}

// Called by the native side on every touch / key press (touches inside the video iframe
// never reach this page, so Android forwards them).
window.__nettrTouch = function () {
    if (_isPlayerOpen()) resetPlayerBarIdle();
};

function showPlayerTopBar() {
    if (playerTopBar) {
        playerTopBar.classList.remove('hidden');
        playerTopBar.style.display = 'flex';
        playerTopBar.style.opacity = '1';
        resetPlayerBarIdle();
    }
}

// ==========================================
// fairyanime Player Toggle (Main / Backup)
// ==========================================

function updateFairyPlayerToggle(show) {
    const btn = document.getElementById('btn-fairy-player-toggle');
    if (!btn) return;
    if (!show) {
        btn.style.display = 'none';
        return;
    }
    btn.style.display = 'inline-flex';
    // อัพเดตข้อความปุ่มให้บอกว่าตอนนี้ใช้ตัวเล่นอะไร
    btn.textContent = state.fairyPlayerMode === 'main' ? '📺 สำรอง' : '⚡ หลัก';
    btn.title = state.fairyPlayerMode === 'main'
        ? 'สลับไปใช้ตัวเล่นสำรอง'
        : 'สลับไปใช้ตัวเล่นหลัก';
}

async function switchFairyPlayer() {
    // การ์ตูน (AnimeRuka / Anime-Waku): สลับระหว่างตัวเล่นหลัก (1) กับสำรอง (2) ของเว็บต้นทาง
    if (state.providerMode) {
        state.fairyPlayerMode = (state.fairyPlayerMode === 'main') ? 'backup' : 'main';
        updateFairyPlayerToggle(true);
        if (window.AndroidBridge) window.AndroidBridge.showToast(state.fairyPlayerMode === 'main' ? 'กำลังสลับไปตัวเล่นหลัก...' : 'กำลังสลับไปตัวเล่นสำรอง...');
        providerPost({ type: 'nettr_select_server', n: state.fairyPlayerMode === 'main' ? 1 : 2 });
        const st = state.selectedEpId ? getPlaybackTime(state.selectedDrama?.url, state.selectedEpId) : null;
        if (st && st.currentTime > 5 && (!st.duration || st.currentTime < st.duration - 20)) {
            state.resumeTarget = Math.floor(st.currentTime);
            state.resumeReached = false;
            state.playStartedAt = Date.now();
            setTimeout(() => startResumePush(null, state.resumeTarget), 1500);
        }
        return;
    }
    // สลับโหมด
    state.fairyPlayerMode = (state.fairyPlayerMode === 'main') ? 'backup' : 'main';
    updateFairyPlayerToggle(true);

    const targetUrl = state.fairyPlayerMode === 'main'
        ? state.fairyPlayerMain
        : state.fairyPlayerBackup;

    if (!targetUrl) {
        if (window.AndroidBridge) window.AndroidBridge.showToast('ไม่พบตัวเล่น' + (state.fairyPlayerMode === 'main' ? 'หลัก' : 'สำรอง'));
        return;
    }

    const label = state.fairyPlayerMode === 'main' ? 'ตัวเล่นหลัก (HD)' : 'ตัวเล่นสำรอง';
    if (window.AndroidBridge) window.AndroidBridge.showToast(`กำลังสลับไป${label}...`);

    playerSpinner.style.display = 'flex';
    playerStatusText.textContent = `กำลังโหลด${label}...`;

    // ตรวจสอบ resume time
    const savedTime = state.selectedEpId
        ? getPlaybackTime(state.selectedDrama?.url, state.selectedEpId)
        : null;
    let fullUrl = targetUrl;
    let resumeOk = false;
    if (savedTime && savedTime.currentTime > 5) {
        if (!savedTime.duration || savedTime.currentTime < savedTime.duration - 20) {
            fullUrl = appendResume(fullUrl, savedTime.currentTime);
            resumeOk = true;
        }
    }

    const miruIframe = recreatePlayerIframe();
    miruIframe.src = fullUrl;
    // เปิดให้เห็นตัวเล่นหลังโหลดเสร็จ (หรือครบ 6 วินาที)
    setTimeout(() => miruIframe.classList.add('ready'), 6000);
    miruIframe.addEventListener('load', () => setTimeout(() => miruIframe.classList.add('ready'), 1200), { once: true });
    if (resumeOk) {
        state.resumeTarget = Math.floor(savedTime.currentTime);
        state.resumeReached = false;
        state.playStartedAt = Date.now();
        startResumePush(miruIframe, state.resumeTarget);
    }

    // Auto-fallback เมื่อสลับตัวเล่นด้วยตนเอง: ถ้าตัวที่เลือกโหลดไม่สำเร็จ ให้ลองอีกฝั่งหนึ่ง
    const otherUrl = state.fairyPlayerMode === 'main' ? state.fairyPlayerBackup : state.fairyPlayerMain;
    let fbTimer = null;
    const doFb = () => {
        if (fbTimer) { clearTimeout(fbTimer); fbTimer = null; }
        if (otherUrl && miruIframe.src !== otherUrl) {
            miruIframe.src = appendResume(otherUrl, savedTime && savedTime.currentTime > 5 ? savedTime.currentTime : 0);
            if (resumeOk) startResumePush(miruIframe, state.resumeTarget);
            miruIframe.onload = null;
            fbTimer = setTimeout(() => { playerSpinner.style.display = 'none'; }, 5000);
        }
    };
    miruIframe.onload = function() {
        if (fbTimer) { clearTimeout(fbTimer); fbTimer = null; }
        if (miruIframe.src && miruIframe.src !== 'about:blank') {
            playerSpinner.style.display = 'none';
        }
    };
    miruIframe.onerror = function() { doFb(); };
    fbTimer = setTimeout(doFb, 8000);
}

// Cleanly recreate iframe to eliminate hardware decoder exhaustion / black screen on rapid switching
function recreatePlayerIframe() {
    ownPlayerReset(); // ตอน/ตัวเล่นใหม่: เริ่มตรวจจับสัญญาณภาพใหม่ทั้งหมด
    ownPlayerArmHint();
    if (ownPlayerAllowed() && ownPlayer.enabled) ownLoadHls().catch(() => {}); // โหลด hls.js ไว้ก่อน ตอนสัญญาณมาจะได้เล่นได้ทันที
    const container = document.getElementById('player-container');
    let oldIframe = document.getElementById('miru-iframe');
    if (oldIframe) {
        oldIframe.src = 'about:blank';
        try {
            if (oldIframe.contentWindow && oldIframe.contentWindow.document) {
                oldIframe.contentWindow.document.write('');
            }
        } catch(e) {}
        oldIframe.remove();
    }
    const newIframe = document.createElement('iframe');
    newIframe.id = 'miru-iframe';
    newIframe.allow = "autoplay; fullscreen; encrypted-media; picture-in-picture";
    newIframe.allowFullscreen = true;
    newIframe.setAttribute('webkitallowfullscreen', 'true');
    newIframe.setAttribute('mozallowfullscreen', 'true');
    newIframe.scrolling = "no";
    newIframe.frameBorder = "0";
    container.insertBefore(newIframe, container.firstChild);
    return newIframe;
}

function updateNextEpisodeButton() {
    if (!btnPlayerNextEp) return;
    const eps = getCurrentEpisodesList();
    if (!eps || eps.length === 0 || !state.selectedEpId) {
        btnPlayerNextEp.style.display = 'none';
        return;
    }
    const idx = eps.findIndex(e => e.id === state.selectedEpId);
    if (idx !== -1 && idx + 1 < eps.length) {
        const nextEp = eps[idx + 1];
        btnPlayerNextEp.style.display = 'inline-flex';
        btnPlayerNextEp.disabled = false;
        btnPlayerNextEp.classList.remove('disabled');
        const span = btnPlayerNextEp.querySelector('span');
        if (span) span.textContent = `(${nextEp.title})`;
    } else {
        btnPlayerNextEp.style.display = 'inline-flex';
        btnPlayerNextEp.disabled = true;
        btnPlayerNextEp.classList.add('disabled');
        const span = btnPlayerNextEp.querySelector('span');
        if (span) span.textContent = 'ตอนสุดท้ายแล้ว';
    }
}

function playNextEpisode() {
    if (!state.selectedDrama || !state.selectedEpId) return;
    const eps = getCurrentEpisodesList();
    if (!eps || eps.length === 0) return;
    const idx = eps.findIndex(e => e.id === state.selectedEpId);
    if (idx !== -1 && idx + 1 < eps.length) {
        const nextEp = eps[idx + 1];
        if (window.AndroidBridge) {
            window.AndroidBridge.showToast(`กำลังเริ่มเล่นตอนต่อไป: ${nextEp.title}`);
        }
        playEpisode(nextEp.id);
    } else {
        if (window.AndroidBridge) {
            window.AndroidBridge.showToast('รับชมจบทุกตอนแล้ว');
        }
    }
}

if (btnPlayerNextEp) {
    btnPlayerNextEp.addEventListener('click', () => {
        playNextEpisode();
    });
}

// Global Message Listener for Video Player Events (Time update & Auto next episode on ended)
window.addEventListener('message', (event) => {
    if (!event.data) return;
    const data = event.data;
    if (data.type === 'nettr_resumed') {
        stopResumePush();
        state.resumeReached = true;
        if (state.revealPlayer) setTimeout(state.revealPlayer, 900);
    } else if (data.type === 'nettr_timeupdate') {
        if (state.selectedDrama && state.selectedEpId && data.currentTime > 0) {
            // While a resume is pending, the video starts at 0:00 for a moment. Don't let those first
            // timeupdates overwrite the saved position (that is how the resume point used to get lost).
            const pending = state.resumeTarget > 5 && !state.resumeReached &&
                (Date.now() - (state.playStartedAt || 0)) < 60000 &&
                data.currentTime < state.resumeTarget - 5;
            if (data.currentTime >= state.resumeTarget - 5) state.resumeReached = true;
            if (!pending) {
                savePlaybackTime(state.selectedDrama.url, state.selectedEpId, data.currentTime, data.duration);
            }
        }
    } else if (data.type === 'nettr_skin_ready') {
        state.skinReady = true;
    } else if (data.type === 'nettr_adjust') {
        // ปัดขึ้น/ลงในตัวเล่น: ปรับความสว่างจอ / เสียงของเครื่องผ่าน Android แล้วส่งระดับใหม่กลับไปให้ตัวเล่นแสดง
        try {
            if (window.AndroidBridge && typeof data.delta === 'number') {
                const v = data.kind === 'bri' ? window.AndroidBridge.adjustBrightness(data.delta)
                                              : window.AndroidBridge.adjustVolume(data.delta);
                if (typeof v === 'number') postToPlayer({ type: 'nettr_level', kind: data.kind, value: v });
            }
        } catch (e) { console.warn('adjust failed', e); }
    } else if (data.type === 'nettr_ended') {
        console.log("[NETTR] Received video ended! Automatically playing next episode...");
        playNextEpisode();
    }
});

// Player servers (tonytonychopper) reject unknown query params -> black screen, so the resume time
// is NOT put in their URL; it is pushed by postMessage instead (see startResumePush).
function appendResume(url, seconds) {
    if (!url || !(seconds > 0) || /tonytonychopper\./.test(url)) return url;
    return url + (url.includes('?') ? '&' : '?') + 'nettr_resume=' + Math.floor(seconds);
}

let _playMsgListener = null;
let _resumePushTimer = null;

function stopResumePush() {
    if (_resumePushTimer) { clearInterval(_resumePushTimer); _resumePushTimer = null; }
}

// Repeatedly tell the player frame (and its nested frames) where to resume until the seek is confirmed.
function startResumePush(iframe, seconds) {
    stopResumePush();
    if ((!iframe && !state.providerMode) || !(seconds > 5)) return;
    let tries = 0;
    _resumePushTimer = setInterval(() => {
        tries++;
        if (tries > 80) { stopResumePush(); return; }
        if (state.providerMode) { providerPost({ type: 'nettr_resume', time: seconds }); return; }
        try {
            iframe.contentWindow && iframe.contentWindow.postMessage({ type: 'nettr_resume', time: seconds }, '*');
        } catch (e) {}
    }, 750);
}

// โหมดครอบตัวเล่นเว็บ: บอกสคริปต์ในกรอบตัวเล่น (และกรอบซ้อน) ให้ใส่แถบควบคุม NETTR ทับ <video> ของเว็บ
// ส่งซ้ำจนกว่ากรอบจะโหลดเสร็จ (ส่งซ้ำได้ ไม่มีผลข้างเคียง)
let _skinPushTimer = null;
function skinWanted() {
    // ซีรี่ย์: โหมดครอบ = เมื่อไม่ได้เปิดตัวเล่นดึงลิงก์ / การ์ตูน: ตามสวิตช์ skinAnime (ค่าเริ่มต้น เปิด)
    return ownPlayerAllowed() ? !ownPlayer.enabled : state.skinAnime !== false;
}
function skinPostOnce(on) {
    const msg = { type: 'nettr_skin', on: !!on, tv: (typeof IS_TV !== 'undefined' && IS_TV) };
    if (state.providerMode) { providerPost(msg); return; }
    try {
        const f = document.getElementById('miru-iframe');
        if (f && f.contentWindow) f.contentWindow.postMessage(msg, '*');
    } catch (e) {}
}
function stopSkinPush() {
    if (_skinPushTimer) { clearTimeout(_skinPushTimer); _skinPushTimer = null; }
}
// ส่งซ้ำเรื่อยๆ ตลอดที่ตัวเล่นเปิดอยู่ (หน้าตัวเล่นอาจโหลดใหม่/สลับเซิร์ฟเวอร์/เปลี่ยนเป็นหน้าเว็บจริง กรอบใหม่ต้องได้รับอีกครั้ง)
function startSkinPush() {
    stopSkinPush();
    if (!skinWanted()) return;
    let tries = 0;
    const tick = () => {
        if (!_isPlayerOpen()) { _skinPushTimer = null; return; }
        tries++;
        if (skinWanted()) skinPostOnce(true);
        // 45 วิแล้วยังไม่มีตัวเล่น NETTR ขึ้น (ไม่เจอวิดีโอหลัก / เว็บนี้ยังไม่รองรับ) -> บอกครั้งเดียว ผู้ใช้จะรู้ว่าต้องส่งชื่อเรื่อง/แหล่งมาให้ปรับ
        if (!state.skinReady && !state.skinWarned && Date.now() - (state.skinOpenedAt || Date.now()) > 45000) {
            state.skinWarned = true;
            try { miniToast('ตัวเล่นนี้ยังไม่ติดท่าทาง NETTR — ใช้ปุ่มของเว็บไปก่อน', 4000); } catch (e) {}
        }
        _skinPushTimer = setTimeout(tick, tries > 90 ? 3000 : 700);
    };
    _skinPushTimer = setTimeout(tick, 700);
}

// ---- Anime provider overlay (native WebView behind the app page) ----
function setProviderMode(on) {
    state.providerMode = !!on;
    document.body.classList.toggle('provider-mode', !!on);
    document.documentElement.classList.toggle('provider-mode', !!on);
    if (!on && window.AndroidBridge && window.AndroidBridge.closeProviderPlayer) {
        try { window.AndroidBridge.closeProviderPlayer(); } catch (e) {}
    }
    if (on) startProviderBarSync(); else stopProviderBarSync();
}
function providerPost(msg) {
    try { window.AndroidBridge.providerPost(JSON.stringify(msg)); } catch (e) {}
}
// Tell Android which top strip belongs to the app (touches there go to the app bar, the rest to the player)
let _providerBarTimer = null;
let _lastProviderBarPx = -1;
function startProviderBarSync() {
    stopProviderBarSync();
    const sync = () => {
        if (!window.AndroidBridge || !window.AndroidBridge.setProviderBar) return;
        let px = 0;
        if (_isDrawerOpen()) px = 100000;
        else if (playerTopBar && !playerTopBar.classList.contains('idle-hidden')) {
            px = Math.ceil(playerTopBar.getBoundingClientRect().bottom * (window.devicePixelRatio || 1));
        }
        if (px === _lastProviderBarPx) return; // don't cross the JS bridge when nothing changed
        _lastProviderBarPx = px;
        window.AndroidBridge.setProviderBar(px);
    };
    _lastProviderBarPx = -1;
    window.__syncProviderBar = sync;
    sync();
    _providerBarTimer = setInterval(sync, 500);
}
function stopProviderBarSync() {
    if (_providerBarTimer) { clearInterval(_providerBarTimer); _providerBarTimer = null; }
    window.__syncProviderBar = null;
}

async function playEpisode(epId) {
    if (!state.selectedDrama) return;
    const eps = getCurrentEpisodesList();
    const ep = eps.find(e => e.id === epId);
    if (!ep) return;

    // ยกเลิกคำสั่งเล่นก่อนหน้าที่ยังโหลดค้างอยู่ (กันลิงก์เก่าโผล่มาเล่นทับ)
    const token = ++state.playToken;
    setProviderMode(false);

    // Reset ตัวเล่นเป็นหลัก (main) ทุกครั้งที่เลือกตอนใหม่ (fairyanime)
    state.fairyPlayerMode = 'main';
    state.fairyPlayerMain = null;
    state.fairyPlayerBackup = null;
    state.fairyWatchUrl = null;
    updateFairyPlayerToggle(false); // ซ่อนก่อน จะแสดงหลัง fetch

    state.selectedEpId = epId;
    markEpisodeWatched(state.selectedDrama.url, epId);
    saveDramaProgress(state.selectedDrama.url, epId, ep.title, state.activeAudioTrack);
    addToHistory(state.selectedDrama, ep.title);

    // Check saved playback position for this episode
    const savedTime = getPlaybackTime(state.selectedDrama.url, epId);
    let resumeQuery = '';
    let resumeLabel = '';
    if (savedTime && savedTime.currentTime > 5) {
        if (!savedTime.duration || savedTime.currentTime < savedTime.duration - 20) {
            resumeQuery = '&nettr_resume=' + Math.floor(savedTime.currentTime);
            resumeLabel = ` - นาทีที่ ${formatTime(savedTime.currentTime)}`;
        }
    }

    // Remember the resume target so early 0:00 updates don't overwrite the saved position
    state.resumeTarget = resumeQuery ? Math.floor(savedTime.currentTime) : 0;
    state.resumeReached = false;
    state.skinReady = false; state.skinWarned = false; state.skinOpenedAt = Date.now();
    state.playStartedAt = Date.now();

    // Update UI progress indicators immediately
    renderEpisodesForActiveTrack();
    const progressBadge = document.getElementById('detail-progress-badge');
    const progressText = document.getElementById('detail-progress-text');
    const btnResumePlay = document.getElementById('btn-resume-play');
    const btnResumeText = document.getElementById('btn-resume-text');
    if (progressBadge) {
        progressBadge.style.display = 'inline-flex';
        progressText.textContent = `ดูถึง: ${ep.title} (${state.activeAudioTrack})${resumeLabel}`;
    }
    if (btnResumePlay) {
        btnResumePlay.style.display = 'flex';
        btnResumeText.textContent = `รับชมต่อ (${ep.title}${resumeLabel})`;
        btnResumePlay.onclick = () => playEpisode(epId);
    }

    // Update Next Episode Button
    updateNextEpisodeButton();

    // Open Player View & Request Fullscreen
    playerModal.style.display = 'flex';
    document.body.classList.add('player-open');
    if (window.AndroidBridge && window.AndroidBridge.setFullscreen) {
        window.AndroidBridge.setFullscreen(true);
    }

    showPlayerTopBar();

    playerDramaTitle.textContent = `${state.selectedDrama.title} · ${ep.title}`;
    if (playerEpTitle) playerEpTitle.textContent = ep.title;
    if (playerTrackBadge) playerTrackBadge.textContent = state.activeAudioTrack;

    playerSpinner.style.display = 'flex';
    playerStatusText.textContent = resumeQuery 
        ? `กำลังโหลดและเล่นต่อจากเวลาเดิม${resumeLabel}...` 
        : 'กำลังโหลดและเริ่มเล่นอัตโนมัติ (HD)...';

    // Fresh iframe instance to prevent memory leaks and black screen
    const miruIframe = recreatePlayerIframe();
    startSkinPush();

    try {
        const playerUrl = await fetchPlayerUrl(
            state.selectedDrama.url,
            epId,
            state.selectedDrama.nonce,
            token
        );
        if (token !== state.playToken || !playerUrl) return; // ถูกปิด/เปลี่ยนตอนระหว่างรอ

        const isAnimeProvider = state.selectedDrama.source === 'animeruka' || state.selectedDrama.source === 'animewaku';
        let fullUrl = playerUrl;
        if (resumeQuery) fullUrl = appendResume(playerUrl, state.resumeTarget);

        // Movie provider: open the original NUNG2-HDD detail page in the native provider WebView.
        // Some movie embeds validate their parent/referrer and refuse to play when isolated in our iframe.
        if (state.selectedDrama.source === 'nung2hdd' && window.AndroidBridge && window.AndroidBridge.openProviderPlayer) {
            setProviderMode(true);
            playerSpinner.style.display = 'none';
            window.AndroidBridge.openProviderPlayer(state.selectedDrama.url);
            if (resumeQuery) startResumePush(null, state.resumeTarget);
            return;
        }

        // AnimeRuka / Anime-Waku: open the episode page as a real top-level page in a native WebView
        // placed behind this page (embedded players check their parent page, which breaks inside our iframe).
        // The app top bar stays on top; autoplay / resume / time tracking come through player_inject.js.
        if (isAnimeProvider && window.AndroidBridge && window.AndroidBridge.openProviderPlayer) {
            setProviderMode(true);
            state.fairyPlayerMode = 'main';
            updateFairyPlayerToggle(true); // ปุ่ม 📺 สำรอง / ⚡ หลัก บนแถบบน
            playerSpinner.style.display = 'none';
            window.AndroidBridge.openProviderPlayer(playerUrl);
            if (resumeQuery) startResumePush(null, state.resumeTarget);
            return;
        }
        console.log("Starting autoplay on NETTR HD player:", fullUrl);
        miruIframe.src = fullUrl;
        if (resumeQuery) startResumePush(miruIframe, state.resumeTarget);

        // เปิดตัวเล่นขึ้นมาแสดงทันทีเมื่อพร้อม (เริ่มเล่น / โหลดเสร็จ)
        const revealPlayer = () => {
            if (token !== state.playToken) return;
            miruIframe.classList.add('ready');
            playerSpinner.style.display = 'none'; // ซ่อนวงกลมโหลด แสดงตัวเล่นทันที
        };
        state.revealPlayer = revealPlayer;
        if (!isAnimeProvider) {
            miruIframe.addEventListener('load', () => setTimeout(revealPlayer, 100), { once: true });
            setTimeout(revealPlayer, 800); // แสดงตัวเล่นทันทีใน 800ms เผื่อเหตุการณ์ load ช้า
        } else {
            miruIframe.style.opacity = '';
            miruIframe.style.pointerEvents = '';
            miruIframe.addEventListener('load', () => setTimeout(revealPlayer, 200), { once: true });
            setTimeout(revealPlayer, 1500);
        }

        // Auto-fallback: if the main player (f/) never really starts playing, switch to the backup (v/).
        // With the injected agent we know when real playback starts (nettr_playing / nettr_timeupdate),
        // so a black screen is detected even though the iframe "loaded" fine.
        const agentActive = !!(window.AndroidBridge && window.AndroidBridge.supportsDocStart && window.AndroidBridge.supportsDocStart());
        let fallbackTimer = null;
        if (_playMsgListener) window.removeEventListener('message', _playMsgListener);
        _playMsgListener = (ev) => {
            const t = ev.data && ev.data.type;
            if (t !== 'nettr_playing' && t !== 'nettr_timeupdate') return;
            if (fallbackTimer) { clearTimeout(fallbackTimer); fallbackTimer = null; }
            if (!resumeQuery) {
                revealPlayer();
                window.removeEventListener('message', _playMsgListener);
                _playMsgListener = null;
            } else if (t === 'nettr_timeupdate' && state.resumeReached) {
                // เล่นต่อ: รอให้วิดีโอเล่นนิ่งที่เวลาเดิมสักครู่ ค่อยเปิดให้เห็น (กันเห็นแผงของตัวเล่นที่โผล่ช่วงกระโดดเวลา)
                setTimeout(revealPlayer, 900);
                window.removeEventListener('message', _playMsgListener);
                _playMsgListener = null;
            }
        };
        window.addEventListener('message', _playMsgListener);

        // แผนสำรองสุดท้าย (FairyAnime): ถ้า f/ และ v/ ในแอปไม่เล่น (จอดำ) ให้เปิดหน้าเว็บ /watch/ จริงเป็นหน้าบนสุด
        // ตัวเล่นจะมีหน้าแม่เป็น fairyanime.net เหมือนในเบราว์เซอร์ ซึ่งเล่นได้ปกติ
        const openFairyWebPlayer = () => {
            if (fallbackTimer) { clearTimeout(fallbackTimer); fallbackTimer = null; }
            if (token !== state.playToken || ownPlayer.active) return;
            if (!isFairyItem(state.selectedDrama) || !state.fairyWatchUrl) return;
            if (!(window.AndroidBridge && window.AndroidBridge.openProviderPlayer)) return;
            console.log("Auto-fallback to FairyAnime web page:", state.fairyWatchUrl);
            if (window.AndroidBridge.showToast) window.AndroidBridge.showToast('กำลังเปิดตัวเล่นจากหน้าเว็บ FairyAnime...');
            miruIframe.src = 'about:blank'; // หยุดเสียง/ดีโค้ดเดอร์ของ iframe เดิม
            setProviderMode(true);
            updateFairyPlayerToggle(false); // ปุ่มหลัก/สำรองใช้กับโหมดนี้ไม่ได้
            playerSpinner.style.display = 'none';
            window.AndroidBridge.openProviderPlayer(state.fairyWatchUrl);
            if (resumeQuery) startResumePush(null, state.resumeTarget);
        };

        const tryFallback = () => {
            if (fallbackTimer) { clearTimeout(fallbackTimer); fallbackTimer = null; }
            if (token !== state.playToken) return;
            if (ownPlayer.active) return; // ตัวเล่น NETTR กำลังเล่นอยู่ ไม่ต้องสลับเป็นเซิร์ฟเวอร์สำรอง
            const backup = state.fairyPlayerBackup;
            if (backup && state.fairyPlayerMode !== 'backup' && miruIframe.src !== backup) {
                console.log("Auto-fallback to backup server:", backup);
                state.fairyPlayerMode = 'backup';
                updateFairyPlayerToggle(true);
                playerSpinner.style.display = 'flex';
                playerStatusText.textContent = 'ตัวเล่นหลักไม่เล่น กำลังสลับไปตัวเล่นสำรอง...';
                miruIframe.src = appendResume(backup, resumeQuery ? state.resumeTarget : 0);
                if (resumeQuery) startResumePush(miruIframe, state.resumeTarget);
                // สำรองก็ไม่เล่นภายใน 10 วินาที -> เปิดหน้าเว็บจริง (ถ้าไม่ใช่ FairyAnime ก็แค่ปิดวงโหลด)
                fallbackTimer = setTimeout(() => {
                    if (isFairyItem(state.selectedDrama) && agentActive) openFairyWebPlayer();
                    else playerSpinner.style.display = 'none';
                }, 10000);
            } else if (isFairyItem(state.selectedDrama) && agentActive) {
                openFairyWebPlayer(); // ไม่มีเซิร์ฟเวอร์สำรองให้ลอง
            }
        };

        miruIframe.onload = function() {
            if (miruIframe.src && miruIframe.src !== 'about:blank') {
                if (!agentActive && fallbackTimer) { clearTimeout(fallbackTimer); fallbackTimer = null; }
                if (!agentActive) playerSpinner.style.display = 'none';
                else if (!resumeQuery) setTimeout(() => { playerSpinner.style.display = 'none'; }, 2500);
            }
        };
        miruIframe.onerror = function() {
            tryFallback();
        };

        fallbackTimer = setTimeout(tryFallback, agentActive ? 8000 : 5000);

    } catch (err) {
        if (token !== state.playToken) return;
        console.error("Player load error:", err);
        playerStatusText.textContent = 'ไม่สามารถโหลดตอนที่เลือกได้ กรุณาลองใหม่อีกครั้ง' + (err && err.message ? ' — ' + err.message : '');
    }
}

// In-Player Episode Drawer
document.getElementById('btn-episodes-drawer-toggle').addEventListener('click', (e) => {
    e.stopPropagation();
    if (!state.selectedDrama) return;

    // Toggle: ถ้าเปิดอยู่แล้ว ให้ปิดทันที
    if (epDrawer.style.display === 'flex') {
        epDrawer.style.display = 'none';
        return;
    }

    showPlayerTopBar();

    drawerAudioTabs.innerHTML = '';
    const tabKeys = Object.keys(state.selectedDrama.audioGroups || {});
    if (tabKeys.length > 0) {
        tabKeys.forEach(tName => {
            const tabBtn = document.createElement('button');
            tabBtn.className = 'audio-btn' + (tName === state.activeAudioTrack ? ' active' : '');
            tabBtn.textContent = tName;
            tabBtn.tabIndex = 0;
            tabBtn.addEventListener('click', () => {
                drawerAudioTabs.querySelectorAll('.audio-btn').forEach(b => b.classList.remove('active'));
                tabBtn.classList.add('active');
                state.activeAudioTrack = tName;
                playerTrackBadge.textContent = tName;
                renderDrawerEpisodes();
            });
            drawerAudioTabs.appendChild(tabBtn);
        });
    }

    renderDrawerEpisodes();
    epDrawer.style.display = 'flex';
    if (IS_TV || document.body.classList.contains('keynav')) {
        const cur = drawerEpList.querySelector('.drawer-ep-item.active') || drawerEpList.querySelector('.drawer-ep-item');
        if (cur) { cur.focus(); try { cur.scrollIntoView({ block: 'center' }); } catch (e) {} }
    }
});

// ปิด drawer เมื่อคลิกด้านนอก (พื้นที่สีดำของ playerModal ที่ไม่ใช่ตัว drawer)
playerModal.addEventListener('click', (e) => {
    if (epDrawer.style.display === 'flex' && !epDrawer.contains(e.target)) {
        epDrawer.style.display = 'none';
    }
});

// กัน click ภายใน drawer ทะลุออกไปปิดตัวเอง
epDrawer.addEventListener('click', (e) => {
    e.stopPropagation();
});

function renderDrawerEpisodes() {
    drawerEpList.innerHTML = '';
    const eps = getCurrentEpisodesList();
    eps.forEach(ep => {
        const item = document.createElement('div');
        item.className = 'drawer-ep-item' + (ep.id === state.selectedEpId ? ' active' : '');
        item.tabIndex = 0;
        item.innerHTML = `<span>${ep.title}</span>`;
        item.addEventListener('click', () => {
            epDrawer.style.display = 'none';
            playEpisode(ep.id);
        });
        item.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                epDrawer.style.display = 'none';
                playEpisode(ep.id);
            }
        });
        drawerEpList.appendChild(item);
    });
}

document.getElementById('btn-close-drawer').addEventListener('click', () => {
    epDrawer.style.display = 'none';
    showPlayerTopBar();
});

function closePlayer() {
    try { if (window.AndroidBridge && window.AndroidBridge.resetBrightness) window.AndroidBridge.resetBrightness(); } catch (e) {}
    setProviderMode(false);
    state.playToken++; // ยกเลิกการโหลดลิงก์ที่ยังค้างอยู่ ไม่ให้เด้งมาเล่นหลังปิด
    ownPlayerReset();
    state.fairyPlayerMain = null;
    state.fairyPlayerBackup = null;
    if (_playMsgListener) { window.removeEventListener('message', _playMsgListener); _playMsgListener = null; }
    let iframe = document.getElementById('miru-iframe');
    if (iframe) {
        iframe.src = 'about:blank';
        try {
            if (iframe.contentWindow && iframe.contentWindow.document) {
                iframe.contentWindow.document.write('');
            }
        } catch(e) {}
    }
    stopResumePush();
    playerModal.style.display = 'none';
    document.body.classList.remove('player-open');
    epDrawer.style.display = 'none';
    if (window.AndroidBridge && window.AndroidBridge.setFullscreen) {
        window.AndroidBridge.setFullscreen(false);
    }
    if (state.directMoviePlay) {
        // เข้าตัวเล่นตรงจากการ์ดหนัง: ปิดแล้วกลับไปรายการหนัง (ไม่มีหน้ารายละเอียดค้าง)
        state.directMoviePlay = false;
        setTimeout(() => { try { restoreNavFocus(); } catch (e) {} }, 80);
        return;
    }
    if (document.body.classList.contains('keynav')) {
        setTimeout(() => {
            const rb = document.getElementById('btn-resume-play');
            const pf = document.getElementById('btn-play-first');
            const target = (rb && rb.getBoundingClientRect().width > 0) ? rb : pf;
            if (target) { try { target.focus({ preventScroll: true }); } catch (e) {} }
        }, 80);
    }
}

document.getElementById('btn-player-back').addEventListener('click', closePlayer);
// Called by Android when the provider overlay player is closed (back button)
window.__providerClosed = function () { closePlayer(); };

document.getElementById('btn-close-detail').addEventListener('click', () => {
    document.getElementById('detail-page').style.display = 'none';
    restoreNavFocus();
});

document.getElementById('btn-toggle-fav').addEventListener('click', () => {
    if (state.selectedDrama) {
        toggleFavorite(state.selectedDrama);
        const isFav = state.favorites.some(f => f.url === state.selectedDrama.url);
        document.getElementById('btn-toggle-fav').classList.toggle('active', isFav);
    }
});

// ==========================================
// Navigation & Global Events
// ==========================================

document.querySelectorAll('.nav-item').forEach(btn => {
    btn.addEventListener('click', () => {
        switchTab(btn.dataset.tab);
    });
});


// ==========================================
// Movie tab: NUNG2-HDD (default category = Thai movies)
// ==========================================
state.currentMovieCategory = 'movie-thai';
state.currentMoviePage = 1;
state.isMovieLoading = false;
state.movies = [];
const movieGrid = document.getElementById('movie-grid');
const movieCountBadge = document.getElementById('movie-item-count');
const movieSectionTitle = document.getElementById('movie-section-title');
const movieLoadMoreBtn = document.getElementById('btn-movie-load-more');

async function loadMovieDramas(append = false) {
    if (state.isMovieLoading) return;
    const category = state.currentMovieCategory || 'movie-thai';
    const page = state.currentMoviePage || 1;

    if (page === 1 && !append) {
        const cached = getCachedCategory(category);
        if (cached && cached.length) {
            state.movies = cached;
            renderDramaCards(cached, movieGrid, false);
            if (movieCountBadge) movieCountBadge.textContent = `${cached.length} เรื่อง (อัปเดต)`;
        }
    }

    state.isMovieLoading = true;
    if (movieCountBadge && (!state.movies || !state.movies.length)) {
        movieCountBadge.textContent = 'กำลังโหลด...';
    }
    if (movieLoadMoreBtn) movieLoadMoreBtn.disabled = true;

    try {
        const list = await fetchNung2HddMovies(category, page);
        if (append) {
            const existing = new Set((state.movies || []).map(x => x.url));
            const fresh = list.filter(x => !existing.has(x.url));
            state.movies = (state.movies || []).concat(fresh);
            if (fresh.length) renderDramaCards(fresh, movieGrid, true);
        } else {
            state.movies = list;
            renderDramaCards(list, movieGrid, false);
        }
        if (movieCountBadge) {
            movieCountBadge.textContent = state.movies.length
                ? `${state.movies.length} เรื่อง`
                : 'ไม่พบรายการ · ลองรีเฟรช';
        }
        if (movieLoadMoreBtn) movieLoadMoreBtn.style.display = list.length ? '' : 'none';
    } catch (err) {
        console.error('Load Nung2-HDD movies error:', err);
        if (movieCountBadge) movieCountBadge.textContent = 'โหลดข้อมูลไม่สำเร็จ';
        if (!state.movies.length && movieGrid) {
            movieGrid.innerHTML = '<div class="empty-state">ไม่สามารถโหลดหนังไทยได้ กรุณาลองกดรีเฟรชอีกครั้ง</div>';
        }
    } finally {
        state.isMovieLoading = false;
        if (movieLoadMoreBtn) movieLoadMoreBtn.disabled = false;
    }
}

document.querySelectorAll('#movie-chips .chip').forEach(chip => {
    chip.addEventListener('click', () => {
        document.querySelectorAll('#movie-chips .chip').forEach(c => c.classList.remove('active'));
        chip.classList.add('active');
        state.currentMovieCategory = chip.dataset.cat || 'movie-thai';
        state.currentMoviePage = 1;
        state.movies = [];
        if (movieSectionTitle) movieSectionTitle.textContent = chip.textContent.trim();
        if (movieGrid) movieGrid.scrollTop = 0;
        loadMovieDramas(false);
    });
});
if (movieLoadMoreBtn) {
    movieLoadMoreBtn.addEventListener('click', () => {
        if (state.isMovieLoading) return;
        state.currentMoviePage++;
        loadMovieDramas(true);
    });
}

function switchTab(tabId) {
    document.querySelectorAll('.nav-item').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.tab-page').forEach(p => p.classList.remove('active'));

    document.querySelector(`.nav-item[data-tab="${tabId}"]`)?.classList.add('active');
    document.getElementById(tabId)?.classList.add('active');
    state.currentTab = tabId;
    if (tabId === 'tab-home' || tabId === 'tab-anime' || tabId === 'tab-movies') state.lastBrowseTab = tabId;

    if (tabId === 'tab-favorites') {
        renderFavorites();
    } else if (tabId === 'tab-history') {
        renderHistory();
    } else if (tabId === 'tab-home') {
        if (!state.dramas || state.dramas.length === 0) loadHomeDramas(false);
    } else if (tabId === 'tab-anime') {
        if (!state.animes || state.animes.length === 0) loadAnimeDramas(false);
    } else if (tabId === 'tab-movies') {
        if (!state.movies || state.movies.length === 0) loadMovieDramas(false);
    }
}

function renderFavorites() {
    favCountEl.textContent = `${state.favorites.length} เรื่อง`;
    renderDramaCards(state.favorites, favoritesGrid, false);
}

function renderHistory() {
    historyCountEl.textContent = `${state.history.length} เรื่อง`;
    renderDramaCards(state.history, historyGrid, false);
}

document.querySelectorAll('#category-chips .chip').forEach(chip => {
    chip.addEventListener('click', () => {
        document.querySelectorAll('#category-chips .chip').forEach(c => c.classList.remove('active'));
        chip.classList.add('active');
        state.currentCategory = chip.dataset.cat;
        state.currentPage = 1;
        document.getElementById('section-title').textContent = chip.textContent;
        loadHomeDramas(false);
    });
});

// Anime tab chips (แยกออกจาก home chips)
// Anime genre directory: shared genre slugs from AnimeRuka and FairyAnime
const FAIRY_ANIME_GENRES = [
 ['Action','ต่อสู้','action'],['Action Adventure','','action-adventure'],['Action Mystery','','action-mystery'],['Adult Cast','','adult-cast'],['Adventure','ผจญภัย','adventure'],['Adventure Drama','','adventure-drama'],['Animation','อนิเมชั่น','animation'],['Boys Love','ชายxชาย','boys-love'],['Cars','รถ','cars'],['Comedy','ตลก','comedy'],['Crime','อาชญากรรม','crime'],['Dementia','คลุ้มคลั่ง','dementia'],['Demons','ปีศาจ','demons'],['Drama','ดราม่า','drama'],['Drama Fantasy','','drama-fantasy'],['Ecchi','หื่น','ecchi'],['Family','ครอบครัว','family'],['Fantasy','แฟนตาซี','fantasy'],['Game','เกม','game'],['Girls Love','','girls-love'],['Gourmet','','gourmet'],['Harem','ฮาเร็ม','harem'],['Hentai','ลามก','hentai'],['Historical','ประวัติศาสตร์','historical'],['History','','history'],['Horror','หลอน','horror'],['Idol','ไอดอล','idol'],['Isekai','ต่างโลก','isekai'],['Josei','สำหรับผู้หญิง','josei'],['Kids','สำหรับเด็ก','kids'],['Magic','เวทย์มนต์','magic'],['Mahou Shoujo','Mahou Shoujo','mahou-shoujo'],['Martial Arts','ศิลปะการต่อสู้','martial-arts'],['Mecha','หุ่นยนต์','mecha'],['Medical','','medical'],['Military','ทหาร','military'],['Music','เพลง','music'],['Musical','','musical'],['Mystery','ลึกลับ','mystery'],['Mythology','','mythology'],['Parody','ล้อเลียน','parody'],['Police','ตำรวจ','police'],['Psychological','จิตวิทยา','psychological'],['Racing','','racing'],['Reincarnation','','reincarnation'],['Romance','โรแมนติก','romance'],['Romoance','โรแมนติก','romoance'],['Samurai','ซามูไร','samurai'],['School','โรงเรียน','school'],['Sci-Fi','วิทยาศาสตร์','sci-fi'],['Seinen','วัยรุ่น','seinen'],['Shonen','','shonen'],['Short','เรื่องสั้น','short'],['Shoujo','สาวน้อย','shoujo'],['Shoujo Ai','ยูริ','shoujo-ai'],['Shounen','เด็กผู้ชาย','shounen'],['Shounen Ai','ชายxชาย','shounen-ai'],['Slice of Life','ชีวิตประจำวัน','slice-of-life'],['Space','อวกาศ','space'],['Sport','กีฬา','sport'],['Sports','กีฬา','sports'],['Strategy Game','','strategy-game'],['Super Power','พลังพิเศษ','super-power'],['Supernatural','เหนือธรรมชาติ','supernatural'],['Suspense','','suspense'],['Team Sports','กีฬา','team-sports'],['Test','Test','test'],['Thriller','ตื่นเต้น','thriller'],['Time Travel','','time-travel'],['Tokusatsu','หนังแนวแปลงร่าง','tokusatsu'],['Vampire','แวมไพร์','vampire'],['War','','war'],['Work Life','ทำงานประจำ','work-life'],['Wuxia','ยุทธจักร','wuxia'],['Yaoi','ยาโอย','yaoi'],['Yuri','ยูริ','yuri']
];
const animeListView = document.getElementById('anime-list-view');
const animeGenreView = document.getElementById('anime-genre-view');
const animeGenreGrid = document.getElementById('anime-genre-grid');
function showAnimeGenreDirectory() {
 if (animeListView) animeListView.style.display = 'none';
 if (animeGenreView) animeGenreView.style.display = 'block';
 if (animeGenreGrid && !animeGenreGrid.dataset.ready) {
  animeGenreGrid.innerHTML = FAIRY_ANIME_GENRES.map(([en,th,slug]) => `<button type="button" class="genre-option" data-genre="${slug}"><span class="genre-option-name">${en}</span>${th ? `<span class="genre-option-th">${th}</span>` : ''}<span class="genre-option-arrow">›</span></button>`).join('');
  animeGenreGrid.dataset.ready = '1';
 }
}
function hideAnimeGenreDirectory() {
 if (animeGenreView) animeGenreView.style.display = 'none';
 if (animeListView) animeListView.style.display = 'block';
}
document.getElementById('btn-open-genres')?.addEventListener('click', showAnimeGenreDirectory);
document.getElementById('btn-back-from-genres')?.addEventListener('click', hideAnimeGenreDirectory);
animeGenreGrid?.addEventListener('click', event => {
 const option = event.target.closest('.genre-option'); if (!option) return;
 const genre = FAIRY_ANIME_GENRES.find(item => item[2] === option.dataset.genre);
 state.currentAnimeCategory = `anime-genre-${option.dataset.genre}`;
 state.currentAnimePage = 1; state.animes = [];
 document.querySelectorAll('#anime-chips .chip').forEach(c => c.classList.remove('active'));
 if (animeSectionTitle) animeSectionTitle.textContent = `แนว ${genre[0]}${genre[1] ? ` · ${genre[1]}` : ''}`;
 hideAnimeGenreDirectory(); loadAnimeDramas(false);
});

// Anime tab chips (ทั้งหมด / ซับไทย / พากย์ไทย)
document.querySelectorAll('#anime-chips .chip[data-cat]').forEach(chip => {
    chip.addEventListener('click', () => {
        document.querySelectorAll('#anime-chips .chip').forEach(c => c.classList.remove('active'));
        chip.classList.add('active');
        hideAnimeGenreDirectory();
        state.currentAnimeCategory = chip.dataset.cat;
        state.currentAnimePage = 1;
        state.animes = [];
        if (animeSectionTitle) animeSectionTitle.textContent = chip.textContent;
        loadAnimeDramas(false);
    });
});

// Fix: home chips should only be in #category-chips (not anime-chips)
document.querySelectorAll('#category-chips .chip').forEach(chip => {
    // override the generic .chip listener above for home chips
    chip.onclick = () => {
        document.querySelectorAll('#category-chips .chip').forEach(c => c.classList.remove('active'));
        chip.classList.add('active');
        state.currentCategory = chip.dataset.cat;
        state.currentPage = 1;
        document.getElementById('section-title').textContent = chip.textContent;
        loadHomeDramas(false);
    };
});

loadMoreBtn.addEventListener('click', () => {
    state.currentPage++;
    loadHomeDramas(true);
});

// Anime load more button
if (animeLoadMoreBtn) {
    animeLoadMoreBtn.addEventListener('click', () => {
        state.currentAnimePage++;
        loadAnimeDramas(true);
    });
}

// Automatic Infinite Scrolling
const contentContainer = document.querySelector('.content-container');
let isInfiniteScrollThrottled = false;

function handleInfiniteScroll() {
    if (state.isLoading || isInfiniteScrollThrottled) return;
    // โหมดรีโมท/คีย์บอร์ด: ไม่โหลดต่ออัตโนมัติ (ไม่งั้นรายการงอกไม่หยุด กดลงไปเมนูล่างไม่ได้)
    // ให้กดปุ่ม "โหลดเพิ่มเติม" เองเมื่อต้องการ
    if (document.body.classList.contains('keynav')) return;

    if (state.currentTab === 'tab-home') {
        if (!state.dramas || state.dramas.length === 0) return;
        const scrollBottom = contentContainer.scrollHeight - contentContainer.scrollTop - contentContainer.clientHeight;
        if (scrollBottom < 450) {
            isInfiniteScrollThrottled = true;
            state.currentPage++;
            loadMoreBtn.textContent = 'กำลังโหลดเพิ่มเติม...';
            loadHomeDramas(true).finally(() => {
                loadMoreBtn.textContent = 'โหลดเพิ่มเติม';
                setTimeout(() => { isInfiniteScrollThrottled = false; }, 800);
            });
        }
    } else if (state.currentTab === 'tab-anime') {
        if (!state.animes || state.animes.length === 0) return;
        const scrollBottom = contentContainer.scrollHeight - contentContainer.scrollTop - contentContainer.clientHeight;
        if (scrollBottom < 450) {
            isInfiniteScrollThrottled = true;
            state.currentAnimePage++;
            if (animeLoadMoreBtn) animeLoadMoreBtn.textContent = 'กำลังโหลดเพิ่มเติม...';
            loadAnimeDramas(true).finally(() => {
                if (animeLoadMoreBtn) animeLoadMoreBtn.textContent = 'โหลดเพิ่มเติม';
                setTimeout(() => { isInfiniteScrollThrottled = false; }, 800);
            });
        }
    } else if (state.currentTab === 'tab-movies') {
        if (!state.movies || state.movies.length === 0 || state.isMovieLoading) return;
        const scrollBottom = contentContainer.scrollHeight - contentContainer.scrollTop - contentContainer.clientHeight;
        if (scrollBottom < 450) {
            isInfiniteScrollThrottled = true;
            state.currentMoviePage++;
            if (movieLoadMoreBtn) movieLoadMoreBtn.textContent = 'กำลังโหลดเพิ่มเติม...';
            loadMovieDramas(true).finally(() => {
                if (movieLoadMoreBtn) movieLoadMoreBtn.textContent = 'โหลดเพิ่มเติม';
                setTimeout(() => { isInfiniteScrollThrottled = false; }, 800);
            });
        }
    }
}

if (contentContainer) {
    // At most one check per animation frame (reading scrollHeight on every scroll event forces layout)
    let _scrollTick = false;
    contentContainer.addEventListener('scroll', () => {
        if (_scrollTick) return;
        _scrollTick = true;
        requestAnimationFrame(() => { _scrollTick = false; handleInfiniteScroll(); });
    }, { passive: true });
}

// IntersectionObserver on loadMoreBtn for instant detection when scrolled into view
if ('IntersectionObserver' in window && loadMoreBtn) {
    const observer = new IntersectionObserver((entries) => {
        entries.forEach(entry => {
            if (entry.isIntersecting && state.currentTab === 'tab-home' && !state.isLoading && state.dramas.length > 0) {
                handleInfiniteScroll();
            }
        });
    }, { root: contentContainer, rootMargin: '350px' });
    observer.observe(loadMoreBtn);
}

if ('IntersectionObserver' in window && animeLoadMoreBtn) {
    const animeObserver = new IntersectionObserver((entries) => {
        entries.forEach(entry => {
            if (entry.isIntersecting && state.currentTab === 'tab-anime' && !state.isAnimeLoading && state.animes.length > 0) {
                handleInfiniteScroll();
            }
        });
    }, { root: contentContainer, rootMargin: '350px' });
    animeObserver.observe(animeLoadMoreBtn);
}

document.getElementById('btn-refresh').addEventListener('click', () => {
    resetProviderHealth(); // retry providers that were skipped because they were down
    state.currentPage = 1;
    // Clear current category cache to force fresh pull
    try { localStorage.removeItem(`nettr_cache_cat_${state.currentCategory}`); } catch (e) {}
    if (state.currentTab === 'tab-anime') {
        state.currentAnimePage = 1;
        state.animes = [];
        try { localStorage.removeItem(`nettr_cache_cat_${state.currentAnimeCategory}`); } catch (e) {}
        loadAnimeDramas(false);
    } else if (state.currentTab === 'tab-movies') {
        state.currentMoviePage = 1;
        state.movies = [];
        try { localStorage.removeItem(`nettr_cache_cat_${state.currentMovieCategory}`); } catch (e) {}
        loadMovieDramas(false);
    } else {
        loadHomeDramas(false);
    }
    if (window.AndroidBridge) window.AndroidBridge.showToast("รีเฟรชข้อมูลล่าสุดแล้ว");
});

// Search scope: opened from the Series page -> wow-drama.com, from the Cartoon page -> AnimeRuka + FairyAnime
const SEARCH_SCOPES = {
    series: { placeholder: 'ค้นหาซีรีส์ แล้วกด Enter หรือกดค้นหา...', hint: '' },
    anime:  { placeholder: 'ค้นหาการ์ตูน แล้วกด Enter หรือกดค้นหา...', hint: '' }
};

function applySearchScope(scope) {
    const changed = state.searchScope !== scope;
    state.searchScope = scope;
    const input = document.getElementById('search-input');
    if (input) input.placeholder = SEARCH_SCOPES[scope].placeholder;

    if (changed) {
        // results from the other scope would be misleading: start clean
        if (input) input.value = '';
        const clr = document.getElementById('btn-clear-search');
        if (clr) clr.style.display = 'none';
        const grid = document.getElementById('search-grid');
        if (grid) grid.innerHTML = '';
        const info = document.getElementById('search-info');
        if (info) info.textContent = SEARCH_SCOPES[scope].hint;
    }
}

document.getElementById('btn-header-search').addEventListener('click', () => {
    const activeTab = state.currentTab === 'tab-search' ? (state.lastBrowseTab || 'tab-home') : state.currentTab;
    applySearchScope(activeTab === 'tab-anime' ? 'anime' : 'series');
    document.querySelectorAll('.nav-item').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.tab-page').forEach(p => p.classList.remove('active'));
    document.getElementById('tab-search').classList.add('active');
    state.currentTab = 'tab-search';
    document.getElementById('search-input').focus();
});

const searchInput = document.getElementById('search-input');
const btnClearSearch = document.getElementById('btn-clear-search');
const btnDoSearch = document.getElementById('btn-do-search');
const searchInfo = document.getElementById('search-info');

let _searchSeq = 0;
async function triggerSearch() {
    const q = searchInput.value.trim();
    const my = ++_searchSeq;
    if (!q) {
        searchGrid.innerHTML = '';
        searchInfo.textContent = SEARCH_SCOPES[state.searchScope || 'series'].hint;
        return;
    }

    searchInfo.textContent = 'กำลังค้นหา...';
    try {
        const results = await searchDramasQuery(q, partial => {
            // show the fast site's results right away while the slower one is still searching
            if (my !== _searchSeq) return;
            renderDramaCards(partial, searchGrid, false);
            searchInfo.textContent = `พบ ${partial.length} รายการ · กำลังค้นหาต่อ...`;
        });
        if (my !== _searchSeq) return;
        searchInfo.textContent = `พบ ${results.length} รายการสำหรับ "${q}"`;
        renderDramaCards(results, searchGrid, false);
    } catch (err) {
        if (my !== _searchSeq) return;
        searchInfo.textContent = 'การค้นหาล้มเหลว กรุณาลองใหม่อีกครั้ง';
    }
}

// Search ONLY when pressing Enter key (Prevent lagging/stuttering on TV & Mobile)
searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
        e.preventDefault();
        searchInput.blur();
        triggerSearch();
    }
});

if (btnDoSearch) {
    btnDoSearch.addEventListener('click', () => {
        triggerSearch();
    });
}

// Input only updates clear button visibility, does NOT trigger network queries
searchInput.addEventListener('input', (e) => {
    const q = e.target.value.trim();
    btnClearSearch.style.display = q ? 'block' : 'none';
    if (!q) {
        searchGrid.innerHTML = '';
        searchInfo.textContent = SEARCH_SCOPES[state.searchScope || 'series'].hint;
    }
});

btnClearSearch.addEventListener('click', () => {
    searchInput.value = '';
    btnClearSearch.style.display = 'none';
    searchGrid.innerHTML = '';
    searchInfo.textContent = SEARCH_SCOPES[state.searchScope || 'series'].hint;
    searchInput.focus();
});

// ==========================================
// Smart TV / Mi Box D-Pad Remote Navigation
// ==========================================
const IS_TV = (() => {
    try { return !!(window.AndroidBridge && window.AndroidBridge.isTvDevice && window.AndroidBridge.isTvDevice()); }
    catch (e) { return false; }
})();
if (IS_TV) document.body.classList.add('tv-mode');

function postToPlayer(msg) {
    if (state.providerMode) { providerPost(msg); return; }
    if (ownPlayer.active && ownPlayerCommand(msg)) return;
    const iframe = document.getElementById('miru-iframe');
    if (iframe && iframe.contentWindow) iframe.contentWindow.postMessage(msg, '*');
}

// Small in-page pill instead of Android's big system toast (which stacks up and covers the video
// when a button is pressed repeatedly). One element, text is replaced, never queues.
let _miniToastEl = null, _miniToastTimer = null;
function miniToast(text, ms, bare) {
    try {
        if (!_miniToastEl) {
            _miniToastEl = document.createElement('div');
            _miniToastEl.style.cssText = 'position:fixed;left:50%;bottom:14%;transform:translateX(-50%);z-index:2147483647;' +
                'padding:3px 10px;border-radius:12px;background:rgba(0,0,0,.55);color:#fff;font:600 12px/1.3 sans-serif;' +
                'pointer-events:none;white-space:nowrap;max-width:80vw;overflow:hidden;text-overflow:ellipsis;opacity:0;transition:opacity .12s';
            document.body.appendChild(_miniToastEl);
        }
        _miniToastEl.textContent = text;
        // bare = just small text with a shadow, no background box (used for the seek counter)
        _miniToastEl.style.background = bare ? 'transparent' : 'rgba(0,0,0,.55)';
        _miniToastEl.style.textShadow = bare ? '0 0 3px #000,0 1px 3px #000,0 0 6px #000' : 'none';
        _miniToastEl.style.padding = bare ? '0' : '3px 10px';
        _miniToastEl.style.opacity = '1';
        clearTimeout(_miniToastTimer);
        _miniToastTimer = setTimeout(() => { _miniToastEl.style.opacity = '0'; }, ms || 900);
    } catch (e) {}
}
function toastMsg(text) {
    if (typeof _isPlayerOpen === 'function' && _isPlayerOpen()) { miniToast(text, 1400); return; }
    if (window.AndroidBridge && window.AndroidBridge.showToast) window.AndroidBridge.showToast(text);
}
// Repeated seeks add up in one small label ("⏩ +30 วิ") instead of one toast per press
let _seekAcc = 0, _seekAccTimer = null;
function seekToast(sec) { /* intentionally shows nothing */ }

// จัดการปุ่มรีโมทตอนเปิดตัวเล่น คืน true ถ้าจัดการปุ่มนั้นแล้ว
// (เรียกจากทั้ง keydown ของหน้าแอป และ nettr_key ที่ส่งมาจากในกรอบตัวเล่น)
function handlePlayerKey(key) {
    if (playerModal.style.display !== 'flex') return false;
    showPlayerTopBar();

    const drawerOpen = epDrawer.style.display === 'flex';
    const ae = document.activeElement;
    const inTopBar = !!(ae && playerTopBar && ae !== playerTopBar && playerTopBar.contains(ae));

    // ปุ่มมีเดียบนรีโมท ใช้ได้เสมอ
    switch (key) {
        case 'MediaPlayPause': case 'MediaPlay': case 'MediaPause':
            postToPlayer({ type: 'nettr_toggle_play' });
            return true;
        case 'MediaFastForward':
            postToPlayer({ type: 'nettr_seek_relative', seconds: 10 });
            seekToast(10);
            return true;
        case 'MediaRewind':
            postToPlayer({ type: 'nettr_seek_relative', seconds: -10 });
            seekToast(-10);
            return true;
        case 'MediaTrackNext':
            playNextEpisode();
            return true;
    }

    // เปิดรายการตอนอยู่: ให้โฟกัสเลื่อนในรายการตามปกติ
    if (drawerOpen) return false;

    // โฟกัสอยู่ที่ปุ่มบนแถบด้านบน: ซ้าย/ขวา/OK ใช้กับปุ่มตามปกติ, ลง = กลับไปควบคุมวิดีโอ
    if (inTopBar) {
        if (key === 'ArrowDown') { ae.blur(); return true; }
        return false;
    }

    // โฟกัสอยู่ที่วิดีโอ
    switch (key) {
        case 'ArrowLeft':
            postToPlayer({ type: 'nettr_seek_relative', seconds: -10 });
            seekToast(-10);
            return true;
        case 'ArrowRight':
            postToPlayer({ type: 'nettr_seek_relative', seconds: 10 });
            seekToast(10);
            return true;
        case 'Enter': case ' ':
            postToPlayer({ type: 'nettr_toggle_play' });
            return true;
        case 'ArrowUp': case 'ArrowDown': {
            // แสดงแถบด้านบนและย้ายโฟกัสไปที่ปุ่มแรก เพื่อกดย้อนกลับ/รีโหลด/ตอนต่อไป/รายการตอนด้วยรีโมท
            const first = playerTopBar && playerTopBar.querySelector('button:not([disabled])');
            if (first) first.focus();
            return true;
        }
    }
    return false;
}

// ==========================================
// Keyboard / Remote spatial navigation (ใช้งานได้เต็มรูปแบบโดยไม่ต้องมีเมาส์/จอสัมผัส)
//  - ลูกศร = เลื่อนโฟกัสไปยังปุ่ม/การ์ดที่อยู่ในทิศนั้นจริงๆ (ไม่ใช่เลื่อนหน้า)
//  - Enter/OK = เปิด/กด, Esc/Backspace = ย้อนกลับ
// ==========================================
const NAV_SEL = 'button:not([disabled]), a[href], input:not([type="hidden"]), select, textarea, [tabindex]:not([tabindex="-1"])';
const NAV_ARROWS = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };

// พื้นที่เลื่อนต้องไม่รับโฟกัสเอง (ไม่งั้นเบราว์เซอร์วาดกรอบรอบทั้งพื้นที่ตอนเลื่อน)
document.querySelectorAll('.content-container, .detail-scroll-body, .drawer-ep-list, .drawer-audio-tabs, .category-chips-scroll, .chips-container, .player-ep-drawer')
    .forEach(el => el.setAttribute('tabindex', '-1'));

function setKeyNav(on) { document.body.classList.toggle('keynav', on); }
// แตะ/คลิกเมื่อไหร่ ปิดวงโฟกัสทันที
['pointerdown', 'mousedown', 'touchstart'].forEach(t =>
    window.addEventListener(t, () => setKeyNav(false), { passive: true, capture: true }));

function navScope() {
    if (playerModal.style.display === 'flex') {
        return epDrawer.style.display === 'flex' ? epDrawer : playerTopBar;
    }
    const dp = document.getElementById('detail-page');
    if (dp && dp.style.display === 'flex') return dp;
    return document.body;
}

function navVisible(el) {
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none';
}

function navCandidates(scope) {
    const list = Array.from(scope.querySelectorAll(NAV_SEL)).filter(navVisible);
    const bt = document.getElementById('btn-back-top');
    if (bt && scope.id === 'detail-page' && navVisible(bt) && !list.includes(bt)) list.push(bt);
    return list;
}

function navInitialTarget(scope, list) {
    if (scope.id === 'detail-page') {
        const rb = document.getElementById('btn-resume-play');
        if (rb && list.includes(rb)) return rb;
        const pf = document.getElementById('btn-play-first');
        if (pf && list.includes(pf)) return pf;
    }
    if (scope === epDrawer) {
        const a = list.find(e => e.classList.contains('active'));
        if (a) return a;
    }
    const vh = window.innerHeight;
    const inView = list.filter(e => { const r = e.getBoundingClientRect(); return r.top >= 0 && r.bottom <= vh; });
    const cards = inView.filter(e => e.classList.contains('drama-card'));
    return cards[0] || inView[0] || list[0];
}

function focusNav(el) {
    if (!el) return;
    setKeyNav(true);
    try { el.focus({ preventScroll: true }); } catch (e) { el.focus(); }
    try { el.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (e) {}
}

// ให้คะแนนเป้าหมายในทิศ dir จาก cur (คะแนนต่ำ = ดี) คืนองค์ประกอบที่ดีที่สุดในกลุ่ม pool
function navPick(cur, dir, pool) {
    const r = cur.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    let best = null, bestScore = Infinity;
    for (const el of pool) {
        if (el === cur) continue;
        const c = el.getBoundingClientRect();
        const ex = c.left + c.width / 2, ey = c.top + c.height / 2;
        const overlapY = c.top < r.bottom - 2 && c.bottom > r.top + 2;
        let ok = false, primary = 0, secondary = 0, weight = 2;
        if (dir === 'right')     { ok = overlapY && c.left >= r.right - 2; primary = Math.max(0, c.left - r.right); secondary = Math.abs(ey - cy); weight = 3; }
        else if (dir === 'left') { ok = overlapY && c.right <= r.left + 2; primary = Math.max(0, r.left - c.right); secondary = Math.abs(ey - cy); weight = 3; }
        else if (dir === 'down') { ok = c.top >= r.bottom - 2; primary = Math.max(0, c.top - r.bottom); secondary = Math.abs(ex - cx); }
        else                     { ok = c.bottom <= r.top + 2; primary = Math.max(0, r.top - c.bottom); secondary = Math.abs(ex - cx); }
        if (!ok) continue;
        const score = primary + secondary * weight;
        if (score < bestScore) { bestScore = score; best = el; }
    }
    return best;
}

// แถบเมนูล่าง/ปุ่มกลับขึ้นบน ลอยทับเนื้อหา: ใช้เป็นปลายทางเมื่อไม่มีอะไรอยู่ต่ำกว่านั้นแล้วเท่านั้น
const isBottomChrome = (el) => !!(el.closest('.bottom-nav') || el.id === 'btn-back-top');

// คืน true ถ้าจัดการปุ่มลูกศรนี้แล้ว (ห้ามให้หน้าเว็บเลื่อนเอง)
function spatialMove(dir) {
    const scope = navScope();
    const list = navCandidates(scope);
    if (!list.length) return false;

    let cur = document.activeElement;
    if (!cur || cur === document.body || !list.includes(cur)) cur = null;
    if (!cur) { focusNav(navInitialTarget(scope, list)); return true; }

    const r = cur.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const curInChrome = isBottomChrome(cur);
    const content = list.filter(e => !isBottomChrome(e));
    const chrome = list.filter(isBottomChrome);
    let best = null;

    if (dir === 'down' && !curInChrome) {
        // 1) หาในเนื้อหาก่อน (แถวถัดไป) 2) ถ้าไม่มีแล้ว ค่อยไปแถบเมนูล่าง (แม้การ์ดแถวสุดท้ายจะถูกแถบบังบางส่วน)
        best = navPick(cur, 'down', content);
        if (!best) {
            let bs = Infinity;
            for (const el of chrome) {
                const c = el.getBoundingClientRect();
                const sc = Math.abs(c.left + c.width / 2 - cx);
                if (sc < bs) { bs = sc; best = el; }
            }
        }
    } else if (dir === 'up' && curInChrome) {
        // จากแถบเมนูล่างขึ้นไป: เลือกรายการที่เห็นอยู่ในจอใกล้แนวนอนเดียวกัน และอยู่ต่ำสุดที่มองเห็น
        const navTop = r.top;
        let bs = Infinity;
        for (const el of content) {
            const c = el.getBoundingClientRect();
            if (c.top >= navTop - 4 || c.bottom <= 0) continue;
            const sc = Math.abs(c.left + c.width / 2 - cx) * 2 + (navTop - Math.min(c.bottom, navTop));
            if (sc < bs) { bs = sc; best = el; }
        }
        if (!best) best = navPick(cur, 'up', content);
    } else {
        best = navPick(cur, dir, list);
    }

    if (best) focusNav(best);
    return true; // ไม่มีเป้าหมายในทิศนั้น = อยู่ขอบแล้ว ไม่ทำอะไร (แต่ไม่ให้หน้าเลื่อน)
}

// กลับมาโฟกัสการ์ดเดิมหลังปิดหน้ารายละเอียด
function restoreNavFocus() {
    if (!document.body.classList.contains('keynav')) return;
    const el = state.navReturnEl;
    if (el && document.body.contains(el)) {
        try { el.focus({ preventScroll: true }); el.scrollIntoView({ block: 'nearest' }); } catch (e) {}
    }
}

window.addEventListener('keydown', (e) => {
    const k = e.key;

    // 1) ตัวเล่นเปิดอยู่: ปุ่มควบคุมวิดีโอ
    if (handlePlayerKey(k)) { e.preventDefault(); setKeyNav(true); return; }

    const t = e.target;
    const inField = !!(t && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));

    // 2) ลูกศร = เลื่อนโฟกัสเชิงพื้นที่
    if (NAV_ARROWS[k]) {
        if (e.altKey || e.ctrlKey || e.metaKey) return;
        if (inField && (k === 'ArrowLeft' || k === 'ArrowRight')) return; // ให้เลื่อนเคอร์เซอร์ในช่องพิมพ์
        if (spatialMove(NAV_ARROWS[k])) e.preventDefault();
        return;
    }

    // 3) Enter/OK: องค์ประกอบ div ที่ไม่มีตัวจัดการเอง ให้ถือเป็นการคลิก
    if (k === 'Enter') {
        setKeyNav(true);
        if (!e.defaultPrevented && t && t !== document.body && !/^(BUTTON|A|INPUT|TEXTAREA|SELECT)$/.test(t.tagName) && t.hasAttribute('tabindex')) {
            e.preventDefault();
            t.click();
        }
        return;
    }

    // 4) ย้อนกลับ
    if (k === 'Escape' || k === 'BrowserBack' || k === 'GoBack' || (k === 'Backspace' && !inField)) {
        if (window.handleAndroidBack && window.handleAndroidBack()) e.preventDefault();
        return;
    }

    if (k === 'Tab') setKeyNav(true);
});

// ปุ่มรีโมทที่กดตอนโฟกัสอยู่ในกรอบตัวเล่น (ส่งต่อมาจาก player_inject.js)
window.addEventListener('message', (ev) => {
    const d = ev.data;
    if (d && d.type === 'nettr_key' && typeof d.key === 'string') handlePlayerKey(d.key);
});

// Android Back Button handler
window.handleAndroidBack = function () {
    if (epDrawer.style.display === 'flex') {
        epDrawer.style.display = 'none';
        const tg = document.getElementById('btn-episodes-drawer-toggle');
        if (tg) tg.focus();
        return true;
    }
    if (playerModal.style.display === 'flex') {
        closePlayer();
        return true;
    }
    const detailPage = document.getElementById('detail-page');
    if (detailPage.style.display === 'flex') {
        detailPage.style.display = 'none';
        restoreNavFocus();
        return true;
    }
    if (state.currentTab !== 'tab-home') {
        switchTab('tab-home');
        return true;
    }return false;
};

// เปิดแอปแล้วโหลดรายการเองทันที (ซีรี่ย์/หนัง) ไม่ต้องกด "โหลดเพิ่มเติม"
// ถ้าเน็ตยังไม่พร้อมแล้วรายการยังว่าง จะลองใหม่เองอีก 2 ครั้ง
window.addEventListener('DOMContentLoaded', () => {
    const active = document.querySelector('.tab-page.active');
    if (active && active.id) state.currentTab = active.id;
    loadHomeDramas(false);
    loadMovieDramas(false);
    const ensureLoaded = () => {
        if (state.currentTab === 'tab-home' && !state.isLoading && (!state.dramas || !state.dramas.length)) loadHomeDramas(false);
        if (state.currentTab === 'tab-movies' && !state.isMovieLoading && (!state.movies || !state.movies.length)) loadMovieDramas(false);
        if (state.currentTab === 'tab-anime' && !state.isAnimeLoading && (!state.animes || !state.animes.length)) loadAnimeDramas(false);
    };
    setTimeout(ensureLoaded, 4000);
    setTimeout(ensureLoaded, 10000);
});

// ==========================================
// Back-to-top button (ปุ่มเลื่อนกลับขึ้นด้านบน)
// ==========================================
(function setupBackToTop() {
    const btn = document.getElementById('btn-back-top');
    if (!btn) return;
    const SHOW_AFTER_PX = 400;
    const detailPageEl = document.getElementById('detail-page');
    const detailScroller = detailPageEl ? detailPageEl.querySelector('.detail-scroll-body') : null;
    const mainScroller = document.querySelector('.content-container');

    function activeScroller() {
        if (playerModal && playerModal.style.display === 'flex') return null;
        if (detailPageEl && detailPageEl.style.display === 'flex') return detailScroller;
        return mainScroller;
    }

    function update() {
        const sc = activeScroller();
        const inDetail = !!(detailPageEl && detailPageEl.style.display === 'flex');
        btn.classList.toggle('in-detail', inDetail);
        btn.classList.toggle('show', !!sc && sc.scrollTop > SHOW_AFTER_PX);
    }

    let tick = false;
    // scroll ไม่ bubble จึงฟังแบบ capture เพื่อจับทั้งหน้าหลักและหน้ารายละเอียด
    document.addEventListener('scroll', () => {
        if (tick) return;
        tick = true;
        requestAnimationFrame(() => { tick = false; update(); });
    }, { passive: true, capture: true });

    btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const sc = activeScroller();
        if (sc) sc.scrollTo({ top: 0, behavior: 'smooth' });
    });

    // อัปเดตเมื่อเปิด/ปิดหน้ารายละเอียดหรือตัวเล่น และเมื่อสลับแท็บ
    const mo = new MutationObserver(update);
    if (detailPageEl) mo.observe(detailPageEl, { attributes: true, attributeFilter: ['style'] });
    if (playerModal) mo.observe(playerModal, { attributes: true, attributeFilter: ['style'] });
    document.querySelectorAll('.nav-item').forEach(n => n.addEventListener('click', () => setTimeout(update, 50)));
    update();
})();

// ปุ่มรีโหลดตัวเล่น: โหลดตอนปัจจุบันใหม่ทั้งหมด (สร้างตัวเล่นใหม่ + ดึงลิงก์ใหม่) และเล่นต่อจากเวลาเดิม
(function setupPlayerReload() {
    const btn = document.getElementById('btn-player-reload');
    if (!btn) return;
    btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!state.selectedDrama || !state.selectedEpId) return;
        btn.classList.add('spinning');
        setTimeout(() => btn.classList.remove('spinning'), 1200);
        if (window.AndroidBridge && window.AndroidBridge.showToast) window.AndroidBridge.showToast('กำลังรีโหลดตัวเล่น...');
        playEpisode(state.selectedEpId);
    });
})();


// ==========================================================================
// ตัวเล่น NETTR (ทดลอง)
// ฝั่ง Android ตรวจพบ .m3u8 / .mp4 ที่ตัวเล่นเว็บต้นทางโหลด -> เรียก window.__nettrStreamFound
// -> ดึงมาเล่นใน <video> ของแอปเอง (hls.js) ผ่านตัวกลาง /__nettr_proxy (ใส่ Referer/Cookie ให้)
// ถ้าเล่นไม่ได้ / ได้คลิปสั้นเกินไป (น่าจะเป็นโฆษณา) -> ลองสัญญาณถัดไป -> ไม่ไหวกลับไปตัวเล่นเดิม
// ==========================================================================
const ownVideo = document.getElementById('nettr-video');

// Visual only: small white play triangle while paused (the invisible native button underneath still handles the tap)
const ownPlayOverlay = (() => {
    if (!ownVideo) return null;
    const el = document.createElement('div');
    el.id = 'nettr-play-overlay';
    el.innerHTML = '<svg viewBox="0 0 24 24"><path fill="#fff" d="M7 4.5v15l12-7.5z"/></svg>';
    document.body.appendChild(el);
    return el;
})();
const _PLAY_SVG = '<svg viewBox="0 0 24 24"><path fill="#fff" d="M7 4.5v15l12-7.5z"/></svg>';
const _PAUSE_SVG = '<svg viewBox="0 0 24 24"><path fill="#fff" d="M7 4.5h3.6v15H7zM13.4 4.5H17v15h-3.4z"/></svg>';
let _ownPlayHintUntil = 0, _ownPlayHintTimer = null;
function updateOwnPlayOverlay() {
    try {
        if (!ownPlayOverlay) return;
        const active = ownVideo.style.display === 'block' && ownVideo.style.opacity !== '0' && _isPlayerOpen();
        const paused = ownVideo.paused && !ownVideo.ended;
        const hint = Date.now() < _ownPlayHintUntil; // just tapped while playing: show where to press to pause
        const show = active && (paused || hint);
        ownPlayOverlay.innerHTML = paused ? _PLAY_SVG : _PAUSE_SVG;
        ownPlayOverlay.style.display = show ? 'flex' : 'none';
    } catch (e) {}
}
// Tapping the screen while it plays shows the pause symbol for ~2.5s (same place as the real button).
// Listen on window (capture) instead of on <video>: taps on Chromium's native controls / the player modal never reached the video's own listener.
function _showOwnPauseHint(e) {
    try {
        if (!ownVideo || ownVideo.paused || ownVideo.ended) return;
        if (ownVideo.style.display !== 'block' || ownVideo.style.opacity === '0' || !_isPlayerOpen()) return;
        const t = e && e.target;
        if (t && t.closest && t.closest('button, #player-ep-drawer, .player-ep-drawer, #player-top-bar')) return; // tapped a real button, not the picture
        _ownPlayHintUntil = Date.now() + 2500;
        updateOwnPlayOverlay();
        clearTimeout(_ownPlayHintTimer);
        _ownPlayHintTimer = setTimeout(updateOwnPlayOverlay, 2600);
    } catch (err) {}
}
if (ownVideo) ['pointerdown', 'touchstart', 'mousedown', 'click'].forEach(ev =>
    window.addEventListener(ev, _showOwnPauseHint, { passive: true, capture: true }));
if (ownVideo) ['play', 'pause', 'playing', 'ended', 'emptied', 'loadeddata'].forEach(ev => ownVideo.addEventListener(ev, updateOwnPlayOverlay));



try { state.skinAnime = localStorage.getItem('nettr_skin_anime') !== '0'; } catch (e) { state.skinAnime = true; }
const ownPlayer = {
    // ค่าเริ่มต้น = ปิด: ใช้โหมด "ครอบตัวเล่นเว็บ" (skin) แทนการดึงลิงก์มาเล่นเอง เปิดได้ที่ปุ่ม 🎬 (เก็บค่าใหม่ใน nettr_own_player_v2)
    enabled: (function () { try { return localStorage.getItem('nettr_own_player_v2') === '1'; } catch (e) { return false; } })(),
    active: false,
    playedOk: false,
    failed: false,          // ล้มเหลวแล้วในตอนนี้ ไม่ลองซ้ำจนกว่าจะเปลี่ยนตอน/เปิดปุ่มใหม่
    hls: null,
    candidates: [],         // { url, referer, origin }
    tried: new Set(),
    current: null,
    iframeUrl: '',
    detectTimer: null,
    hintTimer: null,
    hlsLoading: null,
    token: 0,
    lastSave: 0
};
const OWN_MAX_TRIES = 4;     // ลองสัญญาณได้ไม่เกินนี้ต่อหนึ่งตอน แล้วกลับตัวเล่นเดิม
const OWN_MIN_DURATION = 90; // สั้นกว่านี้ถือว่าเป็นโฆษณา/พรีวิว ไม่ใช่ตัวตอน

// NETTR Own Player (โหมดดึงลิงก์): ซีรี่ย์ + หนัง (NUNG2-HDD) / การ์ตูนใช้ตัวเล่นเว็บ + แถบ NETTR อย่างเดียว
// ทุกแหล่ง (ซีรี่ย์ หนัง การ์ตูน) ได้ท่าทาง MX Player จากสคริปต์ครอบตัวเล่นเว็บ (player_inject.js nettrSkin)
function ownPlayerAllowed() {
    const d = state.selectedDrama;
    return !!d && d.source !== 'animeruka' && d.source !== 'animewaku' && !isFairyItem(d);
}

function updateOwnPlayerBtn() {
    const b = document.getElementById('btn-own-player');
    if (!b) return;
    b.style.display = '';
    if (!ownPlayerAllowed()) {
        // การ์ตูน: ปุ่มนี้เปิด/ปิดแถบควบคุม NETTR ที่ครอบตัวเล่นเว็บ
        const on = state.skinAnime !== false;
        b.classList.toggle('on', on);
        b.classList.remove('playing');
        b.title = on ? 'แถบควบคุม NETTR: เปิด' : 'แถบควบคุม NETTR: ปิด (ใช้ปุ่มของเว็บ)';
        b.textContent = on ? '🎬ครอบ' : '🎬✕';
        return;
    }
    b.classList.toggle('on', ownPlayer.enabled);
    b.classList.toggle('playing', ownPlayer.active && ownPlayer.playedOk);
    b.title = ownPlayer.enabled ? 'โหมดดึงลิงก์ (ทดลอง)' : 'โหมดครอบตัวเล่นเว็บ';
    b.textContent = !ownPlayer.enabled ? '🎬ครอบ'
        : (ownPlayer.active && ownPlayer.playedOk ? '🎬TR✓' : '🎬TR');
}

function ownProxyUrl(u) {
    const c = ownPlayer.current || {};
    return 'https://wow-drama.com/__nettr_proxy?u=' + encodeURIComponent(u) +
        '&r=' + encodeURIComponent(c.referer || '') + '&o=' + encodeURIComponent(c.origin || '');
}

function ownLoadHls() {
    if (window.Hls) return Promise.resolve(window.Hls);
    if (ownPlayer.hlsLoading) return ownPlayer.hlsLoading;
    ownPlayer.hlsLoading = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = 'hls.min.js';
        s.onload = () => (window.Hls ? resolve(window.Hls) : reject(new Error('hls.js not found')));
        s.onerror = () => { ownPlayer.hlsLoading = null; reject(new Error('cannot load hls.js')); };
        document.head.appendChild(s);
    });
    return ownPlayer.hlsLoading;
}

// หยุดและล้างตัวเล่นของเรา (ไม่แตะ iframe)
function ownPlayerStopMedia() {
    ownPlayer.token++; // ทำให้ callback/timer ของรอบก่อนหมดผล
    if (ownPlayer.hls) { try { ownPlayer.hls.destroy(); } catch (e) {} ownPlayer.hls = null; }
    if (ownVideo) {
        try { ownVideo.pause(); } catch (e) {}
        ownVideo.onloadedmetadata = ownVideo.onplaying = ownVideo.ontimeupdate = ownVideo.onended = ownVideo.onerror = null;
        ownVideo.removeAttribute('src');
        try { ownVideo.load(); } catch (e) {}
        ownVideo.style.display = 'none'; updateOwnPlayOverlay();
    }
    ownPlayer.active = false;
    ownPlayer.playedOk = false;
}

// เปลี่ยนตอน / ปิดตัวเล่น: ล้างทุกอย่างรวมถึงสัญญาณที่เคยตรวจพบ
function ownPlayerReset() {
    clearTimeout(ownPlayer.detectTimer);
    ownPlayer.detectTimer = null;
    clearTimeout(ownPlayer.hintTimer);
    ownPlayer.hintTimer = null;
    ownPlayerStopMedia();
    ownPlayer.candidates = [];
    ownPlayer.tried = new Set();
    ownPlayer.failed = false;
    ownPlayer.current = null;
    ownPlayer.iframeUrl = '';
    updateOwnPlayerBtn();
}

// ตำแหน่งที่ควรเริ่ม/เล่นต่อ (วินาที) จากที่บันทึกไว้
function ownResumePosition() {
    if (!state.selectedDrama || !state.selectedEpId) return 0;
    const st = getPlaybackTime(state.selectedDrama.url, state.selectedEpId);
    if (st && st.currentTime > 5 && (!st.duration || st.currentTime < st.duration - 20)) return Math.floor(st.currentTime);
    return 0;
}

// กลับไปใช้ตัวเล่นของเว็บต้นทาง (iframe เดิม)
// Anime provider pages are loaded hidden so NETTR can sniff the stream; if that fails, show them.
function revealProviderIframe(iframe) {
    if (!iframe) return;
    iframe.style.opacity = '';
    iframe.style.pointerEvents = '';
    iframe.classList.add('ready');
    playerSpinner.style.display = 'none';
}

function ownPlayerFallback(reason) {
    console.log('[NETTR] own player fallback:', reason);
    const url = ownPlayer.iframeUrl;
    ownPlayerStopMedia();
    ownPlayer.failed = true;
    updateOwnPlayerBtn();
    const isAnimeProvider = state.selectedDrama && (state.selectedDrama.source === 'animeruka' || state.selectedDrama.source === 'animewaku');
    const iframe = document.getElementById('miru-iframe');
    if (isAnimeProvider) {
        if (iframe) {
            if (url) iframe.src = url.replace(/[?&]nettr_resume=\d+/, '');
            revealProviderIframe(iframe);
        }
        return;
    }
    if (iframe && url) {
        const t = ownResumePosition();
        playerSpinner.style.display = 'flex';
        playerStatusText.textContent = 'กลับไปใช้ตัวเล่นเดิม...';
        iframe.src = appendResume(url.replace(/[?&]nettr_resume=\d+/, ''), t);
        iframe.classList.add('ready');
        if (t > 5) {
            state.resumeTarget = t;
            state.resumeReached = false;
            state.playStartedAt = Date.now();
            startResumePush(iframe, t);
        }
        setTimeout(() => { playerSpinner.style.display = 'none'; }, 6000);
    }
}

function ownPlayerFailedOnce(token, why) {
    if (token !== ownPlayer.token) return;
    console.log('[NETTR] own player attempt failed:', why);
    const left = ownPlayer.candidates.filter(c => !ownPlayer.tried.has(c.url));
    ownPlayerStopMedia();
    if (left.length && ownPlayer.tried.size < OWN_MAX_TRIES) ownPlayerTryNext();
    else {
        ownPlayer.active = false;
        ownPlayerFallback(why);
        toastMsg('ตัวเล่น NETTR เล่นไม่ได้ (' + String(why).slice(0, 70) + ') กลับไปใช้ตัวเล่นเดิม');
    }
}

async function startOwnPlayer(c) {
    if (!ownVideo) return;
    const iframe = document.getElementById('miru-iframe');
    if (!ownPlayer.iframeUrl && iframe && iframe.src && iframe.src !== 'about:blank') ownPlayer.iframeUrl = iframe.src;

    ownPlayer.tried.add(c.url);
    ownPlayerStopMedia();
    const token = ownPlayer.token;
    ownPlayer.current = c;
    ownPlayer.active = true;
    ownPlayer.playedOk = false;
    const isHls = /\.m3u8/i.test(c.url) || !!c.isHls;
    const resumeAt = ownResumePosition();
    state.resumeTarget = resumeAt > 5 ? resumeAt : 0;
    state.resumeReached = false;
    state.playStartedAt = Date.now();

    stopResumePush();
    playerSpinner.style.display = 'flex';
    playerStatusText.textContent = 'พบสัญญาณภาพ กำลังเปิดด้วยตัวเล่น NETTR...';
    if (iframe) { iframe.classList.remove('ready'); iframe.src = 'about:blank'; } // หยุดเสียง/ดาวน์โหลดของตัวเล่นเดิม
    ownVideo.style.opacity = '0';
    ownVideo.style.display = 'block';
    updateOwnPlayerBtn();
    console.log('[NETTR] own player start:', c.url);

    ownVideo.onloadedmetadata = () => {
        if (token !== ownPlayer.token) return;
        const d = ownVideo.duration;
        if (isFinite(d) && d > 0 && d < OWN_MIN_DURATION) { ownPlayerFailedOnce(token, 'short clip ' + Math.round(d) + 's'); return; }
        if (!isHls && resumeAt > 0) { try { ownVideo.currentTime = resumeAt; } catch (e) {} }
        ownVideo.play().catch(() => {});
    };
    ownVideo.onplaying = () => {
        if (token !== ownPlayer.token || ownPlayer.playedOk) return;
        ownPlayer.playedOk = true;
        ownVideo.style.opacity = '1';
        playerSpinner.style.display = 'none';
        updateOwnPlayerBtn();
        toastMsg('🎬 เล่นด้วยตัวเล่น NETTR');
        window.postMessage({ type: 'nettr_playing' }, '*');
    };
    ownVideo.ontimeupdate = () => {
        if (token !== ownPlayer.token) return;
        const now = Date.now();
        if (now - ownPlayer.lastSave < 2000) return;
        ownPlayer.lastSave = now;
        window.postMessage({
            type: 'nettr_timeupdate',
            currentTime: ownVideo.currentTime,
            duration: isFinite(ownVideo.duration) ? ownVideo.duration : 0
        }, '*');
    };
    ownVideo.onended = () => { if (token === ownPlayer.token) window.postMessage({ type: 'nettr_ended' }, '*'); };
    ownVideo.onerror = () => ownPlayerFailedOnce(token, 'video error');
    setTimeout(() => { if (token === ownPlayer.token && !ownPlayer.playedOk) ownPlayerFailedOnce(token, 'timeout'); }, 15000);

    try {
        if (isHls) {
            const Hls = await ownLoadHls();
            if (token !== ownPlayer.token) return;
            if (!Hls.isSupported()) { ownPlayerFailedOnce(token, 'hls unsupported'); return; }
            const hls = new Hls({
                startPosition: resumeAt > 0 ? resumeAt : -1,
                maxBufferLength: 40,
                startFragPrefetch: true,          // เริ่มโหลดชิ้นแรกทันทีที่ได้ playlist
                abrEwmaDefaultEstimate: 5000000,  // เริ่มที่คุณภาพสูงกว่าค่าเดิม (ไม่เริ่มจากภาพหยาบ)
                manifestLoadingMaxRetry: 2,
                levelLoadingMaxRetry: 2,
                fragLoadingMaxRetry: 3,
                // ทุกคำขอ (playlist / ชิ้นวิดีโอ / key) ผ่านตัวกลางฝั่ง Android
                xhrSetup: (xhr, url) => { xhr.open('GET', ownProxyUrl(url), true); }
            });
            ownPlayer.hls = hls;
            hls.on(Hls.Events.ERROR, (ev, data) => {
                if (data && data.fatal) ownPlayerFailedOnce(token, 'hls ' + data.type + '/' + data.details);
            });
            // เล่นทันทีที่อ่าน playlist ได้ ไม่รอ loadedmetadata
            hls.on(Hls.Events.MANIFEST_PARSED, () => {
                if (token === ownPlayer.token) ownVideo.play().catch(() => {});
            });
            // รู้ความยาวตั้งแต่ได้ playlist: สั้นเกินไป = โฆษณา/พรีวิว ข้ามไปตัวถัดไปทันที
            hls.on(Hls.Events.LEVEL_LOADED, (ev, data) => {
                const det = data && data.details;
                if (token === ownPlayer.token && det && !det.live && det.totalduration > 0 && det.totalduration < OWN_MIN_DURATION) {
                    ownPlayerFailedOnce(token, 'short clip ' + Math.round(det.totalduration) + 's');
                }
            });
            hls.loadSource(c.url);
            hls.attachMedia(ownVideo);
        } else {
            ownVideo.src = ownProxyUrl(c.url);
        }
    } catch (e) {
        ownPlayerFailedOnce(token, String(e));
    }
}

function ownPlayerTryNext() {
    ownPlayer.detectTimer = null;
    if (!ownPlayerAllowed() || !ownPlayer.enabled || ownPlayer.active || ownPlayer.failed || !_isPlayerOpen()) return;
    const list = ownPlayer.candidates.filter(c => !ownPlayer.tried.has(c.url));
    if (!list.length) return;
    // m3u8 / HLS ก่อน mp4 (ลำดับที่มาถึงก่อนอยู่ก่อน — master playlist มักมาก่อน)
    list.sort((a, b) => ((b.isHls || /\.m3u8/i.test(b.url)) ? 1 : 0) - ((a.isHls || /\.m3u8/i.test(a.url)) ? 1 : 0));
    startOwnPlayer(list[0]);
}

// เรียกจากฝั่ง Android ทุกครั้งที่ตัวเล่นเว็บต้นทางขอ .m3u8 / .mp4
window.__nettrStreamFound = function (url, referer, origin, isHls) {
    if (!ownPlayerAllowed()) return;
    if (!_isPlayerOpen() || ownPlayer.active || ownPlayer.failed) return;
    const lower = url.toLowerCase();
    if (lower.includes('ads') || lower.includes('preroll') || lower.includes('promo') || lower.includes('ufa') || lower.includes('banner') || lower.includes('advert')) {
        console.log('[NETTR] Ignored ad stream:', url);
        return;
    }
    if (ownPlayer.tried.has(url) || ownPlayer.candidates.some(c => c.url === url)) return;
    const hlsFlag = !!isHls || /\.m3u8/i.test(url);
    ownPlayer.candidates.push({ url: url, referer: referer || '', origin: origin || '', isHls: hlsFlag });
    if (!ownPlayer.enabled) return;
    clearTimeout(ownPlayer.detectTimer);
    // .m3u8 / HLS มาถึง = เล่นทันที (ไม่รอ) ส่วน mp4/ลิงก์อื่น รอแป๊บเดียวเผื่อมี m3u8 ตามมา
    if (hlsFlag) ownPlayerTryNext();
    else ownPlayer.detectTimer = setTimeout(ownPlayerTryNext, 250);
};

// คำสั่งจากรีโมท/คีย์บอร์ด -> ตัวเล่น NETTR (คืน true ถ้าจัดการแล้ว)
function ownPlayerCommand(msg) {
    if (!ownVideo || ownVideo.style.display === 'none') return false;
    if (msg.type === 'nettr_toggle_play') {
        if (ownVideo.paused) ownVideo.play().catch(() => {}); else ownVideo.pause();
        return true;
    }
    if (msg.type === 'nettr_seek_relative') {
        const d = ownVideo.duration;
        let t = ownVideo.currentTime + (msg.seconds || 0);
        t = Math.max(0, isFinite(d) ? Math.min(d - 1, t) : t);
        try { ownVideo.currentTime = t; } catch (e) {}
        return true;
    }
    return false;
}

// ปุ่มเปิด/ปิดตัวเล่น NETTR
(function setupOwnPlayerBtn() {
    const b = document.getElementById('btn-own-player');
    if (!b) return;
    updateOwnPlayerBtn();
    b.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!ownPlayerAllowed()) {
            // การ์ตูน: เปิด/ปิดแถบควบคุม NETTR (ปิด = ตัวเล่นเว็บเดิมล้วน ต้องโหลดตอนใหม่จึงคืนปุ่มของเว็บครบ)
            state.skinAnime = state.skinAnime === false;
            try { localStorage.setItem('nettr_skin_anime', state.skinAnime ? '1' : '0'); } catch (err) {}
            skinPostOnce(state.skinAnime);
            if (state.skinAnime) startSkinPush();
            toastMsg(state.skinAnime ? 'เปิดแถบควบคุม NETTR' : 'ปิดแถบควบคุม NETTR — ใช้ปุ่มของเว็บ');
            updateOwnPlayerBtn();
            return;
        }
        ownPlayer.enabled = !ownPlayer.enabled;
        try { localStorage.setItem('nettr_own_player_v2', ownPlayer.enabled ? '1' : '0'); } catch (err) {}
        if (!ownPlayer.enabled) {
            if (ownPlayer.active) ownPlayerFallback('turned off by user');
            toastMsg('โหมดครอบตัวเล่นเว็บ — ใช้ตัวเล่นเว็บ + ปุ่มควบคุม NETTR');
            startSkinPush();
        } else {
            try { const f = document.getElementById('miru-iframe'); f && f.contentWindow && f.contentWindow.postMessage({ type: 'nettr_skin', on: false }, '*'); } catch (err) {}
            stopSkinPush();
            ownPlayer.failed = false;
            ownPlayer.tried = new Set();
            toastMsg('เปิดตัวเล่น NETTR');
            if (!ownPlayer.active && ownPlayer.candidates.length) ownPlayerTryNext();
        }
        updateOwnPlayerBtn();
    });
})();


// ถ้าเปิดตัวเล่นมาสักพักแล้วไม่เจอสัญญาณภาพเลย ให้บอกผู้ใช้ (จะได้รู้ว่าตัวเล่นนี้ดึงไม่ได้ ไม่ใช่แอปค้าง)
function ownPlayerArmHint() {
    clearTimeout(ownPlayer.hintTimer);
    if (!ownPlayerAllowed()) return;
    ownPlayer.hintTimer = setTimeout(() => {
        ownPlayer.hintTimer = null;
        if (_isPlayerOpen() && ownPlayer.enabled && !ownPlayer.active && !ownPlayer.failed && ownPlayer.candidates.length === 0) {
            console.log('[NETTR] own player: no stream detected after 15s');
            toastMsg('NETTR: ตัวเล่นนี้ไม่พบสัญญาณภาพให้ดึง ใช้ตัวเล่นเดิมต่อ');
        }
    }, 15000);
}

// สัญญาณภาพที่ตัวดักในหน้าตัวเล่น (stream_sniffer.js) รายงานมา — รวมถึงเฟรมซ้อนและ URL ที่ไม่มีนามสกุล
window.addEventListener('message', (ev) => {
    const d = ev.data;
    if (!d || d.type !== 'nettr_stream' || typeof d.url !== 'string') return;
    if (!/^https?:\/\//i.test(d.url)) return;
    console.log('[NETTR] sniffed stream (' + d.why + '):', d.url);
    window.__nettrStreamFound(d.url, d.referer || '', d.origin || '', !!d.isHls);
});

// ==========================================
// Netflix-Style Profile Management & Cloud Sync
// ==========================================

const CARTOON_AVATARS = ['🦊', '🐼', '🐯', '🦁', '🐱', '🐰', '🦄', '🚀', '⚡', '👑', '🦸', '🧙'];

function getProfiles() {
    try {
        const p = localStorage.getItem('nettr_profiles');
        if (!p) return [{ name: 'ส่วนตัว', avatar: '🦊' }];
        const parsed = JSON.parse(p);
        const list = parsed.map(item => typeof item === 'string' ? { name: item, avatar: '🦊' } : item)
            .filter(item => item && item.name);
        return list.length ? list : [{ name: 'ส่วนตัว', avatar: '🦊' }];
    } catch(e) {
        return [{ name: 'ส่วนตัว', avatar: '🦊' }];
    }
}

function saveProfiles(profiles) {
    try {
        localStorage.setItem('nettr_profiles', JSON.stringify(profiles));
    } catch(e) {}
}

function _readJson(key, fallback) {
    try {
        const raw = localStorage.getItem(key);
        if (!raw) return fallback;
        const v = JSON.parse(raw);
        return (v === null || v === undefined) ? fallback : v;
    } catch (e) { return fallback; }
}

function loadProfileData() {
    const legacy = (state.currentProfile || 'ส่วนตัว') === 'ส่วนตัว';
    state.history = _readJson(getProfileKey('history'), legacy ? _readJson('nettr_history', []) : []);
    state.favorites = _readJson(getProfileKey('favs'), legacy ? _readJson('nettr_favs', []) : []);
    if (!Array.isArray(state.history)) state.history = [];
    if (!Array.isArray(state.favorites)) state.favorites = [];
}

// ประวัติ / รายการโปรด เปลี่ยน -> เก็บในเครื่อง แล้วส่งขึ้นคลาวด์
function saveProfileData() {
    try {
        localStorage.setItem(getProfileKey('history'), JSON.stringify(state.history));
        localStorage.setItem(getProfileKey('favs'), JSON.stringify(state.favorites));
    } catch(e) {}
    markCloudDirty();
    scheduleCloudPush(false);
}

// ==========================================
// Firebase Firestore Cloud Database Sync
// (ใช้ REST :commit แบบ POST เท่านั้น — Android HttpURLConnection ไม่รองรับ PATCH
//  จึงเป็นสาเหตุที่เดิมบันทึกขึ้น Firebase ไม่ได้)
// ==========================================

const DEFAULT_FIREBASE_PROJECT = 'nettr-app';

function getFirebaseProjectId() {
    try {
        return localStorage.getItem('nettr_firebase_project') || DEFAULT_FIREBASE_PROJECT;
    } catch(e) {
        return DEFAULT_FIREBASE_PROJECT;
    }
}

function firestoreUrl(path = '') {
    return `https://firestore.googleapis.com/v1/projects/${getFirebaseProjectId()}/databases/(default)/documents${path}`;
}

function isValidProfileName(name) {
    if (!name) return false;
    if (name.length > 20) return false;
    if (/[\/\\]/.test(name)) return false;          // Firestore document id ห้ามมี /
    if (name === '.' || name === '..') return false;
    if (/^__.*__$/.test(name)) return false;
    return true;
}

const _cloud = { ready: false, timer: null, lastPush: 0, pushing: false, again: false, syncing: false, toastShown: false };

function cloudDirtyKey() { return getProfileKey('cloud_dirty'); }
function markCloudDirty() { try { localStorage.setItem(cloudDirtyKey(), '1'); } catch (e) {} }
function clearCloudDirty() { try { localStorage.removeItem(cloudDirtyKey()); } catch (e) {} }
function isCloudDirty() { try { return localStorage.getItem(cloudDirtyKey()) === '1'; } catch (e) { return false; } }

function cloudToast(msg) {
    console.error('[NETTR] ' + msg);
    if (_cloud.toastShown) return;
    _cloud.toastShown = true;
    if (window.AndroidBridge && window.AndroidBridge.showToast) window.AndroidBridge.showToast(msg);
}

function _fsString(fields, name) {
    return (fields && fields[name] && typeof fields[name].stringValue === 'string') ? fields[name].stringValue : null;
}
function _parseJson(s, fallback) {
    if (!s) return fallback;
    try { const v = JSON.parse(s); return v === null || v === undefined ? fallback : v; } catch (e) { return fallback; }
}

async function pullProfile(name) {
    try {
        const txt = await requestHttp(firestoreUrl('/profiles/' + encodeURIComponent(name)), 'GET');
        const data = JSON.parse(txt);
        const f = data.fields || {};
        return {
            exists: true,
            avatar: _fsString(f, 'avatar'),
            history: _parseJson(_fsString(f, 'history'), []),
            favorites: _parseJson(_fsString(f, 'favorites'), []),
            playbackTimes: _parseJson(_fsString(f, 'playbackTimes'), {}),
            watchProgress: _parseJson(_fsString(f, 'watchProgress'), {}),
            watchedMap: _parseJson(_fsString(f, 'watchedMap'), {})
        };
    } catch (e) {
        const m = String((e && e.message) || e);
        if (/404|NOT_FOUND/i.test(m)) return { exists: false };
        throw e;
    }
}

function _mergeByUrl(a, b, preferNewer) {
    const map = new Map();
    [].concat(b || [], a || []).forEach(it => {
        if (!it || !it.url) return;
        const old = map.get(it.url);
        if (!old || (preferNewer && (it.time || 0) > (old.time || 0))) map.set(it.url, it);
    });
    return Array.from(map.values());
}

function _mergeProgressMaps(local, cloud, stampKey) {
    // ต่อเรื่อง/ตอน เก็บอันที่ใหม่กว่า
    const out = Object.assign({}, cloud || {});
    Object.keys(local || {}).forEach(k => {
        const l = local[k], c = out[k];
        if (!c) { out[k] = l; return; }
        if (stampKey === 'ep') {
            // playback_times: { drama: { epId: {currentTime, updatedAt} } }
            const merged = Object.assign({}, c);
            Object.keys(l || {}).forEach(ep => {
                if (!merged[ep] || ((l[ep] && l[ep].updatedAt) || 0) >= ((merged[ep] && merged[ep].updatedAt) || 0)) merged[ep] = l[ep];
            });
            out[k] = merged;
        } else {
            out[k] = ((l && l.time) || 0) >= ((c && c.time) || 0) ? l : c;
        }
    });
    return out;
}

function _mergeWatchedMaps(local, cloud) {
    const out = Object.assign({}, cloud || {});
    Object.keys(local || {}).forEach(k => {
        const set = new Set([].concat(out[k] || [], local[k] || []));
        out[k] = Array.from(set);
    });
    return out;
}

function mergeCloudIntoLocal(cloud) {
    const dirty = isCloudDirty();
    // ประวัติ / รายการโปรด: ถ้าในเครื่องมีการแก้ที่ยังไม่ได้อัปโหลด -> รวมกัน, ไม่งั้นยึดคลาวด์ (ลบแล้วไม่ฟื้น)
    if (dirty) {
        state.history = _mergeByUrl(state.history, cloud.history, true).sort((a, b) => (b.time || 0) - (a.time || 0)).slice(0, 50);
        state.favorites = _mergeByUrl(state.favorites, cloud.favorites, false);
    } else {
        state.history = Array.isArray(cloud.history) ? cloud.history : [];
        state.favorites = Array.isArray(cloud.favorites) ? cloud.favorites : [];
    }
    try {
        localStorage.setItem(getProfileKey('history'), JSON.stringify(state.history));
        localStorage.setItem(getProfileKey('favs'), JSON.stringify(state.favorites));
        // เวลาที่ดูต่อ / ดูถึงตอนไหน / ตอนที่ดูแล้ว: รวมแบบเอาอันใหม่กว่าเสมอ
        const pk = getProfileKey('playback_times'), wk = getProfileKey('watch_progress'), mk = getProfileKey('watched_map');
        localStorage.setItem(pk, JSON.stringify(_mergeProgressMaps(_readJson(pk, {}), cloud.playbackTimes, 'ep')));
        localStorage.setItem(wk, JSON.stringify(_mergeProgressMaps(_readJson(wk, {}), cloud.watchProgress, 'drama')));
        localStorage.setItem(mk, JSON.stringify(_mergeWatchedMaps(_readJson(mk, {}), cloud.watchedMap)));
    } catch (e) {}
    if (cloud.avatar) {
        state.currentAvatar = cloud.avatar;
        const profiles = getProfiles();
        const p = profiles.find(x => x.name === state.currentProfile);
        if (p && p.avatar !== cloud.avatar) { p.avatar = cloud.avatar; saveProfiles(profiles); }
    }
}

function _pruneEpisodes(map, limit) {
    let rows = [];
    Object.keys(map || {}).forEach(d => Object.keys(map[d] || {}).forEach(ep => rows.push([d, ep, (map[d][ep] && map[d][ep].updatedAt) || 0])));
    if (rows.length <= limit) return map;
    rows.sort((a, b) => b[2] - a[2]);
    const keep = {};
    rows.slice(0, limit).forEach(([d, ep]) => { (keep[d] = keep[d] || {})[ep] = map[d][ep]; });
    return keep;
}

async function pushProfile() {
    const prof = state.currentProfile;
    if (!prof || !_cloud.ready) return false;
    const fields = {
        avatar: { stringValue: state.currentAvatar || '🦊' },
        history: { stringValue: JSON.stringify(state.history || []) },
        favorites: { stringValue: JSON.stringify(state.favorites || []) },
        playbackTimes: { stringValue: JSON.stringify(_pruneEpisodes(_readJson(getProfileKey('playback_times'), {}), 400)) },
        watchProgress: { stringValue: JSON.stringify(_readJson(getProfileKey('watch_progress'), {})) },
        watchedMap: { stringValue: JSON.stringify(_readJson(getProfileKey('watched_map'), {})) },
        updatedAt: { integerValue: String(Date.now()) }
    };
    const body = JSON.stringify({
        writes: [{
            update: { name: `projects/${getFirebaseProjectId()}/databases/(default)/documents/profiles/${prof}`, fields },
            updateMask: { fieldPaths: Object.keys(fields) }
        }]
    });
    await requestHttp(firestoreUrl(':commit'), 'POST', { 'Content-Type': 'application/json' }, body);
    _cloud.lastPush = Date.now();
    clearCloudDirty();
    return true;
}

async function flushCloud() {
    if (_cloud.timer) { clearTimeout(_cloud.timer); _cloud.timer = null; }
    if (!state.currentProfile) return;
    if (!_cloud.ready) { return cloudSyncOnSelect(state.currentProfile); }
    if (_cloud.pushing) { _cloud.again = true; return; }
    _cloud.pushing = true;
    try {
        await pushProfile();
    } catch (e) {
        cloudToast('ซิงก์ขึ้น Firebase ไม่สำเร็จ: ' + String((e && e.message) || e).slice(0, 80));
        _cloud.timer = setTimeout(flushCloud, 30000);   // ลองใหม่ ข้อมูลยังอยู่ในเครื่อง
    } finally {
        _cloud.pushing = false;
        if (_cloud.again) { _cloud.again = false; scheduleCloudPush(false); }
    }
}

function scheduleCloudPush(isPlayback) {
    if (!state.currentProfile) return;
    if (isPlayback) {
        // เวลาที่ดูต่อ อัปโหลดทุก ~20 วินาที (กันยิงถี่เกิน)
        if (_cloud.timer) return;
        const wait = Math.max(1500, 20000 - (Date.now() - _cloud.lastPush));
        _cloud.timer = setTimeout(flushCloud, wait);
    } else {
        if (_cloud.timer) clearTimeout(_cloud.timer);
        _cloud.timer = setTimeout(flushCloud, 800);
    }
}

// โหลดจากคลาวด์ก่อนเสมอ -> รวมกับในเครื่อง -> แล้วค่อยอัปโหลด (กันเขียนทับด้วยค่าว่าง)
async function cloudSyncOnSelect(name) {
    if (_cloud.syncing) return;
    _cloud.syncing = true;
    _cloud.ready = false;
    try {
        const cloud = await pullProfile(name);
        if (state.currentProfile !== name) return;
        if (cloud.exists) {
            mergeCloudIntoLocal(cloud);
            updateHeaderProfileUI();
            if (typeof renderFavorites === 'function') renderFavorites();
            if (typeof renderHistory === 'function') renderHistory();
        }
        _cloud.ready = true;
        _cloud.syncing = false;
        await pushProfile();    // สร้างเอกสารใหม่ (ถ้ายังไม่มี) หรืออัปเดตข้อมูลที่รวมแล้ว
    } catch (e) {
        _cloud.ready = false;
        cloudToast('เชื่อมต่อ Firebase ไม่สำเร็จ: ' + String((e && e.message) || e).slice(0, 80));
        clearTimeout(_cloud.timer);
        _cloud.timer = setTimeout(flushCloud, 20000);
    } finally {
        _cloud.syncing = false;
    }
}

function _pendingDeletes() { return _readJson('nettr_pending_profile_deletes', []); }
function _setPendingDeletes(a) { try { localStorage.setItem('nettr_pending_profile_deletes', JSON.stringify(a)); } catch (e) {} }

async function retryPendingDeletes() {
    for (const n of _pendingDeletes()) {
        try { await requestHttp(firestoreUrl('/profiles/' + encodeURIComponent(n)), 'DELETE'); } catch (e) {
            if (!/404|NOT_FOUND/i.test(String((e && e.message) || e))) continue;
        }
        _setPendingDeletes(_pendingDeletes().filter(x => x !== n));
    }
}

async function deleteProfileFromFirestore(profileName) {
    _setPendingDeletes(Array.from(new Set(_pendingDeletes().concat([profileName]))));
    await retryPendingDeletes();
}

async function fetchProfilesFromFirestore() {
    try {
        await retryPendingDeletes();
        let all = [], token = '';
        for (let i = 0; i < 10; i++) {
            const url = firestoreUrl('/profiles?pageSize=100' + (token ? '&pageToken=' + encodeURIComponent(token) : ''));
            const data = JSON.parse(await requestHttp(url, 'GET'));
            (data.documents || []).forEach(doc => {
                let id = doc.name ? doc.name.split('/').pop() : '';
                try { id = decodeURIComponent(id); } catch (e) {}
                if (id) all.push({ name: id, avatar: _fsString(doc.fields, 'avatar') || '🦊' });
            });
            token = data.nextPageToken || '';
            if (!token) break;
        }
        const pend = _pendingDeletes();
        const local = JSON.parse(localStorage.getItem('nettr_profiles') || '[]').map(p => typeof p === 'string' ? { name: p, avatar: '🦊' } : p).filter(p => p && p.name);
        const byName = new Map();
        local.forEach(p => byName.set(p.name, p));
        all.forEach(p => { if (!pend.includes(p.name)) byName.set(p.name, p); });   // รวมโปรไฟล์ในเครื่อง + บนคลาวด์
        if (byName.size > 0) saveProfiles(Array.from(byName.values()));
    } catch (e) {
        console.error('[NETTR] Firestore fetch profiles error:', e);
    }
}

function updateHeaderProfileUI() {
    const avatarEl = document.getElementById('header-profile-avatar');
    const nameEl = document.getElementById('header-profile-name');
    if (avatarEl) avatarEl.textContent = state.currentAvatar || '🦊';
    if (nameEl) nameEl.textContent = state.currentProfile || 'ส่วนตัว';
}

function selectProfile(profileObj) {
    const name = typeof profileObj === 'string' ? profileObj : profileObj.name;
    let avatar = typeof profileObj === 'object' && profileObj.avatar ? profileObj.avatar : null;
    if (!avatar) { const f = getProfiles().find(p => p.name === name); avatar = (f && f.avatar) || '🦊'; }
    // ส่งข้อมูลโปรไฟล์เดิมขึ้นก่อนสลับ
    if (state.currentProfile && state.currentProfile !== name && _cloud.ready) { try { pushProfile(); } catch (e) {} }
    state.currentProfile = name;
    state.currentAvatar = avatar;
    try { localStorage.setItem('nettr_last_profile', name); } catch(e) {}
    if (_cloud.timer) { clearTimeout(_cloud.timer); _cloud.timer = null; }
    _cloud.ready = false;
    _cloud.syncing = false;
    loadProfileData();
    updateHeaderProfileUI();

    const modal = document.getElementById('profile-modal');
    if (modal) modal.style.display = 'none';

    if (typeof renderFavorites === 'function') renderFavorites();
    if (typeof renderHistory === 'function') renderHistory();
    cloudSyncOnSelect(name);   // โหลดจากคลาวด์ -> รวม -> อัปโหลด
}

let isManagingProfiles = false;
let selectedAvatar = '🦊';

function renderAvatarPicker() {
    const pickerGrid = document.getElementById('avatar-picker-grid');
    if (!pickerGrid) return;
    pickerGrid.innerHTML = '';
    CARTOON_AVATARS.forEach(av => {
        const div = document.createElement('div');
        div.className = `avatar-option ${av === selectedAvatar ? 'selected' : ''}`;
        div.textContent = av;
        div.addEventListener('click', () => {
            selectedAvatar = av;
            renderAvatarPicker();
        });
        pickerGrid.appendChild(div);
    });
}

function showProfileModal() {
    const modal = document.getElementById('profile-modal');
    const grid = document.getElementById('profile-grid');
    const formWrap = document.getElementById('profile-form-wrap');
    const actions = document.getElementById('profile-actions');
    const sheetsInput = document.getElementById('sheets-url-input');
    if (!modal || !grid) return;

    if (formWrap) formWrap.style.display = 'none';
    if (actions) actions.style.display = 'block';

    const profiles = getProfiles();
    grid.innerHTML = '';
    profiles.forEach(prof => {
        const name = prof.name;
        const avatar = prof.avatar || '🦊';

        const wrap = document.createElement('div');
        wrap.className = 'profile-card-wrap';

        const card = document.createElement('button');
        card.type = 'button';
        card.className = 'profile-card';
        card.tabIndex = 0;
        const avEl = document.createElement('div');
        avEl.className = 'profile-avatar';
        avEl.textContent = avatar;
        const nmEl = document.createElement('div');
        nmEl.className = 'profile-name';
        nmEl.textContent = name;
        card.appendChild(avEl);
        card.appendChild(nmEl);
        card.addEventListener('click', () => {
            if (isManagingProfiles) return;
            selectProfile(prof);
        });
        wrap.appendChild(card);

        const delBadge = document.createElement('div');
        delBadge.className = 'profile-delete-badge';
        delBadge.textContent = '✕';
        delBadge.style.display = isManagingProfiles ? 'flex' : 'none';
        delBadge.title = 'ลบโปรไฟล์';
        delBadge.addEventListener('click', (e) => {
            e.stopPropagation();
            if (profiles.length <= 1) {
                if (window.AndroidBridge && window.AndroidBridge.showToast) window.AndroidBridge.showToast('ต้องมีโปรไฟล์อย่างน้อย 1 โปรไฟล์');
                return;
            }
            if (confirm(`ต้องการลบโปรไฟล์ "${name}" ใช่หรือไม่?`)) {
                const updated = profiles.filter(p => p.name !== name);
                saveProfiles(updated);
                deleteProfileFromFirestore(name);
                showProfileModal();
            }
        });
        wrap.appendChild(delBadge);
        grid.appendChild(wrap);
    });

    modal.style.display = 'flex';
}

// Setup profile modal event listeners on DOMContentLoaded
window.addEventListener('DOMContentLoaded', async () => {

    // Initialize profiles & check startup profile
    const profiles = getProfiles();
    const lastProf = localStorage.getItem('nettr_last_profile');
    const found = profiles.find(p => p.name === lastProf);
    if (found) {
        selectProfile(found);
    } else if (profiles.length > 0) {
        selectProfile(profiles[0]);
    } else {
        showProfileModal();
    }

    // รายชื่อโปรไฟล์จากคลาวด์ โหลดเบื้องหลัง ไม่บล็อกการเปิดแอป
    fetchProfilesFromFirestore().then(() => {
        const m = document.getElementById('profile-modal');
        if (m && m.style.display === 'flex') showProfileModal();
    });

    // ส่งข้อมูลขึ้นคลาวด์ทันทีเมื่อออกจากแอป / พักหน้าจอ
    document.addEventListener('visibilitychange', () => { if (document.hidden) flushCloud(); });
    window.addEventListener('pagehide', () => { flushCloud(); });

    // Switch profile button
    const btnSwitch = document.getElementById('btn-switch-profile');
    if (btnSwitch) {
        btnSwitch.addEventListener('click', () => {
            showProfileModal();
        });
    }

    // Add profile button
    const btnAdd = document.getElementById('btn-add-profile');
    const btnManage = document.getElementById('btn-manage-profiles');
    const formWrap = document.getElementById('profile-form-wrap');
    const actions = document.getElementById('profile-actions');
    const inputName = document.getElementById('profile-name-input');
    const btnSave = document.getElementById('btn-save-profile');
    const btnCancel = document.getElementById('btn-cancel-profile');

    if (btnAdd && formWrap && actions) {
        btnAdd.addEventListener('click', () => {
            actions.style.display = 'none';
            formWrap.style.display = 'block';
            selectedAvatar = CARTOON_AVATARS[Math.floor(Math.random() * CARTOON_AVATARS.length)];
            renderAvatarPicker();
            if (inputName) { inputName.value = ''; inputName.focus(); }
        });
    }

    if (btnManage) {
        btnManage.addEventListener('click', () => {
            isManagingProfiles = !isManagingProfiles;
            btnManage.textContent = isManagingProfiles ? 'เสร็จสิ้น' : 'จัดการโปรไฟล์';
            btnManage.style.borderColor = isManagingProfiles ? '#e50914' : '#555';
            btnManage.style.color = isManagingProfiles ? '#fff' : '#ccc';
            showProfileModal();
        });
    }

    if (btnCancel && formWrap && actions) {
        btnCancel.addEventListener('click', () => {
            formWrap.style.display = 'none';
            actions.style.display = 'block';
        });
    }

    if (btnSave && inputName) {
        btnSave.addEventListener('click', () => {
            const name = inputName.value.trim();
            if (!name) return;
            if (!isValidProfileName(name)) {
                if (window.AndroidBridge && window.AndroidBridge.showToast) window.AndroidBridge.showToast('ชื่อโปรไฟล์ไม่ถูกต้อง (ห้ามมีเครื่องหมาย / และยาวไม่เกิน 20 ตัวอักษร)');
                return;
            }
            const profiles = getProfiles();
            let target = profiles.find(p => p.name === name);
            if (!target) {
                target = { name: name, avatar: selectedAvatar };
                profiles.push(target);
                saveProfiles(profiles);
                _setPendingDeletes(_pendingDeletes().filter(x => x !== name));
            }
            selectProfile(target);   // ส่ง object พร้อมรูปโปรไฟล์ที่เลือก (เดิมส่งแค่ชื่อ รูปเลยหายเป็น 🦊)
        });
    }
});


// ---- System bars watchdog: if no player is open, make sure the phone's status/navigation bars are visible ----
(function () {
    const sync = () => {
        try {
            if (window.AndroidBridge && window.AndroidBridge.syncSystemBars) {
                window.AndroidBridge.syncSystemBars(document.body.classList.contains('player-open'));
            }
        } catch (e) {}
    };
    setInterval(sync, 2500);
    document.addEventListener('visibilitychange', sync);
    window.addEventListener('focus', sync);
})();
