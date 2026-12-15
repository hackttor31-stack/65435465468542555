(function() {
    // Run only once per frame (the agent can arrive both via document-start injection and via patched HTML)
    if (window.__nettrAgent) return;
    window.__nettrAgent = true;
    console.log("[NETTR] Injected Player Agent v3 initialized");
    // Block popups / popunder ad tabs opened by player scripts
    try { window.open = function() { return null; }; } catch(e) {}
    var params = new URLSearchParams(window.location.search);
    var resumeTime = parseFloat(params.get('nettr_resume') || '0');
    var hasResumed = false;
    var toastShown = false;
    var autoPlayTriggered = false;
    var autoPlayPendingUntil = 0;
    var lastAutoPlayAttempt = 0;
    // เริ่มเล่นจริงแล้ว (วิดีโอหลัก) -> เลิกบังคับ play ซ้ำ ไม่งั้นผู้ใช้กดหยุดแล้วมันเล่นเอง
    var playbackStarted = false;

    // Inject CSS to ensure 100% full-screen and clean view without any Histats or popups
    try {
        var style = document.createElement('style');
        style.id = 'nettr-injected-style';
        style.textContent = `
            html, body, #stage, .mp-stage, .mp-frame, .embed-responsive, .embed-responsive-item, iframe, .wrap, .stage, #player, .jwplayer {
                width: 100vw !important;
                height: 100vh !important;
                max-width: 100vw !important;
                max-height: 100vh !important;
                position: fixed !important;
                inset: 0 !important;
                top: 0 !important;
                left: 0 !important;
                right: 0 !important;
                bottom: 0 !important;
                margin: 0 !important;
                padding: 0 !important;
                border: none !important;
                background: #000 !important;
                box-sizing: border-box !important;
                overflow: hidden !important;
            }
            #overlay, #resumeModal, .btn-out-ads, .ad-overlay, .preroll-ad, .ads-container, [href*="zeed4k"], [src*="zeed4k"], .popup-ad, .ad-popup,
            #adgate-popup, #adgate-ad-player, #adgate-ad-click, .adgate-ad-actions, #adgate-sources {
                display: none !important;
                opacity: 0 !important;
                pointer-events: none !important;
                visibility: hidden !important;
            }
            /* Big centre play button: no white disc behind it, half the size */
            .jw-display-icon-container, .jw-display .jw-icon-display, .jw-icon-display,
            .vjs-big-play-button, .plyr__control--overlaid, .play-btn, #playBtn {
                background: transparent !important;
                background-color: transparent !important;
                box-shadow: none !important;
                border: none !important;
                transform-origin: center center !important;
                transform: scale(0.5) !important;
            }
            .jw-display-icon-container .jw-icon, .jw-icon-display .jw-svg-icon {
                background: transparent !important;
            }
            #histats_counter, [id*="histats"], [src*="histats"], [href*="histats"], .noshow, a[href*="histats"], .mp-hidden {
                display: none !important;
                visibility: hidden !important;
                opacity: 0 !important;
                pointer-events: none !important;
                height: 0 !important;
                width: 0 !important;
            }
        `;
        document.head.appendChild(style);
    } catch(e) {}

    // Auto-remove ad overlays and blockers (like abysscdn's #overlay)
    function clearOverlays() {
        try {
            var ov = document.getElementById('overlay');
            if (ov) ov.remove();
            if (window.urls && Array.isArray(window.urls)) window.urls = [];
        } catch(e) {}
    }
    clearOverlays();

    // Combined efficient check for ads and overlays (stops interval once main video plays)
    var adInterval = setInterval(function() {
        clearOverlays();
        try {
            var v = document.querySelector('video');
            if (v && !v.paused) {
                var d = v.duration;
                if (isFinite(d) && d > 35) {
                    if (v.playbackRate === 16.0) v.playbackRate = 1.0;
                    v.muted = false;
                    clearInterval(adInterval);
                    console.log('[NETTR] Main video playing, stopped ad check interval to maximize CPU performance');
                    return;
                }
                if (isFinite(d) && d > 0 && d <= 35) {
                    v.muted = true;
                    if (v.playbackRate !== 16.0) v.playbackRate = 16.0;
                }
            }
            var skipBtns = document.querySelectorAll('button, .ads-skip, .skip-button, [class*="skip"], [id*="skip"], #adgate-popup-close, #adgate-skip');
            for (var i = 0; i < skipBtns.length; i++) {
                var txt = (skipBtns[i].textContent || '').trim().toLowerCase();
                if ((txt.includes('skip') || txt.includes('ข้าม') || txt.includes('ปิดโฆษณา')) &&
                    !skipBtns[i].getAttribute('data-nettr-skip-clicked')) {
                    skipBtns[i].setAttribute('data-nettr-skip-clicked', '1');
                    try { skipBtns[i].click(); } catch(e) {}
                    // หลังข้ามโฆษณา ให้ปลดล็อกการลองเล่นอีกครั้ง เผื่อคำสั่ง Play แรกถูกใช้กับโฆษณา
                    autoPlayTriggered = false;
                    autoPlayPendingUntil = Date.now() + 700;
                    setTimeout(function() {
                        if (!playbackStarted) {
                            autoPlayTriggered = false;
                            autoPlayPendingUntil = 0;
                            tryAutoClick();
                        }
                    }, 900);
                }
            }
            var agPlay = document.getElementById('adgate-play') || document.getElementById('adgate-start-layer');
            if (agPlay && agPlay.offsetParent !== null) {
                try { agPlay.click(); } catch(e) {}
            }
        } catch(e) {}
    }, 500);

    // =====================================================
    // AUTOPLAY — คลิกปุ่มเล่นอัตโนมัติ (abysscdn / marimo)
    // =====================================================

    // 0. จัดการ popup "Continue watching" ของ abysscdn — กดปุ่ม Continue อัตโนมัติ
    function dismissContinueDialog() {
        try {
            // หาปุ่มที่มีข้อความ Continue / Continue watching (ภาษาอังกฤษ)
            var allBtns = document.querySelectorAll('button, .btn, [role="button"], a.button');
            for (var i = 0; i < allBtns.length; i++) {
                var txt = (allBtns[i].textContent || '').trim().toLowerCase();
                if (txt.startsWith('continue') || txt === 'ok' || txt === 'yes') {
                    allBtns[i].click();
                    console.log("[NETTR] Clicked Continue dialog button:", allBtns[i].textContent);
                    return true;
                }
            }
            // ค้นหา dialog/modal ที่มีคำว่า "Continue watching"
            var dialogs = document.querySelectorAll('.modal, .dialog, .popup, [class*="modal"], [class*="dialog"], [class*="popup"]');
            for (var d = 0; d < dialogs.length; d++) {
                var dlgText = (dialogs[d].textContent || '').toLowerCase();
                if (dlgText.includes('continue watching') || dlgText.includes('continue')) {
                    var greenBtn = dialogs[d].querySelector('button[style*="green"], .btn-success, button:first-of-type, .btn:first-of-type');
                    if (greenBtn) {
                        greenBtn.click();
                        console.log("[NETTR] Clicked green Continue button in dialog");
                        return true;
                    }
                }
            }
        } catch(e) {}
        return false;
    }

    function tryAutoClick() {
        if (playbackStarted || Date.now() < autoPlayPendingUntil) return;
        // จำกัดความถี่ ป้องกันการคลิกปุ่ม Play ซ้ำจนกลายเป็น Pause
        if (Date.now() - lastAutoPlayAttempt < 1800) return;
        // ถ้าวิดีโอสั้นกำลังเล่นอยู่ ให้ถือว่าเป็นโฆษณาและรอให้ข้าม/จบก่อน
        try {
            var activeVideo = document.querySelector('video');
            if (activeVideo && !activeVideo.paused && isFinite(activeVideo.duration) && activeVideo.duration > 0 && activeVideo.duration <= 60) return;
        } catch(e) {}
        if (autoPlayTriggered) return;

        // ก่อนอื่นเลย: ปิด dialog "Continue watching" ก่อนถ้ามี
        dismissContinueDialog();

        try {
            // 1. HTML5 video element — ลองเล่นตรงก่อน
            var v = document.querySelector('video');
            if (v && v.paused && v.readyState >= 2) {
                lastAutoPlayAttempt = Date.now();
                var p = v.play();
                autoPlayTriggered = true;
                autoPlayPendingUntil = Date.now() + 2500;
                if (p && p.then) p.then(function() {
                    // Promise สำเร็จไม่ได้แปลว่าวิดีโอหลักเริ่มเล่นแล้ว (อาจเป็นโฆษณา)
                    setTimeout(function() {
                        if (!playbackStarted && v.paused) {
                            autoPlayTriggered = false;
                            autoPlayPendingUntil = 0;
                        }
                    }, 2200);
                }).catch(function() {
                    autoPlayTriggered = false;
                    autoPlayPendingUntil = 0;
                });
                console.log("[NETTR] AutoPlay: requested video.play(); waiting for main playback");
                return;
            }

            // 2. abysscdn — ปุ่มเล่นตรงกลาง (.play-btn, .vjs-big-play-button, [class*="play"])
            //    หลีกเลี่ยง dialog button (ที่ขึ้นต้น continue/cancel)
            var playSelectors = [
                '.play-btn', '.vjs-big-play-button', '.plyr__control--overlaid',
                '#playBtn', '[aria-label="Play"]', '[title="Play"]',
                '.jw-icon-display', '.jw-display-icon-container'
            ];
            for (var i = 0; i < playSelectors.length; i++) {
                var btn = document.querySelector(playSelectors[i]);
                if (btn) {
                    lastAutoPlayAttempt = Date.now();
                    btn.click();
                    autoPlayTriggered = true;
                    autoPlayPendingUntil = Date.now() + 2500;
                    setTimeout(function() {
                        var current = document.querySelector('video');
                        if (!playbackStarted && (!current || current.paused)) {
                            autoPlayTriggered = false;
                            autoPlayPendingUntil = 0;
                        }
                    }, 2300);
                    console.log("[NETTR] AutoPlay: clicked", playSelectors[i], "; waiting for main playback");
                    return;
                }
            }

            // 3. JWPlayer
            if (window.jwplayer && typeof window.jwplayer === 'function') {
                var jw = window.jwplayer('player') || window.jwplayer();
                if (jw && typeof jw.getState === 'function') {
                    var st = jw.getState();
                    if (st === 'idle' || st === 'paused') {
                        lastAutoPlayAttempt = Date.now();
                        jw.play(true);
                        autoPlayTriggered = true;
                        autoPlayPendingUntil = Date.now() + 2500;
                        setTimeout(function() {
                            try {
                                if (!playbackStarted && jw.getState() !== 'playing') {
                                    autoPlayTriggered = false;
                                    autoPlayPendingUntil = 0;
                                }
                            } catch(e) {}
                        }, 2300);
                        console.log("[NETTR] AutoPlay: jwplayer.play(); waiting for main playback");
                        return;
                    }
                }
            }
        } catch(e) {
            console.warn("[NETTR] AutoPlay error:", e);
        }
    }

    // ซ่อนแผง "Continue watching" ของตัวเล่นทันทีที่โผล่ (ไม่รอรอบ poll) แล้วกด Continue ให้
    // แผงนี้คือหน้าต่างสีดำที่เคยบังจอตอนกด "รับชมต่อ" (แอปส่งเวลาเดิมเองอยู่แล้ว)
    try {
        var CONT_SEL = '.modal, .dialog, .popup, [class*="modal"], [class*="dialog"], [class*="popup"]';
        var contObserver = new MutationObserver(function(muts) {
            for (var m = 0; m < muts.length; m++) {
                var added = muts[m].addedNodes;
                for (var n = 0; n < added.length; n++) {
                    var el = added[n];
                    if (!el || el.nodeType !== 1) continue;
                    var txt = (el.textContent || '');
                    if (txt.length > 600 || txt.toLowerCase().indexOf('continue') === -1) continue;
                    var box = (el.matches && el.matches(CONT_SEL)) ? el : (el.closest ? el.closest(CONT_SEL) : null);
                    if (!box && el.querySelector) box = el.querySelector(CONT_SEL);
                    if (!box) box = el;
                    box.style.setProperty('visibility', 'hidden', 'important');
                    box.style.setProperty('opacity', '0', 'important');
                    box.style.setProperty('pointer-events', 'none', 'important');
                    dismissContinueDialog();
                    console.log('[NETTR] Hid Continue-watching dialog');
                }
            }
        });
        contObserver.observe(document.documentElement, { childList: true, subtree: true });
    } catch(e) {}

    // เรียก autoclick ซ้ำๆ จนกว่าจะสำเร็จ (รอ player โหลด)
    var autoClickAttempts = 0;
    var autoClickTimer = setInterval(function() {
        autoClickAttempts++;
        if (autoClickAttempts > 80) {
            clearInterval(autoClickTimer);
            return;
        }
        tryAutoClick();
        if (autoClickAttempts === 5) {
            try {
                var v = document.querySelector('video');
                if (v && v.paused) { v.play().catch(function() {}); }
            } catch(e) {}
        }
    }, 300);

    function showResumeToast(seconds) {
        if (toastShown) return;
        toastShown = true;
        try {
            var m = Math.floor(seconds / 60);
            var s = Math.floor(seconds % 60);
            var timeStr = m + ':' + (s < 10 ? '0' : '') + s;
            var div = document.createElement('div');
            div.style.cssText = 'position:fixed;bottom:75px;left:50%;transform:translateX(-50%);background:rgba(229,9,20,0.92);color:#fff;padding:8px 18px;border-radius:24px;font-size:14px;font-weight:bold;z-index:999999;box-shadow:0 4px 16px rgba(0,0,0,0.7);font-family:sans-serif;pointer-events:none;transition:opacity 0.6s ease;';
            div.textContent = '▶ เล่นต่อจากเวลาเดิม (' + timeStr + ')';
            document.body.appendChild(div);
            setTimeout(function() {
                div.style.opacity = '0';
                setTimeout(function() { div.remove(); }, 600);
            }, 3000);
        } catch(e) {}
    }

    // Force highest quality and instant playback
    function triggerPlayAndQuality(playerInst) {
        try {
            if (playerInst && typeof playerInst.getQualityLevels === 'function') {
                var levels = playerInst.getQualityLevels();
                if (levels && levels.length > 0) {
                    // Set to highest quality available (e.g. 1080p / 720p)
                    var bestIdx = levels.length - 1;
                    playerInst.setCurrentQuality(bestIdx);
                    console.log("[NETTR] Selected highest quality level:", levels[bestIdx]);
                }
            }
        } catch(e) {}

        try {
            if (playerInst && typeof playerInst.getState === 'function' && playerInst.getState() === 'playing') {
                playbackStarted = true;
            }
        } catch(e) {}
        if (playbackStarted) return;

        try {
            if (playerInst && typeof playerInst.play === 'function') {
                var st = typeof playerInst.getState === 'function' ? playerInst.getState() : '';
                if (st !== 'playing') {
                    playerInst.play(true);
                    console.log("[NETTR] Triggered playerInst.play()");
                }
            }
        } catch(e) {}

        try {
            var v = document.querySelector('video');
            if (v && v.paused) {
                v.muted = false;
                var promise = v.play();
                if (promise && promise.catch) {
                    promise.catch(function() {
                        v.muted = true;
                        v.play();
                    });
                }
            }
        } catch(e) {}
    }

    var resumeAttempts = 0;
    var resumedPosted = false;

    // A video can only be sought if it is long enough (skips short pre-roll ads) and has metadata.
    function videoOk(v) {
        if (!v || typeof v.currentTime !== 'number') return false;
        var d = v.duration;
        return !isFinite(d) || d > resumeTime + 5;
    }

    function tryResume(target) {
        if (hasResumed || resumeTime <= 5 || resumeAttempts > 25) return;
        try {
            if (target && typeof target.currentTime === 'number') {
                if (!videoOk(target) || target.readyState < 1) return;
                resumeAttempts++;
                target.currentTime = resumeTime;
                hasResumed = true;
                // Verify the seek really stuck: players often jump back to 0:00 while still loading
                setTimeout(function() {
                    try {
                        if (target.currentTime < resumeTime - 5 && videoOk(target)) {
                            hasResumed = false;
                            console.log("[NETTR] Resume did not stick, retrying");
                        }
                    } catch(e) {}
                }, 2000);
                showResumeToast(resumeTime);
                console.log("[NETTR] Resumed HTML5 video to", resumeTime);
            } else if (window.jwplayer && typeof window.jwplayer === 'function') {
                var jw = window.jwplayer('player') || window.jwplayer();
                if (jw && typeof jw.seek === 'function') {
                    resumeAttempts++;
                    jw.seek(resumeTime);
                    hasResumed = true;
                    setTimeout(function() {
                        try {
                            if (typeof jw.getPosition === 'function' && jw.getPosition() < resumeTime - 5) {
                                hasResumed = false;
                            }
                        } catch(e) {}
                    }, 2000);
                    showResumeToast(resumeTime);
                    console.log("[NETTR] Resumed JWPlayer to", resumeTime);
                }
            } else if (window.player && typeof window.player.seek === 'function') {
                resumeAttempts++;
                window.player.seek(resumeTime);
                hasResumed = true;
                showResumeToast(resumeTime);
            }
        } catch(e) {
            console.warn("[NETTR] Resume error:", e);
        }
    }

    var lastReported = 0;
    // Capture media events on document (useCapture = true catches non-bubbling media events)
    document.addEventListener('timeupdate', function(e) {
        var v = e.target;
        if (!v || typeof v.currentTime !== 'number') return;
        if (!hasResumed && resumeTime > 5 && v.currentTime < resumeTime) {
            tryResume(v);
        }
        // Confirm to the app once playback is really at the resume position
        if (resumeTime > 5 && !resumedPosted && videoOk(v) && v.currentTime >= resumeTime - 5) {
            resumedPosted = true;
            try { window.parent.postMessage({ type: 'nettr_resumed' }, '*'); } catch(err) {}
        }
        var now = Date.now();
        if (now - lastReported > 1500) {
            lastReported = now;
            try {
                window.parent.postMessage({
                    type: 'nettr_timeupdate',
                    currentTime: v.currentTime,
                    duration: v.duration || 0
                }, '*');
            } catch(err) {}
        }
    }, true);

    document.addEventListener('playing', function(e) {
        try {
            var pd = e.target && e.target.duration;
            // ยืนยันเฉพาะวิดีโอหลัก ไม่ใช่โฆษณาสั้นๆ
            if (!isFinite(pd) || pd > 60) {
                playbackStarted = true;
                autoPlayTriggered = true;
                autoPlayPendingUntil = 0;
                console.log('[NETTR] Confirmed main video playback');
            } else {
                // โฆษณากำลังเล่นอยู่ ยังไม่ถือว่าวิดีโอหลักเริ่มแล้ว
                autoPlayTriggered = false;
                autoPlayPendingUntil = 0;
            }
        } catch(err) {}
        if (!hasResumed && resumeTime > 5) {
            tryResume(e.target);
        }
        // Tell the app that real playback started (used to detect a black / dead main player)
        try { window.parent.postMessage({ type: 'nettr_playing' }, '*'); } catch(err) {}
    }, true);

    // The app pushes the saved position by message (works even when the real <video> lives in a
    // nested iframe that never sees the ?nettr_resume= URL). Forward it down to child frames too.
    window.addEventListener('message', function(e) {
        try {
            var d = e.data;
            if (!d || d.type !== 'nettr_resume' || e.source !== window.parent) return;
            var t = parseFloat(d.time || 0);
            if (!hasResumed && t > 5) {
                resumeTime = t;
                var v = document.querySelector('video');
                if (v && (v.readyState >= 1 || v.currentTime > 0)) tryResume(v);
            }
            var frames = document.querySelectorAll('iframe');
            for (var i = 0; i < frames.length; i++) {
                try { frames[i].contentWindow.postMessage(d, '*'); } catch(err) {}
            }
        } catch(err) {}
    });

    // Relay nettr_* messages coming from nested player frames up to the app page
    window.addEventListener('message', function(e) {
        try {
            var d = e.data;
            if (d && typeof d.type === 'string' && d.type.indexOf('nettr_') === 0 &&
                window.parent !== window && e.source !== window.parent && e.source !== window) {
                window.parent.postMessage(d, '*');
            }
        } catch(err) {}
    });

    // ส่งปุ่มรีโมท/คีย์บอร์ดที่กดตอนโฟกัสอยู่ในกรอบตัวเล่น ขึ้นไปให้แอปจัดการ
    // (ไม่งั้นรีโมททีวีสั่งเลื่อน/หยุด/เปิดแถบเมนูไม่ได้ เพราะแอปไม่ได้รับปุ่มนั้น)
    var NETTR_KEYS = { ArrowLeft: 1, ArrowRight: 1, ArrowUp: 1, ArrowDown: 1, Enter: 1, ' ': 1,
        MediaPlayPause: 1, MediaPlay: 1, MediaPause: 1, MediaFastForward: 1, MediaRewind: 1, MediaTrackNext: 1 };
    document.addEventListener('keydown', function(e) {
        if (!NETTR_KEYS[e.key] || window.parent === window) return;
        try { window.parent.postMessage({ type: 'nettr_key', key: e.key }, '*'); } catch(err) { return; }
        e.preventDefault();
        e.stopPropagation(); // กันตัวเล่นของเว็บอื่นทำซ้ำ (เช่นเลื่อนเวลาซ้อน 2 ครั้ง)
    }, true);

    document.addEventListener('ended', function(e) {
        console.log("[NETTR] Video ended event fired!");
        try {
            window.parent.postMessage({
                type: 'nettr_ended'
            }, '*');
        } catch(err) {}
    }, true);

    // Backup polling for player initialization & quality & autoplay
    var attempts = 0;
    var pollInterval = setInterval(function() {
        attempts++;
        if (attempts > 150) {
            clearInterval(pollInterval);
            return;
        }

        clearOverlays();

        var jw = null;
        if (window.jwplayer && typeof window.jwplayer === 'function') {
            jw = window.jwplayer('player') || window.jwplayer();
        }

        if (jw && typeof jw.getState === 'function') {
            triggerPlayAndQuality(jw);
            if (resumeTime > 5 && !hasResumed) {
                tryResume(jw);
            }
        } else {
            var video = document.querySelector('video');
            if (video) {
                if (video.paused && !playbackStarted) {
                    try { video.play(); } catch(e) {}
                }
                if (resumeTime > 5 && !hasResumed && (video.readyState >= 1 || video.currentTime > 0)) {
                    tryResume(video);
                }
            }
        }
    }, 400);

    // Listen for remote control / parent commands (Seek, Toggle Play)
    window.addEventListener('message', function(e) {
        if (!e.data) return;
        var msg = e.data;
        if (msg.type === 'nettr_seek_relative') {
            var diff = msg.seconds || 0;
            var v = document.querySelector('video');
            if (v && typeof v.currentTime === 'number') {
                v.currentTime = Math.max(0, Math.min(v.duration || 999999, v.currentTime + diff));
            } else if (window.jwplayer && typeof window.jwplayer === 'function') {
                var jw = window.jwplayer('player') || window.jwplayer();
                if (jw && typeof jw.getPosition === 'function' && typeof jw.seek === 'function') {
                    jw.seek(Math.max(0, jw.getPosition() + diff));
                }
            }
        } else if (msg.type === 'nettr_select_server') {
            var srcBtns = document.querySelectorAll('#adgate-sources button');
            if (srcBtns && srcBtns.length > 0) {
                var curIdx = -1;
                for (var si = 0; si < srcBtns.length; si++) {
                    if (srcBtns[si].classList.contains('active') || srcBtns[si].classList.contains('is-active') || srcBtns[si].getAttribute('aria-pressed') === 'true') {
                        curIdx = si; break;
                    }
                }
                var nextIdx = (typeof msg.n === 'number' && msg.n >= 0 && msg.n < srcBtns.length)
                    ? msg.n
                    : ((curIdx + 1) % srcBtns.length);
                try {
                    srcBtns[nextIdx].click();
                    var lbl = (srcBtns[nextIdx].textContent || '').trim();
                    window.parent.postMessage({ type: 'nettr_server_changed', label: lbl, index: nextIdx, total: srcBtns.length }, '*');
                } catch (err) {}
            }
            var frames = document.querySelectorAll('iframe');
            for (var fi = 0; fi < frames.length; fi++) {
                try { frames[fi].contentWindow.postMessage(msg, '*'); } catch (err) {}
            }
        } else if (msg.type === 'nettr_toggle_play') {
            var v = document.querySelector('video');
            if (v) {
                if (v.paused) v.play(); else v.pause();
            } else if (window.jwplayer && typeof window.jwplayer === 'function') {
                var jw = window.jwplayer('player') || window.jwplayer();
                if (jw && typeof jw.getState === 'function') {
                    if (jw.getState() === 'playing') jw.pause(); else jw.play();
                }
            }
        }
    });

    // ---- 037HDD (streamhls1688) : ขยายตัวเล่นให้เต็มจอ ----
    // ตัวเล่นของ 037 ล็อกขนาดกล่องวิดีโอเองด้วย CSS ที่เรารู้ไม่ครบ (ได้ ~16:9 กว้างไม่เต็ม) จึงไล่ขยาย
    // ทุก element ตั้งแต่ <video> ขึ้นไปจนถึง body ให้เต็ม viewport แล้วถ้ายังไม่เต็มค่อยใช้ position:fixed
    (function nettrFitVideo037() {
        try {
            if (window.top === window) return;
            if (!/(^|\.)(streamhls1688\.com|steamhls1\.com|037hddmovie\.net)$/.test(location.hostname)) return;
            var FORCE = 'width:100%!important;height:100%!important;max-width:none!important;max-height:none!important;' +
                        'min-width:0!important;margin:0!important;padding:0!important;aspect-ratio:auto!important;' +
                        'transform:none!important;left:0!important;top:0!important;';
            function setImp(el, css) {
                var old = el.getAttribute('data-nettr-fit') ? '' : (el.getAttribute('style') || '');
                if (!el.getAttribute('data-nettr-fit')) { el.setAttribute('data-nettr-orig-style', old); }
                el.setAttribute('data-nettr-fit', '1');
                el.style.cssText = (el.getAttribute('data-nettr-orig-style') || '') + ';' + css;
            }
            function fit() {
                var v = document.querySelector('video');
                if (!v) return;
                var W = window.innerWidth, H = window.innerHeight;
                var r = v.getBoundingClientRect();
                if (r.width >= W - 2 && r.height >= H - 2) return; // already full
                // 1) ขยายทุก ancestor ที่เล็กกว่า viewport
                var a = v.parentElement;
                var chain = [];
                while (a && a !== document.documentElement) {
                    chain.push(a);
                    var ar = a.getBoundingClientRect();
                    if (ar.width < W - 2 || ar.height < H - 2) {
                        setImp(a, FORCE + (a === document.body ? '' : 'flex:1 1 100%!important;'));
                    }
                    a = a.parentElement;
                }
                setImp(v, FORCE + 'object-fit:contain!important;');
                // 2) ยังไม่เต็ม -> ตรึง container ที่มีทั้ง video และแถบควบคุม ให้ fixed เต็มจอ
                r = v.getBoundingClientRect();
                if (r.width < W - 2 || r.height < H - 2) {
                    var box = null;
                    for (var i = 0; i < chain.length; i++) {
                        if (chain[i].querySelector('input[type=range],[class*=control],[class*=Control],[class*=progress]')) { box = chain[i]; break; }
                    }
                    box = box || v.parentElement;
                    if (box && box !== document.body) {
                        setImp(box, FORCE + 'position:fixed!important;inset:0!important;width:100vw!important;height:100vh!important;z-index:2147483000!important;background:#000!important;');
                    }
                }
            }
            var t = null;
            function sched() { clearTimeout(t); t = setTimeout(fit, 120); }
            window.addEventListener('resize', sched);
            document.addEventListener('fullscreenchange', sched);
            document.addEventListener('loadedmetadata', sched, true);
            document.addEventListener('playing', sched, true);
            setInterval(fit, 1500); // กัน JS ของตัวเล่นคำนวณขนาดกลับไปใหม่
            sched();
        } catch (e) {}
    })();

    // ---- 037HDD embed (playlist.streamhls1688.com/embed/...): ใช้โหมดเต็มจอของตัวเล่นเอง ----
    // หน้า embed เป็น flex: แถบภาษา + แถบปุ่มเลือกตัวเล่น กินที่ด้านบน/ล่าง ทำให้กล่องวิดีโอเหลือแค่ ~16:9 สูง ~597px
    // CSS ของตัวเล่นมีคลาส html.adgate-web-fullscreen ไว้แล้ว (shell fixed เต็มจอ, ซ่อนแถบ, frame เต็ม) จึงใส่คลาสนี้ให้ตลอด
    (function nettrAdgateFullscreen() {
        try {
            if (window.top === window) return;
            if (!/(^|\.)streamhls1688\.com$/.test(location.hostname)) return;
            var h = document.documentElement;
            if (!h) return;
            var apply = function () {
                var el = document.documentElement;
                if (el && !el.classList.contains('adgate-web-fullscreen')) el.classList.add('adgate-web-fullscreen');
            };
            apply();
            new MutationObserver(apply).observe(h, { attributes: true, attributeFilter: ['class'] });
            document.addEventListener('DOMContentLoaded', apply);
        } catch (e) {}
    })();

    // ================================================================================
    // NETTR skin (โหมดครอบตัวเล่นเว็บ): ให้ตัวเล่นของเว็บเล่นวิดีโอเองตามเดิม (referrer/token ครบ)
    // แล้วซ่อนปุ่มควบคุมของเว็บ ใส่แถบควบคุมแบบ NETTR ทับบน <video> ตัวนั้นแทน
    // เปิดเมื่อแอปส่ง {type:'nettr_skin', on:true} มาเท่านั้น (ค่าเริ่มต้น = ปิด) ปิด = ลบแถบ คืนตัวเล่นเดิม
    // ================================================================================
    (function nettrSkin() {
        // ---- ท่าทางแบบ MX Player + แถบควบคุมบางเบา (ไม่มีพื้นดำทับภาพ) ----
        //  แตะ 2 ครั้งซ้าย/ขวา = ถอย/ข้าม 10 วิ (แตะรัวต่อสะสมได้)   แตะ 1 ครั้งกลาง = หยุด/เล่นต่อ
        //  แตะ 1 ครั้งซ้าย/ขวา = แสดง/ซ่อนแถบ   ปัดขึ้นลงซ้าย = ความสว่าง   ปัดขึ้นลงขวา = เสียง   ปัดซ้าย/ขวา = กรอเวลา
        var on = false, tv = false, bar = null, vid = null, hideT = null, dragging = false, styleEl = null, centerEl = null, layer = null, pill = null, lvl = null, el = {};
        var st = null, lastTap = { t: 0, zone: '' }, singleT = null, accum = 0, accumDir = 0, accumT = null, pillT = null, lvlT = null, lastSend = 0, pend = { bri: 0, vol: 0 };
        var STEP = 10, DBL_MS = 350, SWIPE_FULL = 180; // ปัดเต็มความกว้างจอ = กรอ 180 วินาที
        var FONT = '-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif';
        var ICO_PLAY = '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>';
        var ICO_PAUSE = '<svg viewBox="0 0 24 24"><path d="M6 5h4v14H6zM14 5h4v14h-4z"/></svg>';
        var ARC = 'M17.65 6.35A7.96 7.96 0 0 0 12 4a8 8 0 1 0 7.75 10h-2.08A6 6 0 1 1 12 6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z';
        var ICO_FWD = '<svg viewBox="0 0 24 24"><path d="' + ARC + '"/><text x="12" y="15.6" font-size="7.2" font-weight="700" text-anchor="middle" fill="currentColor" font-family="sans-serif">10</text></svg>';
        var ICO_BACK = '<svg viewBox="0 0 24 24"><g transform="translate(24 0) scale(-1 1)"><path d="' + ARC + '"/></g><text x="12" y="15.6" font-size="7.2" font-weight="700" text-anchor="middle" fill="currentColor" font-family="sans-serif">10</text></svg>';
        var ICO_SUN = '<svg viewBox="0 0 24 24"><path d="M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10zM11 1h2v3h-2zM11 20h2v3h-2zM1 11h3v2H1zM20 11h3v2h-3zM4.2 5.6l1.4-1.4 2.1 2.1-1.4 1.4zM16.3 17.7l1.4-1.4 2.1 2.1-1.4 1.4zM4.2 18.4l2.1-2.1 1.4 1.4-2.1 2.1zM16.3 6.3l2.1-2.1 1.4 1.4-2.1 2.1z"/></svg>';
        var ICO_VOL = '<svg viewBox="0 0 24 24"><path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0 0 14 8v8a4.5 4.5 0 0 0 2.5-4z"/></svg>';

        function fmt(t) {
            if (!isFinite(t) || t < 0) t = 0;
            var h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = Math.floor(t % 60);
            return (h ? h + ':' + (m < 10 ? '0' : '') : '') + m + ':' + (s < 10 ? '0' : '') + s;
        }

        // วิดีโอหลัก = ยาวกว่า 35 วิ (สั้นกว่านั้นคือโฆษณา ตามเกณฑ์เดียวกับตัวข้ามโฆษณาด้านบน)
        function mainVideo() {
            var vs = document.querySelectorAll('video'), best = null;
            for (var i = 0; i < vs.length; i++) {
                var d = vs[i].duration;
                if (isFinite(d) && d > 35 && (!best || d > best.duration)) best = vs[i];
            }
            return best;
        }

        function addStyle() {
            if (styleEl) return;
            styleEl = document.createElement('style');
            styleEl.id = 'nettr-skin-style';
            var sz = tv ? 48 : 34, fs = tv ? 16 : 12, edge = 'max(28px,env(safe-area-inset-left))', edgeR = 'max(28px,env(safe-area-inset-right))';
            var glass = 'background:rgba(0,0,0,.38);border:1px solid rgba(255,255,255,.16);';
            styleEl.textContent =
                '.jw-controlbar,.jw-controls-backdrop,.vjs-control-bar,.plyr__controls,.mejs__controls,.dplayer-controller,.art-bottom,.jw-title,.jw-nextup-container{display:none!important}' +
                'video::-webkit-media-controls,video::-webkit-media-controls-enclosure,video::-webkit-media-controls-panel{display:none!important;-webkit-appearance:none!important}' +
                // ชั้นรับการแตะ: โปร่งใส 100% ไม่ทำให้ภาพมืด
                '#nettr-gesture{position:fixed;left:0;top:0;right:0;bottom:0;z-index:2147483500;background:transparent;touch-action:none;-webkit-touch-callout:none;-webkit-user-select:none;user-select:none}' +
                // แถบล่างบางเบา: ไม่มีพื้นไล่เฉดดำ แต่ละชิ้นมีพื้นโปร่งเล็กๆ ของตัวเอง
                '#nettr-skin{position:fixed;left:' + edge + ';right:' + edgeR + ';bottom:calc(8px + env(safe-area-inset-bottom,0px));z-index:2147483647;display:flex;align-items:center;gap:8px;' +
                'font-family:' + FONT + ';color:#fff;opacity:0;pointer-events:none;transition:opacity .18s ease;-webkit-user-select:none;user-select:none}' +
                '#nettr-skin.show{opacity:1}#nettr-skin.show>*{pointer-events:auto}' +
                '#nettr-skin button{all:unset;box-sizing:border-box;width:' + sz + 'px;height:' + sz + 'px;border-radius:50%;' + glass + 'color:#fff;display:flex;align-items:center;justify-content:center;cursor:pointer;flex-shrink:0;-webkit-tap-highlight-color:transparent}' +
                '#nettr-skin button svg{width:' + Math.round(sz * .56) + 'px;height:' + Math.round(sz * .56) + 'px;fill:currentColor}' +
                '#nettr-skin button:active{transform:scale(.92)}#nettr-skin button:focus-visible{outline:2px solid #fff;outline-offset:2px}' +
                '#nettr-skin .ns-t{font-size:' + fs + 'px;font-weight:600;min-width:' + (tv ? 52 : 38) + 'px;text-align:center;font-variant-numeric:tabular-nums;text-shadow:0 0 3px #000,0 1px 3px #000}' +
                '#nettr-skin input[type=range]{-webkit-appearance:none;appearance:none;flex:1;min-width:60px;height:' + (tv ? 36 : 28) + 'px;margin:0;background:transparent;outline:none}' +
                '#nettr-skin input[type=range]::-webkit-slider-runnable-track{height:3px;border-radius:2px;background:linear-gradient(to right,#E50914 var(--p,0%),rgba(255,255,255,.4) var(--p,0%));box-shadow:0 0 2px rgba(0,0,0,.7)}' +
                '#nettr-skin input[type=range]::-webkit-slider-thumb{-webkit-appearance:none;width:12px;height:12px;border-radius:50%;background:#E50914;border:2px solid #fff;margin-top:-5px;box-shadow:0 0 3px rgba(0,0,0,.7)}' +
                // สามเหลี่ยมเล่นเล็กกลางจอตอนหยุด
                '#nettr-skin-center{position:fixed;left:50%;top:50%;width:40px;height:40px;margin:-20px 0 0 -20px;z-index:2147483100;display:none;align-items:center;justify-content:center;pointer-events:none}' +
                '#nettr-skin-center svg{width:28px;height:28px;fill:#fff;filter:drop-shadow(0 0 3px rgba(0,0,0,.85))}' +
                // ป้ายสั้นๆ (กรอ/ข้าม): เล็ก โปร่ง
                '#nettr-skin-pill{position:fixed;z-index:2147483200;display:none;padding:5px 14px;border-radius:16px;' + glass + 'color:#fff;font:700 ' + (tv ? 20 : 14) + 'px ' + FONT + ';pointer-events:none;white-space:nowrap;text-shadow:0 0 3px #000}' +
                // ตัวบอกระดับ ความสว่าง/เสียง: แท่งบางที่ขอบจอ
                '#nettr-skin-lvl{position:fixed;top:50%;transform:translateY(-50%);z-index:2147483200;display:none;flex-direction:column;align-items:center;gap:6px;padding:8px 7px;border-radius:16px;' + glass + 'color:#fff;font:700 11px ' + FONT + ';pointer-events:none}' +
                '#nettr-skin-lvl .tr{width:4px;height:' + (tv ? 180 : 110) + 'px;border-radius:2px;background:rgba(255,255,255,.35);position:relative;overflow:hidden}' +
                '#nettr-skin-lvl .fl{position:absolute;left:0;right:0;bottom:0;background:#fff}' +
                '#nettr-skin-lvl svg{width:16px;height:16px;fill:#fff}';
            (document.head || document.documentElement).appendChild(styleEl);
        }

        // ---------- แถบล่าง ----------
        function show() {
            if (!bar) return;
            bar.classList.add('show');
            clearTimeout(hideT);
            if (vid && !vid.paused) hideT = setTimeout(function () { if (bar && !dragging) bar.classList.remove('show'); }, 3000);
        }
        function toggleBar() {
            if (!bar) return;
            if (bar.classList.contains('show')) { clearTimeout(hideT); bar.classList.remove('show'); } else show();
        }
        function setFill() {
            if (!el.seek) return;
            var mx = +el.seek.max || 1;
            el.seek.style.setProperty('--p', Math.max(0, Math.min(100, (+el.seek.value / mx) * 100)) + '%');
        }
        function refresh() {
            if (!bar || !vid) return;
            var d = vid.duration, t = vid.currentTime;
            el.play.innerHTML = vid.paused ? ICO_PLAY : ICO_PAUSE;
            if (centerEl) centerEl.style.display = (vid.paused && !vid.ended) ? 'flex' : 'none';
            if (!dragging) el.cur.textContent = fmt(t);
            el.dur.textContent = fmt(d);
            if (isFinite(d) && d > 0) {
                el.seek.max = String(Math.floor(d));
                if (!dragging) el.seek.value = String(Math.floor(t));
            }
            setFill();
        }
        function seekBy(sec) {
            if (!vid) return;
            var d = vid.duration;
            try { vid.currentTime = Math.max(0, Math.min(isFinite(d) ? d - 1 : 1e9, vid.currentTime + sec)); } catch (e) {}
        }
        function togglePlay() {
            if (!vid) return;
            if (vid.paused) vid.play().catch(function () {}); else vid.pause();
        }
        function mk(html, label, fn) {
            var b = document.createElement('button');
            b.innerHTML = html; b.setAttribute('aria-label', label);
            b.addEventListener('click', function (e) { e.stopPropagation(); fn(); show(); });
            return b;
        }

        // ---------- ป้าย / ตัวบอกระดับ ----------
        function showPill(text, pos, ms) {
            if (!pill) return;
            pill.textContent = text;
            pill.style.cssText = pos === 'L' ? 'left:14%;top:50%;margin-top:-16px;' : pos === 'R' ? 'right:14%;top:50%;margin-top:-16px;' : 'left:50%;top:12%;transform:translateX(-50%);';
            pill.style.display = 'block';
            clearTimeout(pillT);
            if (ms) pillT = setTimeout(hidePill, ms);
        }
        function hidePill() { if (pill) pill.style.display = 'none'; }
        function showLevel(kind, v) {
            if (!lvl) return;
            v = Math.max(0, Math.min(1, +v || 0));
            lvl.innerHTML = '<span>' + Math.round(v * 100) + '</span><div class="tr"><div class="fl" style="height:' + (v * 100) + '%"></div></div>' + (kind === 'bri' ? ICO_SUN : ICO_VOL);
            lvl.style.left = kind === 'bri' ? 'max(14px,env(safe-area-inset-left))' : 'auto';
            lvl.style.right = kind === 'vol' ? 'max(14px,env(safe-area-inset-right))' : 'auto';
            lvl.style.display = 'flex';
            clearTimeout(lvlT);
            lvlT = setTimeout(function () { if (lvl) lvl.style.display = 'none'; }, 900);
        }
        function sendAdjust(kind, delta) {
            try { window.parent.postMessage({ type: 'nettr_adjust', kind: kind, delta: delta }, '*'); } catch (e) {}
        }

        // ---------- ท่าทาง ----------
        function zoneOf(x) { var w = window.innerWidth || 1; return x < w / 3 ? 'L' : (x > w * 2 / 3 ? 'R' : 'C'); }

        function doubleSeek(zone) {
            var dir = zone === 'R' ? 1 : -1;
            accum = (accumDir === dir ? accum : 0) + STEP;
            accumDir = dir;
            seekBy(dir * STEP);
            showPill(dir > 0 ? '+' + accum + ' วิ  ▶▶' : '◀◀  −' + accum + ' วิ', zone, 0);
            clearTimeout(accumT);
            accumT = setTimeout(function () { accum = 0; accumDir = 0; hidePill(); }, 700);
        }

        function handleTap(x) {
            var zone = zoneOf(x), now = Date.now();
            if (zone !== 'C' && lastTap.zone === zone && now - lastTap.t < DBL_MS) {
                clearTimeout(singleT);
                lastTap.t = now;
                doubleSeek(zone);
                return;
            }
            lastTap = { t: now, zone: zone };
            if (zone === 'C') { togglePlay(); show(); return; }
            clearTimeout(singleT);
            singleT = setTimeout(toggleBar, DBL_MS - 60);
        }

        function onDown(e) {
            if (!vid || !e.isPrimary) return;
            st = { id: e.pointerId, x0: e.clientX, y0: e.clientY, mode: '', lastY: e.clientY, t0: vid.currentTime, seek: 0 };
            try { layer.setPointerCapture(e.pointerId); } catch (err) {}
        }
        function onMove(e) {
            if (!st || e.pointerId !== st.id || !vid) return;
            var dx = e.clientX - st.x0, dy = e.clientY - st.y0;
            if (!st.mode) {
                if (Math.sqrt(dx * dx + dy * dy) < 14) return;
                if (Math.abs(dy) > Math.abs(dx) * 1.2) st.mode = (st.x0 < (window.innerWidth || 1) / 2) ? 'bri' : 'vol';
                else st.mode = isFinite(vid.duration) ? 'seek' : 'none';
                clearTimeout(singleT);
            }
            if (st.mode === 'bri' || st.mode === 'vol') {
                pend[st.mode] += (st.lastY - e.clientY) / ((window.innerHeight || 1) * 0.75);
                st.lastY = e.clientY;
                var now = Date.now();
                if (now - lastSend > 50) {
                    lastSend = now;
                    if (Math.abs(pend[st.mode]) > 0.002) { sendAdjust(st.mode, pend[st.mode]); pend[st.mode] = 0; }
                }
            } else if (st.mode === 'seek') {
                var d = vid.duration, w = window.innerWidth || 1;
                var sec = dx / w * SWIPE_FULL;
                sec = Math.max(-st.t0, Math.min(d - 1 - st.t0, sec));
                st.seek = sec;
                showPill((sec >= 0 ? '+' : '−') + fmt(Math.abs(sec)) + '  ·  ' + fmt(st.t0 + sec), 'T', 0);
            }
        }
        function onUp(e) {
            if (!st || e.pointerId !== st.id) return;
            var s = st; st = null;
            try { layer.releasePointerCapture(e.pointerId); } catch (err) {}
            if (s.mode === 'seek') {
                hidePill();
                if (Math.abs(s.seek) >= 1 && vid) { try { vid.currentTime = s.t0 + s.seek; } catch (err) {} show(); }
            } else if (s.mode === 'bri' || s.mode === 'vol') {
                if (Math.abs(pend[s.mode]) > 0.002) { sendAdjust(s.mode, pend[s.mode]); }
                pend[s.mode] = 0;
            } else if (!s.mode) {
                handleTap(e.clientX);
            }
        }
        function onCancel() { st = null; hidePill(); }

        function build(v) {
            destroy();
            vid = v;
            addStyle();

            layer = document.createElement('div'); layer.id = 'nettr-gesture';
            layer.addEventListener('pointerdown', onDown);
            layer.addEventListener('pointermove', onMove);
            layer.addEventListener('pointerup', onUp);
            layer.addEventListener('pointercancel', onCancel);
            layer.addEventListener('contextmenu', function (e) { e.preventDefault(); });
            document.body.appendChild(layer);

            bar = document.createElement('div');
            bar.id = 'nettr-skin';
            el.back = mk(ICO_BACK, 'ถอยหลัง 10 วินาที', function () { seekBy(-10); });
            el.play = mk(ICO_PLAY, 'เล่น/หยุด', togglePlay);
            el.fwd = mk(ICO_FWD, 'ข้ามไป 10 วินาที', function () { seekBy(10); });
            el.cur = document.createElement('span'); el.cur.className = 'ns-t'; el.cur.textContent = '0:00';
            el.dur = document.createElement('span'); el.dur.className = 'ns-t'; el.dur.textContent = '0:00';
            el.seek = document.createElement('input');
            el.seek.type = 'range'; el.seek.min = '0'; el.seek.max = '100'; el.seek.step = '1'; el.seek.value = '0';
            el.seek.setAttribute('aria-label', 'เลื่อนเวลา');
            el.seek.addEventListener('input', function () { dragging = true; el.cur.textContent = fmt(+el.seek.value); setFill(); show(); });
            el.seek.addEventListener('change', function () {
                try { vid.currentTime = +el.seek.value; } catch (e) {}
                dragging = false; show();
            });
            [el.back, el.play, el.fwd, el.cur, el.seek, el.dur].forEach(function (n) { bar.appendChild(n); });
            document.body.appendChild(bar);

            centerEl = document.createElement('div'); centerEl.id = 'nettr-skin-center'; centerEl.innerHTML = ICO_PLAY;
            pill = document.createElement('div'); pill.id = 'nettr-skin-pill';
            lvl = document.createElement('div'); lvl.id = 'nettr-skin-lvl';
            document.body.appendChild(centerEl); document.body.appendChild(pill); document.body.appendChild(lvl);

            ['play', 'pause', 'playing', 'timeupdate', 'durationchange', 'seeked', 'ended'].forEach(function (ev) {
                v.addEventListener(ev, function () { refresh(); if (ev === 'play' || ev === 'pause') show(); });
            });
            refresh(); show();
            try { window.parent.postMessage({ type: 'nettr_skin_ready' }, '*'); } catch (e) {}
            console.log('[NETTR] skin bar attached');
        }

        function destroy() {
            clearTimeout(hideT); clearTimeout(singleT); clearTimeout(accumT); clearTimeout(pillT); clearTimeout(lvlT);
            [bar, centerEl, layer, pill, lvl, styleEl].forEach(function (n) { try { if (n && n.parentNode) n.parentNode.removeChild(n); } catch (e) {} });
            bar = null; vid = null; styleEl = null; centerEl = null; layer = null; pill = null; lvl = null; el = {};
            dragging = false; st = null; accum = 0; accumDir = 0;
        }

        // เมาส์/รีโมท: ขยับแล้วแสดงแถบ
        document.addEventListener('mousemove', function (e) { if (on && bar && e.pointerType !== 'touch') show(); }, { passive: true, capture: true });

        setInterval(function () {
            if (!on) { if (bar) destroy(); return; }
            if (vid && !document.documentElement.contains(vid)) destroy();
            if (!bar) { var v = mainVideo(); if (v) build(v); }
        }, 500);

        window.addEventListener('message', function (e) {
            var d = e.data;
            if (!d || (d.type !== 'nettr_skin' && d.type !== 'nettr_level')) return;
            if (d.type === 'nettr_skin') {
                var wasTv = tv;
                on = !!d.on;
                tv = !!d.tv;
                if (!on || wasTv !== tv) destroy(); // โหมดทีวีเปลี่ยน -> สร้างใหม่ให้ขนาดปุ่มถูก
            } else if (bar) {
                showLevel(d.kind, d.value);
            }
            var fr = document.querySelectorAll('iframe');
            for (var i = 0; i < fr.length; i++) { try { fr[i].contentWindow.postMessage(d, '*'); } catch (err) {} }
        });
    })();
})();
