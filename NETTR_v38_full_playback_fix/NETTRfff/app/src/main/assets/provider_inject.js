// NETTR: จัดหน้าเล่นของ AnimeRuka / Anime-Waku (ธีม DooPlay) ให้เหลือแต่ตัวเล่นเต็มจอ
// - /ep/...      : ซ่อนทุกอย่างยกเว้น #playcontainer (ตัวเล่น) + ปุ่มเลือกตัวเล่น หลัก/สำรอง1/สำรอง2
// - /player/...  : หน้ากลางของ anime-waku ที่ครอบตัวเล่นจริง ให้ iframe เต็มจอ
(function () {
    if (window.__nettrProv) return;
    window.__nettrProv = true;
    try { window.open = function () { return null; }; } catch (e) {}
    var h = location.hostname, p = location.pathname;
    var isFairy = /(^|\.)fairyanime\.net$/.test(h);
    var is037 = /(^|\.)037hddmovie\.net$/.test(h);
    var isNung2 = /(^|\.)nung2-hdd\.com$/.test(h);
    if (!isFairy && !is037 && !isNung2 && !/(^|\.)(animeruka\.com|anime-waku\.com)$/.test(h)) return;

    // ---- relay between the app page (via Android) and the player frames inside this page ----
    if (window.top === window) {
        // player frame -> app (time updates, playing, ended, remote keys)
        window.addEventListener('message', function (e) {
            try {
                var d = e.data;
                if (d && typeof d.type === 'string' && d.type.indexOf('nettr_') === 0 && e.source !== window && window.NettrProv) {
                    window.NettrProv.post(JSON.stringify(d));
                }
            } catch (err) {}
        });
        // app -> player frames (resume position, seek, play/pause)
        window.__nettrDown = function (json) {
            try {
                var d = JSON.parse(json);
                if (d.type === 'nettr_select_server') {
                    // สลับตัวเล่นหลัก(1) / สำรอง(2) ด้วยปุ่มของธีมเอง
                    var opt = document.querySelector('.dooplay_player_option[data-nume="' + d.n + '"]') ||
                              document.getElementById('player-option-' + d.n);
                    if (opt) opt.click();
                    return;
                }
                // ตัวเล่น (<video>) อาจอยู่ในหน้านี้เองโดยตรง: ให้สคริปต์ skin ของหน้านี้ได้รับด้วย
                if (d.type === 'nettr_skin') { try { window.postMessage(d, '*'); } catch (err) {} }
                var frames = document.querySelectorAll('iframe');
                for (var i = 0; i < frames.length; i++) {
                    try { frames[i].contentWindow.postMessage(d, '*'); } catch (err) {}
                }
            } catch (err) {}
        };
    }

    var css = '';
    if (isNung2) {
        // NUNG2-HDD: เหลือเฉพาะ iframe#frame (ตัวเล่นเต็มเรื่อง) เต็มจอ ซ่อนแบนเนอร์/เมนู/ตัวอย่างหนัง/ข้อความทั้งหมด
        // ไม่ย้ายตัวเล่นออกจากหน้า เพราะตัวเล่น streamhls ตรวจ referrer ของหน้าแม่
        css = 'html,body{width:100vw!important;height:100vh!important;min-width:0!important;overflow:hidden!important;background:#000!important;margin:0!important;padding:0!important}' +
              'body *{visibility:hidden!important}' +
              'iframe#frame{visibility:visible!important;position:fixed!important;inset:0!important;top:0!important;left:0!important;right:0!important;bottom:0!important;width:100vw!important;height:100vh!important;max-width:none!important;max-height:none!important;min-width:0!important;min-height:0!important;transform:none!important;margin:0!important;padding:0!important;border:0!important;background:#000!important;z-index:2147483647!important}' +
              'iframe.trailersframe,.trailerx,.rIdV-mid,.rIdV-mid-end{display:none!important}';
        // เผื่อธีมสร้าง iframe ตัวเล่นแบบ lazy (data-src) หรือ id ต่างไป: ติด id=frame ให้ iframe ตัวเล่นเสมอ
        var fixFrame = function () {
            try {
                var list = document.querySelectorAll('.filmicerik iframe, .filmcontent iframe, .player_wraper iframe');
                for (var i = 0; i < list.length; i++) {
                    var f = list[i];
                    if (f.classList.contains('trailersframe')) continue;
                    var ds = f.getAttribute('data-src');
                    if (ds && !f.getAttribute('src')) f.setAttribute('src', ds);
                    if (!document.getElementById('frame')) f.id = 'frame';
                }
            } catch (e) {}
        };
        document.addEventListener('DOMContentLoaded', fixFrame);
        setTimeout(fixFrame, 800);
        setTimeout(fixFrame, 2000);
    } else if (is037) {        // 037HDD: เหลือเฉพาะ .playback / .player-source / iframe.res-iframe เต็มจอ ไม่มีโฆษณาบนหน้าเว็บ
        css = 'html,body{width:100vw!important;height:100vh!important;min-width:0!important;overflow:hidden!important;background:#000!important;margin:0!important;padding:0!important}' +
              'body *{visibility:hidden!important}' +
              '.playback,.playback *,.player-source,.player-source *{visibility:visible!important}' +
              '.playback,.player-source{position:fixed!important;inset:0!important;top:0!important;left:0!important;right:0!important;bottom:0!important;width:100vw!important;height:100vh!important;max-width:none!important;max-height:none!important;transform:none!important;z-index:2147483646!important;background:#000!important;margin:0!important;padding:0!important}' +
              'iframe.res-iframe,.player-source iframe{position:fixed!important;inset:0!important;top:0!important;left:0!important;right:0!important;bottom:0!important;width:100vw!important;height:100vh!important;max-width:none!important;max-height:none!important;transform:none!important;border:0!important;z-index:2147483647!important}';
    } else if (isFairy) {
        // FairyAnime: /watch/XXXX.html -> เหลือแต่ #video_player (iframe ตัวเล่นจริง) เต็มจอ
        if (p.indexOf('/watch/') !== 0) return;
        // ใช้ switch_play(1) (playback/v/) แทน playback/f/ เพื่อข้ามตัวเล่นโฆษณา pre-roll
        document.addEventListener('DOMContentLoaded', function () {
            try {
                if (typeof window.switch_play === 'function') {
                    window.switch_play(1);
                    var fr = document.querySelector('#video_player iframe[data-src]');
                    if (fr && !fr.getAttribute('src')) fr.setAttribute('src', fr.getAttribute('data-src'));
                }
            } catch (e) {}
        });
        css = 'html,body{overflow:hidden!important;background:#000!important;margin:0!important;padding:0!important}' +
              'body *{visibility:hidden!important}' +
              '#video_player,#video_player *{visibility:visible!important}' +
              '#video_player{position:fixed!important;top:0!important;left:0!important;right:0!important;bottom:0!important;width:100vw!important;height:100vh!important;' +
              'z-index:2147483646!important;background:#000!important;margin:0!important;padding:0!important;max-width:none!important}' +
              '#video_player .embed-responsive{position:absolute!important;top:0!important;left:0!important;width:100%!important;height:100%!important;padding:0!important;margin:0!important}' +
              '#video_player iframe{position:absolute!important;top:0!important;left:0!important;width:100%!important;height:100%!important;border:0!important}';
    } else if (p.indexOf('/player/') === 0) {
        css = 'html,body,.wrapper,#app,.videocontent,#load-iframe{width:100%!important;height:100%!important;margin:0!important;padding:0!important;overflow:hidden!important;background:#000!important}' +
              '#embedvideo{width:100%!important;height:100%!important;border:0!important}';
    } else if (p.indexOf('/ep/') === 0) {
        css = 'html,body{overflow:hidden!important;background:#000!important;margin:0!important;padding:0!important}' +
              'body *{visibility:hidden!important}' +
              '#playcontainer,#playcontainer *{visibility:visible!important}' +
              '#playcontainer{position:fixed!important;top:0!important;left:0!important;right:0!important;bottom:0!important;width:100vw!important;height:100vh!important;' +
              'z-index:2147483646!important;background:#000!important;margin:0!important;padding:0!important;max-width:none!important}' +
              '#playcontainer #dooplay_player_response,#playcontainer .pframe{position:absolute!important;top:0!important;left:0!important;right:0!important;bottom:0!important;' +
              'width:100%!important;height:100%!important;margin:0!important;padding:0!important;max-width:none!important}' +
              '#playcontainer iframe{position:absolute!important;top:0!important;left:0!important;width:100%!important;height:100%!important;border:0!important}';
    } else {
        return;
    }

    function addCss() {
        try {
            if (document.getElementById('nettr-prov-css')) return;
            var root = document.head || document.documentElement;
            if (!root) return; // document-start: ยังไม่มี <html> ให้ลองใหม่ภายหลัง
            var s = document.createElement('style');
            s.id = 'nettr-prov-css';
            s.textContent = css;
            root.appendChild(s);
        } catch (e) {}
    }
    addCss();
    // ถ้าตอน document-start ยังไม่มี <html>/<head> ให้ใส่ซ้ำเมื่อเอกสารพร้อม (กัน CSS หายแล้วเห็นหน้าเว็บเต็ม)
    document.addEventListener('readystatechange', addCss);
    document.addEventListener('DOMContentLoaded', addCss);
    setTimeout(addCss, 300);

    if (p.indexOf('/ep/') !== 0) return;

})();
