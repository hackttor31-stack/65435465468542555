// NETTR stream sniffer: รันทันทีที่เริ่มเอกสารในทุกเฟรมของเว็บตัวเล่น (รวมเฟรมซ้อน)
// รายงาน URL ของวิดีโอไปที่หน้าแอป โดยดูจากชนิดไฟล์ที่เซิร์ฟเวอร์ตอบกลับ (ไม่พึ่งนามสกุล .m3u8/.mp4)
(function () {
    if (window.top === window) return; // only inside player frames, never the app page itself
    if (window.__nettrSniff) return;
    window.__nettrSniff = true;
    var sent = {};
    var VIDEO_CT = /mpegurl|video\/(mp4|webm|x-matroska|mp2t)/i;

    function isLikelyAdUrl(url) {
        var s = String(url || '').toLowerCase();
        return /zeed4k\.com|redkong89\.cc|doubleclick\.net|googlesyndication\.com|googleadservices\.com|\/ad-playlists\//.test(s) ||
            /[\/?&._-](vast|vpaid|preroll|pre-roll|midroll|postroll|adserver|adtag)([\/?&=._-]|$)/.test(s);
    }

    function report(url, why, isHls) {
        try {
            if (!url || typeof url !== 'string' || isLikelyAdUrl(url)) return;
            if (/^(blob:|data:|about:)/i.test(url)) return;
            var abs = new URL(url, location.href).href;
            if (sent[abs]) return;
            sent[abs] = 1;
            window.top.postMessage({ type: 'nettr_stream', url: abs, referer: location.href, origin: location.origin, why: why, isHls: !!isHls }, '*');
        } catch (e) {}
    }

    // XMLHttpRequest
    try {
        var xo = XMLHttpRequest.prototype.open;
        XMLHttpRequest.prototype.open = function (m, u) {
            try {
                var self = this, url = u;
                if (/\.(m3u8|mp4)(\?|#|$)/i.test(String(u))) report(String(u), 'xhr-ext', /\.m3u8(\?|#|$)/i.test(String(u)));
                this.addEventListener('readystatechange', function () {
                    if (self.readyState === 2) {
                        var ct = self.getResponseHeader('content-type') || '';
                        if (VIDEO_CT.test(ct)) report(self.responseURL || String(url), 'xhr-ct', /mpegurl/i.test(ct));
                    }
                });
            } catch (e) {}
            return xo.apply(this, arguments);
        };
    } catch (e) {}

    // fetch
    try {
        var of = window.fetch;
        if (of) {
            window.fetch = function (input) {
                var p = of.apply(this, arguments);
                try {
                    var reqUrl = typeof input === 'string' ? input : (input && input.url);
                    if (/\.(m3u8|mp4)(\?|#|$)/i.test(String(reqUrl))) report(String(reqUrl), 'fetch-ext', /\.m3u8(\?|#|$)/i.test(String(reqUrl)));
                    p.then(function (res) {
                        try {
                            var ct = res.headers.get('content-type') || '';
                            if (VIDEO_CT.test(ct)) report(res.url || reqUrl, 'fetch-ct', /mpegurl/i.test(ct));
                        } catch (e) {}
                    }).catch(function () {});
                } catch (e) {}
                return p;
            };
        }
    } catch (e) {}

    // <video src=...> / <source> (ได้ URL จริงเมื่อเริ่มโหลด)
    try {
        document.addEventListener('loadstart', function (ev) {
            var t = ev.target;
            if (t && (t.tagName === 'VIDEO' || t.tagName === 'AUDIO')) report(t.currentSrc || t.src, 'media-loadstart');
        }, true);
    } catch (e) {}
})();
