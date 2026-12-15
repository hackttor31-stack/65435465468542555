package com.nettr.wowdrama;

import android.annotation.SuppressLint;
import android.content.pm.ActivityInfo;
import android.os.Bundle;
import android.os.Message;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import android.widget.FrameLayout;

import androidx.activity.OnBackPressedCallback;
import androidx.appcompat.app.AppCompatActivity;

import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;

public class MainActivity extends AppCompatActivity {

    // ---- ตัวสลับเทียบกับเวอร์ชัน NETTRfff (ที่ FairyAnime เล่นได้) — ถ้ายังดำให้ลองสลับทีละตัว ----
    // true = พฤติกรรมเดิมของ NETTRfff
    private static final boolean LEGACY_SUBFRAME_GUARD = false;   // เดิม: เช็กโฮสต์ของทุกการนำทางรวมถึงใน iframe ตัวเล่น
    private static final boolean THIRD_PARTY_COOKIES = true;    // เดิม: ไม่เปิด third-party cookies ให้ WebView หลัก
    private static final boolean SNIFFER_ALL_FRAMES = false;     // เดิม: sniffer ทำงานเฉพาะโดเมนตัวเล่นที่ระบุ
    private WebView webView;
    private FrameLayout customViewContainer;
    private WebChromeClient.CustomViewCallback customViewCallback;
    private View customView;
    private WebAppInterface webAppInterface;
    private ImageCache imageCache;
    private FrameLayout rootLayout;
    // ---- System bars (status + 3-button/gesture navigation bar) ----
    private boolean jsFullscreen = false;      // requested by the app page while a video player is open
    private boolean customFullscreen = false;  // HTML5 fullscreen video (WebChromeClient custom view)
    private boolean immersiveApplied = false;
    private WebView providerView;
    private String playerAgentScript;
    private volatile int providerBarPx = 0;
    private int providerTouchTarget = 0; // 0 = app page, 1 = provider player
    private FrameLayout providerContainer;

    @SuppressLint({"SetJavaScriptEnabled"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        // Keep the screen on while the app is in the foreground (video playback never dims/locks)
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

        // If running on a TV / Mi Box, enforce fixed landscape mode
        if (WebAppInterface.isTelevision(this)) {
            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE);
        }

        rootLayout = new FrameLayout(this);
        rootLayout.setLayoutParams(new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT));

        webView = new WebView(this);
        webView.setLayoutParams(new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT));

        customViewContainer = new FrameLayout(this);
        customViewContainer.setLayoutParams(new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT));
        customViewContainer.setVisibility(View.GONE);

        rootLayout.addView(webView);
        rootLayout.addView(customViewContainer);
        setContentView(rootLayout);

        // The player's top bar sits at the very edge of the screen; with gesture navigation the system
        // "back swipe" zone swallows taps on the back button there. Exclude the top strip's side edges.
        if (android.os.Build.VERSION.SDK_INT >= 29) {
            rootLayout.addOnLayoutChangeListener((v, l, t, r, b, ol, ot, or2, ob) -> {
                float d = getResources().getDisplayMetrics().density;
                int w = r - l, edge = (int) (72 * d), h = (int) (110 * d);
                java.util.List<android.graphics.Rect> ex = new java.util.ArrayList<>();
                ex.add(new android.graphics.Rect(0, 0, edge, h));
                ex.add(new android.graphics.Rect(Math.max(0, w - edge), 0, w, h));
                v.setSystemGestureExclusionRects(ex);
            });
        }

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(true);
        settings.setAllowContentAccess(true);
        settings.setAllowFileAccessFromFileURLs(true);
        settings.setAllowUniversalAccessFromFileURLs(true);
        settings.setMediaPlaybackRequiresUserGesture(false); // Enable Autoplay without user touch
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(true);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        settings.setSupportMultipleWindows(true);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setUserAgentString("Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36");

        webAppInterface = new WebAppInterface(this);
        webAppInterface.setWebView(webView);
        imageCache = new ImageCache(this);
        registerPlayerAgent();
        webView.addJavascriptInterface(webAppInterface, "AndroidBridge");
        android.webkit.CookieManager.getInstance().setAcceptThirdPartyCookies(webView, THIRD_PARTY_COOKIES);

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                // Only guard top-level navigation. Player iframes (and the hosts they redirect to)
                // must be free to load, otherwise anime players show nothing.
                if (!LEGACY_SUBFRAME_GUARD && !request.isForMainFrame()) return false;
                String url = request.getUrl().toString();
                if (url.contains("wow-drama.com") ||
                    url.contains("ok-hd.com") ||
                    url.contains("ok-720.com") ||
                    url.contains("fairyanime.net") ||
                    url.contains("animeruka.com") ||
                    url.contains("anime-waku.com") ||
                    url.contains("tonytonychopper.com") ||
                    url.contains("tonytonychopper.net") ||
                    url.contains("marimo.me") ||
                    url.contains("abysscdn.com") ||
                    url.contains("iamcdn.net") ||
                    url.contains("24-hdr.com") ||
                    url.contains("24playerhd.com") ||
                    url.contains("037hddmovie.net") ||
                    url.contains("streamhls1688.com")) {
                    return false;
                }
                // Suppress external ads and popunder redirects completely
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                // Movie player frames only (24-HDR): fit the actual video element to the visible viewport.
                if (url.contains("24playerhd.com") || url.contains("streamhls1688.com")) {
                    view.evaluateJavascript(movieFullscreenScript(false), null);
                }
                // Inject fullscreen CSS + player agent into playback/v/ and anime.tonytonychopper.net
                // (pages not intercepted at Java level, so we inject via evaluateJavascript)
                if ((url.contains("/playback/v/") && url.contains("tonytonychopper.com")) ||
                    url.contains("anime.tonytonychopper.net")) {
                    String fsJs = "(function(){" +
                        "if(document.getElementById('nettr-fs-inj')) return;" +
                        "var s=document.createElement('style');s.id='nettr-fs-inj';" +
                        "s.textContent='*{box-sizing:border-box!important}" +
                        "html,body{width:100vw!important;height:100vh!important;margin:0!important;padding:0!important;overflow:hidden!important;background:#000!important}" +
                        "#player,.jwplayer,.jw-wrapper,.jw-container,iframe," +
                        ".embed-responsive,.embed-responsive-item,.video-container{" +
                        "width:100vw!important;height:100vh!important;position:fixed!important;" +
                        "inset:0!important;top:0!important;left:0!important;right:0!important;bottom:0!important;" +
                        "margin:0!important;padding:0!important;border:none!important;background:#000!important;z-index:1!important}" +
                        ".embed-responsive::before,.embed-responsive::after{display:none!important;padding:0!important}" +
                        "#overlay,.overlay{display:none!important;opacity:0!important;pointer-events:none!important}';" +
                        "document.head.appendChild(s);" +
                        "})();";
                    view.evaluateJavascript(fsJs, null);

                    // Load player_inject.js for autoplay + resume + time tracking
                    try {
                        java.io.InputStream scriptIs = getAssets().open("player_inject.js");
                        java.io.BufferedReader scriptR = new java.io.BufferedReader(new java.io.InputStreamReader(scriptIs, java.nio.charset.StandardCharsets.UTF_8));
                        StringBuilder scriptSb = new StringBuilder();
                        String sLine;
                        while ((sLine = scriptR.readLine()) != null) {
                            scriptSb.append(sLine).append("\n");
                        }
                        scriptR.close();
                        view.evaluateJavascript(scriptSb.toString(), null);
                    } catch (Exception ignored) {}
                }
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                String url = request.getUrl().toString();

                // NETTR own player: proxy for detected video streams (adds Referer/Origin/Cookie, no CORS)
                if (url.startsWith(PROXY_PREFIX)) {
                    return handleStreamProxy(request);
                }
                // NETTR own player: report any .m3u8 / .mp4 request so the page can take it over
                reportStreamIfAny(request);

                // 0. Poster/cover images: cached on disk with fast direct byte streaming
                if (imageCache != null) {
                    WebResourceResponse cachedImg = imageCache.handle(request);
                    if (cachedImg != null) return cachedImg;
                }

                // 0b. Block known video ads, popunders, trackers, and anti-devtools debugger traps
                WebResourceResponse blockedAd = maybeBlockAdOrTracker(url);
                if (blockedAd != null) return blockedAd;

                // 0c. Strip ad_gate from streamhls1688 session JSON (037hddmovie)
                if (url.contains("streamhls1688.com") && url.contains("/api/player/") && url.contains("/session")) {
                    WebResourceResponse cleanSession = interceptStreamHlsSession(request, url);
                    if (cleanSession != null) return cleanSession;
                }

                // 1. Intercept stream config to force auto_play = 1 (Instant Autoplay)
                if (url.contains("/api/v2/stream/")) {
                    try {
                        URL target = new URL(url);
                        HttpURLConnection conn = (HttpURLConnection) target.openConnection();
                        conn.setRequestMethod("GET");
                        conn.setConnectTimeout(10000);
                        conn.setReadTimeout(12000);
                        conn.setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36");
                        conn.setRequestProperty("Referer", "https://ok-hd.com/");

                        int code = conn.getResponseCode();
                        if (code >= 200 && code < 400) {
                            InputStream is = conn.getInputStream();
                            BufferedReader r = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8));
                            StringBuilder sb = new StringBuilder();
                            String line;
                            while ((line = r.readLine()) != null) {
                                sb.append(line);
                            }
                            r.close();

                            String jsonStr = sb.toString();
                            jsonStr = jsonStr.replace("\"auto_play\":0", "\"auto_play\":1")
                                             .replace("\"auto_play\": 0", "\"auto_play\": 1");

                            byte[] bytes = jsonStr.getBytes(StandardCharsets.UTF_8);
                            InputStream modifiedIs = new ByteArrayInputStream(bytes);

                            Map<String, String> headers = new HashMap<>();
                            headers.put("Access-Control-Allow-Origin", "*");
                            headers.put("Content-Type", "application/json");
                            return new WebResourceResponse("application/json", "UTF-8", 200, "OK", headers, modifiedIs);
                        }
                    } catch (Exception ignored) {}
                }

                // 2. Intercept base.js to strip pre-roll video ads from the main player
                if (url.contains("/assets/js/base.js")) {
                    WebResourceResponse cleanBase = interceptBaseJs(url);
                    if (cleanBase != null) return cleanBase;
                }

                // 3. Intercept player HTML to inject NETTR fullscreen CSS + player agent
                // Note: Player pages (ok-hd, ok-720, fairyanime /playback/f/) load natively via Chromium HTTP stack;
                // player_inject.js is injected directly at document start via registerPlayerAgent().
                if ((url.contains("/playback/y/") && url.contains("tonytonychopper.com")) ||
                    (url.contains("/playback/e/") && url.contains("tonytonychopper.com")) ||
                    (url.contains("/playback/x/") && url.contains("tonytonychopper.com")) ||
                    (url.contains("/playback/z/") && url.contains("tonytonychopper.com")) ||
                    url.contains("player.marimo.me/demo/") ||
                    url.contains("abysscdn.com/?v=")) {
                    try {
                        URL target = new URL(url);
                        HttpURLConnection conn = (HttpURLConnection) target.openConnection();
                        conn.setRequestMethod("GET");
                        conn.setConnectTimeout(10000);
                        conn.setReadTimeout(12000);
                        conn.setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36");
                        if (url.contains("abysscdn.com")) {
                            conn.setRequestProperty("Referer", "https://player.marimo.me/");
                        } else if (url.contains("marimo.me")) {
                            conn.setRequestProperty("Referer", "https://streaming.tonytonychopper.com/");
                        } else if (url.contains("/playback/y/") || url.contains("/playback/e/") ||
                                   url.contains("/playback/x/") || url.contains("/playback/z/") ||
                                   url.contains("/playback/f/")) {
                            // backup/main players — referer ต้องเป็น fairyanime.net
                            conn.setRequestProperty("Referer", "https://fairyanime.net/");
                        } else if (url.contains("tonytonychopper.com")) {
                            conn.setRequestProperty("Referer", "https://fairyanime.net/");
                        } else {
                            conn.setRequestProperty("Referer", "https://wow-drama.com/");
                        }

                        int code = conn.getResponseCode();
                        if (code >= 200 && code < 400) {
                            InputStream is = conn.getInputStream();
                            BufferedReader r = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8));
                            StringBuilder sb = new StringBuilder();
                            String line;
                            while ((line = r.readLine()) != null) {
                                sb.append(line).append("\n");
                            }
                            r.close();

                            String html = sb.toString();
                            if (url.contains("player.marimo.me/demo/")) {
                                html = stripMarimoAds(html);
                            }

                            // Inject CSS to ensure 100% full screen without borders or Histats
                            String fullScreenCss = "\n<style id=\"nettr-fs-style\">\n" +
                                    "*, html, body { box-sizing: border-box !important; }\n" +
                                    "html, body { width: 100vw !important; height: 100vh !important; margin: 0 !important; padding: 0 !important; overflow: hidden !important; background: #000 !important; }\n" +
                                    "#stage, .mp-stage, .mp-frame, .embed-responsive, .embed-responsive-item," +
                                    ".wrap, .stage, #player, .jwplayer, .jw-wrapper, .jw-container," +
                                    "body > div:not([style*='display:none']):not([style*='display: none'])," +
                                    "body > div:first-of-type, .video-container, .player-wrap, #video-player {" +
                                    "   width: 100vw !important; height: 100vh !important; max-width: 100vw !important; max-height: 100vh !important;" +
                                    "   position: fixed !important; inset: 0 !important; top: 0 !important; left: 0 !important; right: 0 !important; bottom: 0 !important;" +
                                    "   margin: 0 !important; padding: 0 !important; border: none !important; background: #000 !important; overflow: hidden !important; z-index: 1 !important;" +
                                    "}\n" +
                                    "iframe { width: 100vw !important; height: 100vh !important; position: fixed !important; inset: 0 !important; border: none !important; z-index: 2 !important; }\n" +
                                    ".embed-responsive::before, .embed-responsive::after { display: none !important; padding: 0 !important; }\n" +
                                    "#overlay, .overlay, .ad-overlay, .preroll-ad, .ads-container { display: none !important; opacity: 0 !important; pointer-events: none !important; }\n" +
                                    "#histats_counter, [id*=\"histats\"], [src*=\"histats\"], [href*=\"histats\"], .noshow, a[href*=\"histats\"] { display: none !important; opacity: 0 !important; height: 0 !important; width: 0 !important; }\n" +
                                    "</style>\n";

                            StringBuilder scriptSb = new StringBuilder("\n<script id=\"nettr-injected\">\n");
                            try {
                                InputStream scriptIs = getAssets().open("player_inject.js");
                                BufferedReader scriptR = new BufferedReader(new InputStreamReader(scriptIs, StandardCharsets.UTF_8));
                                String sLine;
                                while ((sLine = scriptR.readLine()) != null) {
                                    scriptSb.append(sLine).append("\n");
                                }
                                scriptR.close();
                            } catch (Exception ignored) {}
                            scriptSb.append("</script>\n");

                            String injectContent = fullScreenCss + scriptSb.toString();
                            if (html.contains("</head>")) {
                                html = html.replace("</head>", fullScreenCss + "</head>");
                            }
                            if (html.contains("</body>")) {
                                html = html.replace("</body>", scriptSb.toString() + "</body>");
                            } else {
                                html = html + injectContent;
                            }

                            byte[] bytes = html.getBytes(StandardCharsets.UTF_8);
                            Map<String, String> headers = new HashMap<>();
                            headers.put("Access-Control-Allow-Origin", "*");
                            headers.put("Content-Type", "text/html; charset=UTF-8");
                            return new WebResourceResponse("text/html", "UTF-8", 200, "OK", headers, new ByteArrayInputStream(bytes));
                        }
                    } catch (Exception ignored) {}
                }

                // 3. Intercept local assets
                try {
                    if (url.equals("https://wow-drama.com/") || url.equals("https://wow-drama.com/index.html")) {
                        return new WebResourceResponse("text/html", "UTF-8", getAssets().open("index.html"));
                    } else if (url.endsWith("/style.css")) {
                        return new WebResourceResponse("text/css", "UTF-8", getAssets().open("style.css"));
                    } else if (url.endsWith("/app.js")) {
                        return new WebResourceResponse("application/javascript", "UTF-8", getAssets().open("app.js"));
                    } else if (url.equals("https://wow-drama.com/hls.min.js")) {
                        return new WebResourceResponse("application/javascript", "UTF-8", getAssets().open("hls.min.js"));
                    } else if (url.endsWith("/logo.png") || url.endsWith("/NETTR.png")) {
                        return new WebResourceResponse("image/png", null, getAssets().open("logo.png"));
                    }
                } catch (Exception ignored) {}

                return super.shouldInterceptRequest(view, request);
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, Message resultMsg) {
                // Reject all popup windows / ad tabs completely
                return false;
            }

            @Override
            public void onShowCustomView(View view, CustomViewCallback callback) {
                if (customView != null) {
                    onHideCustomView();
                    return;
                }
                customView = view;
                customViewCallback = callback;
                customViewContainer.bringToFront();
                webView.setVisibility(View.GONE);
                customViewContainer.setVisibility(View.VISIBLE);
                customViewContainer.addView(view);
                setCustomFullscreen(true);
            }

            @Override
            public void onHideCustomView() {
                if (customView == null) return;
                webView.setVisibility(View.VISIBLE);
                customViewContainer.setVisibility(View.GONE);
                customViewContainer.removeView(customView);
                if (customViewCallback != null) {
                    customViewCallback.onCustomViewHidden();
                }
                customView = null;
                customViewCallback = null;
                setCustomFullscreen(false);
            }
        });

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (customView != null) {
                    webView.getWebChromeClient().onHideCustomView();
                } else if (providerContainer != null && providerContainer.getVisibility() == View.VISIBLE) {
                    closeProviderPlayer(true);
                } else {
                    webView.evaluateJavascript("window.handleAndroidBack ? window.handleAndroidBack() : false;", value -> {
                        if (!"true".equals(value)) {
                            if (webView.canGoBack()) {
                                webView.goBack();
                            } else {
                                finish();
                            }
                        }
                    });
                }
            }
        });

        // Run directly under origin https://wow-drama.com/
        try {
            InputStream is = getAssets().open("index.html");
            BufferedReader reader = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = reader.readLine()) != null) {
                sb.append(line).append("\n");
            }
            reader.close();
            webView.loadDataWithBaseURL("https://wow-drama.com/", sb.toString(), "text/html", "UTF-8", "https://wow-drama.com/");
        } catch (Exception e) {
            webView.loadUrl("file:///android_asset/index.html");
        }
    }

    // ------------------------------------------------------------------
    // NETTR own player: stream detection + proxy
    // ------------------------------------------------------------------
    private static final String PROXY_PREFIX = "https://wow-drama.com/__nettr_proxy";
    private static final String STREAM_UA = "Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36";
    private final java.util.Set<String> reportedStreams = java.util.Collections.synchronizedSet(new java.util.HashSet<String>());

    /** If this request is a .m3u8 / .mp4 file, tell the page about it (runs on the WebView IO thread). */
    private void reportStreamIfAny(WebResourceRequest request) {
        try {
            if (request.isForMainFrame() || !"GET".equalsIgnoreCase(request.getMethod())) return;
            String path = request.getUrl().getPath();
            if (path == null) return;
            String lp = path.toLowerCase(java.util.Locale.ROOT);
            if (!(lp.endsWith(".m3u8") || lp.endsWith(".mp4"))) return;
            String url = request.getUrl().toString();
            if (isLikelyVideoAdUrl(url)) return; // never offer ad playlists/files to NETTR Own Player
            Map<String, String> h = request.getRequestHeaders();
            String ref = h != null && h.get("Referer") != null ? h.get("Referer") : "";
            String orig = h != null && h.get("Origin") != null ? h.get("Origin") : "";
            // the same playlist is requested repeatedly (live refresh / retries): report once per ~20s
            String key = url + "|" + (System.currentTimeMillis() / 20000);
            if (!reportedStreams.add(key)) return;
            if (reportedStreams.size() > 200) reportedStreams.clear();
            final String js = "window.__nettrStreamFound&&window.__nettrStreamFound("
                    + org.json.JSONObject.quote(url) + "," + org.json.JSONObject.quote(ref) + ","
                    + org.json.JSONObject.quote(orig) + ")";
            runOnUiThread(() -> { if (webView != null) webView.evaluateJavascript(js, null); });
        } catch (Throwable ignored) {
        }
    }

    private static boolean isProviderHost(String url) {
        try {
            String host = android.net.Uri.parse(url).getHost();
            return host != null && (host.equals("animeruka.com") || host.endsWith(".animeruka.com")
                    || host.equals("anime-waku.com") || host.endsWith(".anime-waku.com")
                    || host.equals("fairyanime.net") || host.endsWith(".fairyanime.net")
                    || host.equals("037hddmovie.net") || host.endsWith(".037hddmovie.net")
                    || host.equals("nung2-hdd.com") || host.endsWith(".nung2-hdd.com"));
        } catch (Exception e) {
            return false;
        }
    }

    /** Anime provider episode page as a real top-level page (embedded players check their parent page). */
    @SuppressLint("SetJavaScriptEnabled")
    public void openProviderPlayer(final String url) {
        runOnUiThread(() -> {
            if (url == null || !isProviderHost(url)) return;
            if (providerView == null) {
                providerContainer = new FrameLayout(this);
                providerContainer.setBackgroundColor(0xFF000000);
                providerView = new WebView(this);
                providerContainer.addView(providerView, new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
                WebSettings ps = providerView.getSettings();
                ps.setJavaScriptEnabled(true);
                ps.setDomStorageEnabled(true);
                ps.setDatabaseEnabled(true);
                ps.setMediaPlaybackRequiresUserGesture(false);
                ps.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
                ps.setSupportMultipleWindows(true);
                ps.setJavaScriptCanOpenWindowsAutomatically(false);
                // ปิด wide-viewport/overview: ไม่ให้ WebView ย่อหน้าลงเพื่อให้พอดีกับเนื้อหาที่กว้างเกิน
                // (ตัวเล่น 037 เคยแสดงแค่ ~83% ของจอ มุมซ้ายบน ที่เหลือเป็นแถบดำ)
                ps.setUseWideViewPort(false);
                ps.setLoadWithOverviewMode(false);
                ps.setSupportZoom(false);
                ps.setBuiltInZoomControls(false);
                ps.setUserAgentString(STREAM_UA);
                android.webkit.CookieManager.getInstance().setAcceptThirdPartyCookies(providerView, true);
                providerView.setWebChromeClient(webView.getWebChromeClient()); // popups blocked, fullscreen video supported
                providerView.setWebViewClient(new WebViewClient() {
                    @Override
                    public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                        if (!request.isForMainFrame()) return false;
                        return !isProviderHost(request.getUrl().toString()); // block ad redirects
                    }

                    @Override
                    public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                        String u = request.getUrl().toString();
                        WebResourceResponse blocked = maybeBlockAdOrTracker(u);
                        if (blocked != null) return blocked;
                        // NETTR own player: tell the app page about .m3u8 / .mp4 the web player loads (037HDD etc.)
                        reportStreamIfAny(request);
                        if (u.contains("/assets/js/base.js")) {
                            WebResourceResponse cleanBase = interceptBaseJs(u);
                            if (cleanBase != null) return cleanBase;
                        }
                        if (u.contains("streamhls1688.com") && u.contains("/api/player/") && u.contains("/session")) {
                            WebResourceResponse cleanSession = interceptStreamHlsSession(request, u);
                            if (cleanSession != null) return cleanSession;
                        }
                        return super.shouldInterceptRequest(view, request);
                    }

                    @Override
                    public void onPageFinished(WebView view, String u) {
                        super.onPageFinished(view, u);
                        view.evaluateJavascript(providerScript(), null); // no-op if already injected at document start
                        // 037HDD movie page: stretch only its streamhls player iframe, not ad frames.
                        if (u.contains("037hddmovie.net") || u.contains("nung2-hdd.com")) {
                            view.evaluateJavascript(movieFullscreenScript(true), null);
                        } else if (u.contains("streamhls1688.com")) {
                            view.evaluateJavascript(movieFullscreenScript(false), null);
                        }
                    }
                });
                try {
                    if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
                        WebViewCompat.addDocumentStartJavaScript(providerView, providerScript(),
                                new java.util.HashSet<>(java.util.Arrays.asList(
                                        "https://animeruka.com", "https://*.animeruka.com",
                                        "https://anime-waku.com", "https://*.anime-waku.com",
                                        "https://fairyanime.net", "https://*.fairyanime.net",
                                        "https://037hddmovie.net", "https://*.037hddmovie.net",
                                        "https://nung2-hdd.com", "https://*.nung2-hdd.com")));
                    }
                } catch (Throwable ignored) {
                }
                // Autoplay / resume / time tracking agent in every player frame below the provider page
                try {
                    if (playerAgentScript != null && WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
                        WebViewCompat.addDocumentStartJavaScript(providerView,
                                "(function(){if(window.top===window)return;" + playerAgentScript + "})();",
                                new java.util.HashSet<>(java.util.Arrays.asList("*")));
                    }
                } catch (Throwable ignored) {
                }
                providerView.addJavascriptInterface(new Object() {
                    @android.webkit.JavascriptInterface
                    public void post(String json) {
                        try {
                            final org.json.JSONObject o = new org.json.JSONObject(json);
                            String t = o.optString("type", "");
                            if (!t.startsWith("nettr_")) return;
                            final String js = "window.postMessage(" + o.toString() + ",'*')";
                            runOnUiThread(() -> { if (webView != null) webView.evaluateJavascript(js, null); });
                        } catch (Throwable ignored) {
                        }
                    }
                }, "NettrProv");
                // The player sits BEHIND the (transparent) app page so the app's top bar stays on top
                rootLayout.addView(providerContainer, 0, new ViewGroup.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
            }
            webView.setBackgroundColor(android.graphics.Color.TRANSPARENT);
            providerBarPx = 0;
            providerContainer.setVisibility(View.VISIBLE);
            providerView.loadUrl(url);
            providerView.requestFocus();
        });
    }

    public void closeProviderFromPage() {
        runOnUiThread(() -> closeProviderPlayer(false));
    }

    public void setProviderBar(int px) {
        providerBarPx = px;
    }

    /** App page -> provider player frames (seek / play-pause / resume position). */
    public void providerPost(final String json) {
        runOnUiThread(() -> {
            if (providerView == null || providerContainer == null || providerContainer.getVisibility() != View.VISIBLE) return;
            providerView.evaluateJavascript("window.__nettrDown&&window.__nettrDown(" + org.json.JSONObject.quote(json) + ")", null);
        });
    }

    private boolean providerActive() {
        return providerContainer != null && providerContainer.getVisibility() == View.VISIBLE;
    }

    private void closeProviderPlayer(boolean notifyPage) {
        if (providerContainer == null || providerContainer.getVisibility() != View.VISIBLE) return;
        providerView.loadUrl("about:blank");
        providerContainer.setVisibility(View.GONE);
        webView.setBackgroundColor(android.graphics.Color.WHITE);
        providerBarPx = 0;
        if (notifyPage && webView != null) {
            webView.evaluateJavascript("window.__providerClosed&&window.__providerClosed()", null);
        }
    }

    private static boolean isProviderFrame(String url) {
        try {
            android.net.Uri u = android.net.Uri.parse(url);
            String host = u.getHost();
            String path = u.getPath();
            if (host == null || path == null) return false;
            boolean prov = host.equals("animeruka.com") || host.endsWith(".animeruka.com")
                    || host.equals("anime-waku.com") || host.endsWith(".anime-waku.com");
            return prov && (path.startsWith("/ep/") || path.startsWith("/player/"));
        } catch (Exception e) {
            return false;
        }
    }

    private String providerScriptCache;

    private String providerScript() {
        if (providerScriptCache != null) return providerScriptCache;
        StringBuilder sb = new StringBuilder();
        try (BufferedReader r = new BufferedReader(new InputStreamReader(getAssets().open("provider_inject.js"), StandardCharsets.UTF_8))) {
            String l;
            while ((l = r.readLine()) != null) sb.append(l).append("\n");
        } catch (Exception ignored) {
        }
        providerScriptCache = sb.toString();
        return providerScriptCache;
    }

    /** Returns the page HTML (cookies attached, no X-Frame-Options/CSP) with provider_inject.js inlined, or null to load normally. */
    private WebResourceResponse fetchProviderPage(WebResourceRequest request, String url) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(url).openConnection();
            conn.setInstanceFollowRedirects(true);
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(15000);
            conn.setRequestProperty("User-Agent", STREAM_UA);
            conn.setRequestProperty("Accept", "text/html,application/xhtml+xml,*/*;q=0.8");
            conn.setRequestProperty("Accept-Language", "th,en;q=0.8");
            Map<String, String> rh = request.getRequestHeaders();
            String ref = rh != null ? rh.get("Referer") : null;
            if (ref == null || ref.isEmpty() || ref.contains("wow-drama.com")) ref = originOf(url) + "/";
            conn.setRequestProperty("Referer", ref);
            String cookie = android.webkit.CookieManager.getInstance().getCookie(url);
            if (cookie != null && !cookie.isEmpty()) conn.setRequestProperty("Cookie", cookie);

            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) return null;
            if (!url.equals(conn.getURL().toString())) return null; // redirected: let WebView handle it natively
            String ct = conn.getContentType();
            if (ct == null || !ct.toLowerCase(java.util.Locale.ROOT).contains("text/html")) return null;

            java.util.List<String> setCookies = conn.getHeaderFields().get("Set-Cookie");
            if (setCookies != null) for (String c : setCookies) android.webkit.CookieManager.getInstance().setCookie(url, c);

            StringBuilder sb = new StringBuilder();
            try (BufferedReader r = new BufferedReader(new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
                String l;
                while ((l = r.readLine()) != null) sb.append(l).append("\n");
            }
            String html = sb.toString();
            String tag = "<script id=\"nettr-prov\">\n" + providerScript() + "\n</script>\n";
            int head = html.toLowerCase(java.util.Locale.ROOT).indexOf("<head");
            int at = -1;
            if (head >= 0) {
                int gt = html.indexOf('>', head);
                if (gt >= 0) at = gt + 1;
            }
            html = at >= 0 ? html.substring(0, at) + tag + html.substring(at) : tag + html;

            Map<String, String> headers = new HashMap<>();
            headers.put("Access-Control-Allow-Origin", "*");
            return new WebResourceResponse("text/html", "UTF-8", 200, "OK", headers,
                    new ByteArrayInputStream(html.getBytes(StandardCharsets.UTF_8)));
        } catch (Throwable t) {
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static String originOf(String u) {
        try {
            java.net.URI uri = new java.net.URI(u);
            if (uri.getScheme() == null || uri.getHost() == null) return "";
            return uri.getScheme() + "://" + uri.getHost() + (uri.getPort() > 0 ? ":" + uri.getPort() : "");
        } catch (Exception e) {
            return "";
        }
    }

    private static boolean isLikelyVideoAdUrl(String url) {
        if (url == null) return false;
        String low = url.toLowerCase(java.util.Locale.ROOT);
        return low.contains("/ad-playlists/") || low.contains("zeed4k.com")
                || low.contains("redkong89.cc") || low.contains("doubleclick.net")
                || low.contains("googlesyndication.com") || low.contains("googleadservices.com")
                || low.matches(".*[/?&._-](vast|vpaid|preroll|pre-roll|midroll|postroll|adserver|adtag)([/?&=._-].*|$)");
    }

    private WebResourceResponse maybeBlockAdOrTracker(String url) {
        if (url == null) return null;
        String low = url.toLowerCase(java.util.Locale.ROOT);
        boolean isAd = isLikelyVideoAdUrl(low) ||
                low.contains("cdend.com") ||
                low.contains("googles.video") ||
                low.contains("ufazeed") ||
                low.contains("hydra888") ||
                low.contains("blockadsnot.com") ||
                low.contains("opnodufzrclmth.com") ||
                low.contains("irqaovfrmdmv.com") ||
                low.contains("dnhfi5nn2dt67.cloudfront.net") ||
                low.contains("popads.net") ||
                low.contains("popcash.net") ||
                low.contains("onclickads.net") ||
                low.contains("acscdn.com") ||
                low.contains("doubleclick.net") ||
                low.contains("googlesyndication.com") ||
                low.contains("googleadservices.com") ||
                low.contains("whos.amung.us") ||
                low.contains("histats.com") ||
                low.contains("static.cloudflareinsights.com") ||
                low.contains("zeed4k.com") ||
                low.contains("redkong89.cc") ||
                low.contains("/ad-playlists/") ||
                (low.contains("tonytonychopper.com") && (low.contains("/assets/js/custom.js") || low.contains("/assets/js/detector.js"))) ||
                (low.contains("tonytonychopper.net") && (low.contains("/assets/js/console.js") || low.contains("/assets/js/bundle.js"))) ||
                (low.contains("player.marimo.me") && (low.contains("devtools-detector.js") || low.contains("guard.js")));
        if (!isAd) return null;

        Map<String, String> headers = new HashMap<>();
        headers.put("Access-Control-Allow-Origin", "*");
        if (low.contains(".js") || low.contains("detector") || low.contains("console") || low.contains("bundle") || low.contains("guard") || low.contains("custom.js")) {
            String stub = "/* blocked by NETTR */\n"
                    + "window.devtoolsDetector=window.devtoolsDetector||{addListener:function(){},removeListener:function(){},launch:function(){},stop:function(){},isLaunch:function(){return false;}};\n";
            return new WebResourceResponse("application/javascript", "UTF-8", 200, "OK", headers,
                    new ByteArrayInputStream(stub.getBytes(StandardCharsets.UTF_8)));
        }
        return new WebResourceResponse("text/plain", "UTF-8", 200, "OK", headers, new ByteArrayInputStream(new byte[0]));
    }

    private static String stripAdArraysFromBaseJs(String js) {
        // Replace 'ad': [...] / "ad": [...] / ad: [...] with 'ad': [] using bracket matching
        StringBuilder out = new StringBuilder(js.length());
        int i = 0;
        int n = js.length();
        while (i < n) {
            int idx = -1;
            int bracketStart = -1;
            for (int k = i; k < n - 3; k++) {
                char c = js.charAt(k);
                if (c == '\'' || c == '"') {
                    if (k + 4 < n && js.charAt(k + 1) == 'a' && js.charAt(k + 2) == 'd' && js.charAt(k + 3) == c) {
                        int p = k + 4;
                        while (p < n && Character.isWhitespace(js.charAt(p))) p++;
                        if (p < n && js.charAt(p) == ':') {
                            p++;
                            while (p < n && Character.isWhitespace(js.charAt(p))) p++;
                            if (p < n && js.charAt(p) == '[') {
                                idx = k;
                                bracketStart = p;
                                break;
                            }
                        }
                    }
                }
            }
            if (idx < 0) {
                out.append(js, i, n);
                break;
            }
            out.append(js, i, bracketStart + 1);
            int depth = 1;
            int p = bracketStart + 1;
            boolean inStr = false;
            char quote = 0;
            while (p < n && depth > 0) {
                char ch = js.charAt(p);
                if (inStr) {
                    if (ch == '\\') {
                        p += 2;
                        continue;
                    }
                    if (ch == quote) inStr = false;
                } else {
                    if (ch == '\'' || ch == '"') {
                        inStr = true;
                        quote = ch;
                    } else if (ch == '[') {
                        depth++;
                    } else if (ch == ']') {
                        depth--;
                    }
                }
                p++;
            }
            out.append(']');
            i = p;
        }
        return out.toString();
    }

    private WebResourceResponse interceptBaseJs(String url) {
        try {
            URL target = new URL(url);
            HttpURLConnection conn = (HttpURLConnection) target.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(12000);
            conn.setRequestProperty("User-Agent", STREAM_UA);
            conn.setRequestProperty("Referer", "https://streaming.tonytonychopper.com/");

            int code = conn.getResponseCode();
            if (code >= 200 && code < 400) {
                InputStream is = conn.getInputStream();
                BufferedReader r = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8));
                StringBuilder sb = new StringBuilder();
                String line;
                while ((line = r.readLine()) != null) {
                    sb.append(line).append("\n");
                }
                r.close();

                String js = stripAdArraysFromBaseJs(sb.toString());
                byte[] bytes = js.getBytes(StandardCharsets.UTF_8);
                Map<String, String> headers = new HashMap<>();
                headers.put("Access-Control-Allow-Origin", "*");
                headers.put("Content-Type", "application/javascript; charset=UTF-8");
                return new WebResourceResponse("application/javascript", "UTF-8", 200, "OK", headers, new ByteArrayInputStream(bytes));
            }
        } catch (Exception ignored) {}
        return null;
    }

    private WebResourceResponse interceptStreamHlsSession(WebResourceRequest request, String url) {
        try {
            URL target = new URL(url);
            HttpURLConnection conn = (HttpURLConnection) target.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(12000);
            conn.setRequestProperty("User-Agent", STREAM_UA);
            Map<String, String> rh = request.getRequestHeaders();
            String ref = rh != null && rh.get("Referer") != null ? rh.get("Referer") : "https://playlist.streamhls1688.com/";
            conn.setRequestProperty("Referer", ref);
            String cookie = android.webkit.CookieManager.getInstance().getCookie(url);
            if (cookie != null && !cookie.isEmpty()) conn.setRequestProperty("Cookie", cookie);

            int code = conn.getResponseCode();
            if (code >= 200 && code < 400) {
                InputStream is = conn.getInputStream();
                BufferedReader r = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8));
                StringBuilder sb = new StringBuilder();
                String line;
                while ((line = r.readLine()) != null) sb.append(line);
                r.close();

                org.json.JSONObject json = new org.json.JSONObject(sb.toString());
                if (json.has("ad_gate")) {
                    org.json.JSONObject gate = json.optJSONObject("ad_gate");
                    if (gate != null) {
                        gate.put("enabled", false);
                        gate.put("min_gate_seconds", 0);
                        gate.put("ads", new org.json.JSONArray());
                        gate.remove("popup");
                    }
                }
                byte[] bytes = json.toString().getBytes(StandardCharsets.UTF_8);
                Map<String, String> headers = new HashMap<>();
                headers.put("Access-Control-Allow-Origin", "*");
                headers.put("Content-Type", "application/json; charset=UTF-8");
                return new WebResourceResponse("application/json", "UTF-8", 200, "OK", headers, new ByteArrayInputStream(bytes));
            }
        } catch (Exception ignored) {}
        return null;
    }

    private static String stripMarimoAds(String html) {
        if (html == null) return "";
        // Remove popunder ad script block and histats/devtools scripts
        html = html.replaceAll("(?is)<script[^>]*>[^<]*popundersPerIP[\\s\\S]*?</script>", "");
        html = html.replaceAll("(?is)<script[^>]*devtools-detector\\.js[^>]*></script>", "");
        html = html.replaceAll("(?is)<script[^>]*guard\\.js[^>]*></script>", "");
        html = html.replaceAll("(?is)<script[^>]*>[^<]*Histats[\\s\\S]*?</script>", "");
        return html;
    }

    private WebResourceResponse proxyError(int code, String reason) {
        Map<String, String> h = new HashMap<>();
        h.put("Access-Control-Allow-Origin", "*");
        return new WebResourceResponse("text/plain", "UTF-8", code, reason, h, new ByteArrayInputStream(new byte[0]));
    }

    /**
     * https://wow-drama.com/__nettr_proxy?u=<target>&r=<referer>&o=<origin>
     * Fetches the target with the player's Referer/Origin/Cookie and passes Range through, so hls.js
     * and the <video> tag can read streams the CDN would otherwise refuse (403 / CORS).
     */
    private WebResourceResponse handleStreamProxy(WebResourceRequest request) {
        try {
            android.net.Uri uri = request.getUrl();
            String target = uri.getQueryParameter("u");
            if (target == null || !(target.startsWith("http://") || target.startsWith("https://"))) {
                return proxyError(400, "Bad Request");
            }
            String ref = uri.getQueryParameter("r");
            String orig = uri.getQueryParameter("o");
            Map<String, String> rh = request.getRequestHeaders();
            String range = rh != null ? rh.get("Range") : null;

            HttpURLConnection conn = null;
            int code = 0;
            for (int hop = 0; hop < 6; hop++) {
                conn = (HttpURLConnection) new URL(target).openConnection();
                conn.setInstanceFollowRedirects(false);
                conn.setConnectTimeout(12000);
                conn.setReadTimeout(30000);
                conn.setRequestProperty("User-Agent", STREAM_UA);
                conn.setRequestProperty("Accept", "*/*");
                conn.setRequestProperty("Accept-Encoding", "identity");
                if (ref != null && !ref.isEmpty()) {
                    conn.setRequestProperty("Referer", ref);
                    String o = (orig != null && !orig.isEmpty()) ? orig : originOf(ref);
                    if (!o.isEmpty()) conn.setRequestProperty("Origin", o);
                }
                String cookie = android.webkit.CookieManager.getInstance().getCookie(target);
                if (cookie != null && !cookie.isEmpty()) conn.setRequestProperty("Cookie", cookie);
                if (range != null) conn.setRequestProperty("Range", range);
                code = conn.getResponseCode();
                if (code >= 300 && code < 400) {
                    String loc = conn.getHeaderField("Location");
                    if (loc == null) break;
                    target = new URL(new URL(target), loc).toString();
                    conn.disconnect();
                    continue;
                }
                break;
            }
            if (conn == null || (code >= 300 && code < 400)) return proxyError(502, "Bad Gateway");

            InputStream is = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
            if (is == null) is = new ByteArrayInputStream(new byte[0]);

            String lowTarget = target.toLowerCase(java.util.Locale.ROOT);
            String ctype = conn.getContentType();
            String mime = ctype != null ? ctype.split(";")[0].trim() : "";
            if (lowTarget.contains(".m3u8")) mime = "application/vnd.apple.mpegurl";
            else if (mime.isEmpty()) mime = lowTarget.contains(".mp4") ? "video/mp4" : "application/octet-stream";

            Map<String, String> headers = new HashMap<>();
            headers.put("Access-Control-Allow-Origin", "*");
            String cr = conn.getHeaderField("Content-Range");
            if (cr != null) headers.put("Content-Range", cr);
            String ar = conn.getHeaderField("Accept-Ranges");
            if (ar != null) headers.put("Accept-Ranges", ar);
            String cl = conn.getHeaderField("Content-Length");
            if (cl != null && code < 400) headers.put("Content-Length", cl);

            String reason = conn.getResponseMessage();
            if (reason == null || reason.isEmpty()) reason = code == 206 ? "Partial Content" : (code >= 400 ? "Error" : "OK");
            return new WebResourceResponse(mime, null, code, reason, headers, is);
        } catch (Exception e) {
            return proxyError(502, "Bad Gateway");
        }
    }

    /**
     * Injects player_inject.js (autoplay, resume, time tracking) into the video player frames at
     * document start - including iframes and nested iframes - WITHOUT proxying their HTML, so the
     * players keep their own cookies and referrer behaviour.
     */
    // Movie providers only: expand the actual video frame/player to the full native WebView
    // viewport while keeping the provider's own control bar and the NETTR top controls.
    private String movieFullscreenScript(boolean providerPage) {
        return "(function(){try{" +
            "if(window.__nettrMovieFit)return;window.__nettrMovieFit=true;" +
            "var css='html,body{width:100%!important;height:100%!important;min-width:0!important;min-height:0!important;margin:0!important;padding:0!important;overflow:hidden!important;background:#000!important;}'+" +
            "video,.jwplayer,.jw-wrapper,.jw-container,.video-js,.vjs-tech,.plyr,.plyr__video-wrapper,#player,.video-container,.embed-responsive{box-sizing:border-box!important;max-width:none!important;max-height:none!important;}"+
            "video{object-fit:contain!important;background:#000!important;}';" +
            "var st=document.createElement('style');st.id='nettr-movie-fit-style';st.textContent=css;(document.head||document.documentElement).appendChild(st);" +
            "function fit(){try{" +
            (providerPage
                ? "var frames=document.querySelectorAll('iframe[src*=\"streamhls\"],iframe[data-src*=\"streamhls\"],iframe[src*=\"streamhls_ticket\"]');for(var f=0;f<frames.length;f++){var fr=frames[f];fr.style.setProperty('position','fixed','important');fr.style.setProperty('inset','0','important');fr.style.setProperty('width','100%','important');fr.style.setProperty('height','100%','important');fr.style.setProperty('max-width','none','important');fr.style.setProperty('max-height','none','important');fr.style.setProperty('margin','0','important');fr.style.setProperty('border','0','important');}"
                : "var v=document.querySelector('video');if(v){var n=v;for(var k=0;n&&k<5;k++,n=n.parentElement){n.style.setProperty('max-width','none','important');n.style.setProperty('max-height','none','important');if(k===0){n.style.setProperty('position','fixed','important');n.style.setProperty('inset','0','important');n.style.setProperty('width','100%','important');n.style.setProperty('height','100%','important');}else if(n===document.body||n===document.documentElement){break;}else{n.style.setProperty('width','100%','important');n.style.setProperty('height','100%','important');}}v.style.setProperty('position','absolute','important');v.style.setProperty('inset','0','important');v.style.setProperty('width','100%','important');v.style.setProperty('height','100%','important');v.style.setProperty('object-fit','contain','important');}"
            ) +
            "}catch(e){}}" +
            "fit();new MutationObserver(fit).observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:['src','class','style']});" +
            "window.addEventListener('resize',fit);setTimeout(fit,300);setTimeout(fit,1000);setTimeout(fit,2500);" +
            "}catch(e){}})();";
    }

    private void registerPlayerAgent() {
        try {
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) return;
            StringBuilder sb = new StringBuilder();
            try (BufferedReader r = new BufferedReader(new InputStreamReader(
                    getAssets().open("player_inject.js"), StandardCharsets.UTF_8))) {
                String line;
                while ((line = r.readLine()) != null) sb.append(line).append("\n");
            }
            // Top-level guard: the app page itself (origin https://wow-drama.com) must NEVER receive the player agent,
            // its fullscreen CSS (html/body/iframe = position:fixed) and autoplay logic only belong in player frames.
            String wrapped = "(function(){if(window.top===window)return;if(window.__nettrWrap)return;window.__nettrWrap=true;" +
                    "function go(){" + sb + "\n}" +
                    "if(document.readyState==='loading'){document.addEventListener('DOMContentLoaded',go);}else{go();}" +
                    "})();";
            java.util.Set<String> origins = new java.util.HashSet<>(java.util.Arrays.asList(
                    "https://streaming.tonytonychopper.com", "https://*.tonytonychopper.com",
                    "https://anime.tonytonychopper.net", "https://*.tonytonychopper.net",
                    "https://player.marimo.me", "https://*.marimo.me",
                    "https://abysscdn.com", "https://*.abysscdn.com",
                    "https://iamcdn.net", "https://*.iamcdn.net",
                    "https://ok-hd.com", "https://*.ok-hd.com",
                    "https://ok-720.com", "https://*.ok-720.com",
                    "https://main.24playerhd.com", "https://*.24playerhd.com",
                    "https://playlist.streamhls1688.com", "https://*.streamhls1688.com"));
            playerAgentScript = wrapped;
            WebViewCompat.addDocumentStartJavaScript(webView, wrapped, origins);
            webAppInterface.setDocStartAgent(true);

            // AnimeRuka / Anime-Waku episode pages: fullscreen player layout + server picker
            try {
                StringBuilder pv = new StringBuilder();
                try (BufferedReader r3 = new BufferedReader(new InputStreamReader(
                        getAssets().open("provider_inject.js"), StandardCharsets.UTF_8))) {
                    String l3;
                    while ((l3 = r3.readLine()) != null) pv.append(l3).append("\n");
                }
                WebViewCompat.addDocumentStartJavaScript(webView, pv.toString(), new java.util.HashSet<>(java.util.Arrays.asList(
                        "https://animeruka.com", "https://*.animeruka.com",
                        "https://anime-waku.com", "https://*.anime-waku.com")));
            } catch (Throwable ignored3) {
            }

            // NETTR own player: sniffer runs immediately (not after DOMContentLoaded) in every player frame
            try {
                StringBuilder sn = new StringBuilder();
                try (BufferedReader r2 = new BufferedReader(new InputStreamReader(
                        getAssets().open("stream_sniffer.js"), StandardCharsets.UTF_8))) {
                    String l2;
                    while ((l2 = r2.readLine()) != null) sn.append(l2).append("\n");
                }
                // Sniffer goes into EVERY frame (anime provider pages embed players from many unknown hosts).
                // The provider pages themselves get only the sniffer, never player_inject.js, whose
                // fullscreen CSS (every iframe position:fixed) breaks ordinary website layouts.
                WebViewCompat.addDocumentStartJavaScript(webView, sn.toString(),
                        SNIFFER_ALL_FRAMES ? new java.util.HashSet<String>(java.util.Arrays.asList("*")) : origins);
            } catch (Throwable ignored2) {
            }
        } catch (Throwable ignored) {
        }
    }

    // Tell the page about every touch / remote key press (needed because touches inside the
    // video iframe are not visible to the page). Used to auto-hide / re-show the player top bar.
    private long lastActivityPing = 0;

    private void pingPageActivity() {
        long now = android.os.SystemClock.uptimeMillis();
        // 120ms (was 800ms): a throttle this long dropped the touch that should keep/restore the bar
        if (webView != null && now - lastActivityPing > 120) {
            lastActivityPing = now;
            webView.evaluateJavascript("window.__nettrTouch&&window.__nettrTouch()", null);
        }
    }

    @Override
    public boolean dispatchTouchEvent(android.view.MotionEvent ev) {
        if (ev.getActionMasked() == android.view.MotionEvent.ACTION_DOWN) {
            pingPageActivity();
        }
        if (providerActive() && customView == null) {
            if (ev.getActionMasked() == android.view.MotionEvent.ACTION_DOWN) {
                // The bar height reported by the page can be stale (bar just appeared/hid), which sent taps on the
                // back button to the video instead. Always give the app the top strip (>= 76dp).
                int minStrip = (int) (76 * getResources().getDisplayMetrics().density);
                providerTouchTarget = ev.getY() < Math.max(providerBarPx, minStrip) ? 0 : 1;
            }
            if (providerTouchTarget == 1) {
                // A mouse (Android TV / Mi Box) is handed to the player as a normal finger tap. The player already
                // works with taps (phones, emulator); raw mouse button events did not click its control bar.
                boolean fromMouse = ev.isFromSource(android.view.InputDevice.SOURCE_MOUSE)
                        || ev.getToolType(0) == android.view.MotionEvent.TOOL_TYPE_MOUSE;
                android.view.MotionEvent fwd = fromMouse ? mouseAsFingerTouch(ev) : ev;
                try {
                    providerView.dispatchTouchEvent(fwd);
                } finally {
                    if (fwd != ev) fwd.recycle();
                }
                return true;
            }
        }
        return super.dispatchTouchEvent(ev);
    }

    // ------------------------------------------------------------------
    // Mouse / air-mouse on Android TV: hover and wheel events.
    // The cartoon (AnimeRuka / Anime-Waku) player runs in a WebView BEHIND the transparent app page. Clicks were
    // already forwarded to it (dispatchTouchEvent), but pointer HOVER and scroll events were not, so the player never
    // saw the mouse move: its bottom control bar (seek / skip) stayed hidden and could not be clicked, while the
    // remote still worked because keys are relayed separately. Forward them the same way as clicks.
    // ------------------------------------------------------------------
    /** Copy of a mouse touch event that looks like a finger on a touchscreen. */
    private static android.view.MotionEvent mouseAsFingerTouch(android.view.MotionEvent ev) {
        int n = ev.getPointerCount();
        android.view.MotionEvent.PointerProperties[] props = new android.view.MotionEvent.PointerProperties[n];
        android.view.MotionEvent.PointerCoords[] coords = new android.view.MotionEvent.PointerCoords[n];
        for (int i = 0; i < n; i++) {
            props[i] = new android.view.MotionEvent.PointerProperties();
            ev.getPointerProperties(i, props[i]);
            props[i].toolType = android.view.MotionEvent.TOOL_TYPE_FINGER;
            coords[i] = new android.view.MotionEvent.PointerCoords();
            ev.getPointerCoords(i, coords[i]);
        }
        return android.view.MotionEvent.obtain(ev.getDownTime(), ev.getEventTime(), ev.getAction(), n, props, coords,
                ev.getMetaState(), 0, ev.getXPrecision(), ev.getYPrecision(), ev.getDeviceId(), ev.getEdgeFlags(),
                android.view.InputDevice.SOURCE_TOUCHSCREEN, ev.getFlags());
    }

    @Override
    public boolean dispatchGenericMotionEvent(android.view.MotionEvent ev) {
        if ((ev.getSource() & android.view.InputDevice.SOURCE_CLASS_POINTER) != 0) {
            int a = ev.getActionMasked();
            // The click itself is sent as a finger tap (see dispatchTouchEvent): swallow the extra mouse-button
            // press/release events so they do not reach the transparent app page on top of the player.
            if ((a == android.view.MotionEvent.ACTION_BUTTON_PRESS || a == android.view.MotionEvent.ACTION_BUTTON_RELEASE)
                    && providerActive() && customView == null && providerTouchTarget == 1) {
                return true;
            }
            boolean hover = a == android.view.MotionEvent.ACTION_HOVER_ENTER
                    || a == android.view.MotionEvent.ACTION_HOVER_MOVE
                    || a == android.view.MotionEvent.ACTION_HOVER_EXIT;
            if (a == android.view.MotionEvent.ACTION_HOVER_MOVE) {
                pingPageActivity(); // moving the mouse also brings back the app's top bar
            }
            if ((hover || a == android.view.MotionEvent.ACTION_SCROLL) && providerActive() && customView == null) {
                int minStrip = (int) (76 * getResources().getDisplayMetrics().density);
                boolean inAppStrip = ev.getY() < Math.max(providerBarPx, minStrip);
                if (!inAppStrip) {
                    providerView.dispatchGenericMotionEvent(ev);
                    return true;
                }
            }
        }
        return super.dispatchGenericMotionEvent(ev);
    }

    // ------------------------------------------------------------------
    // System bars: one place decides hidden/visible, and it is re-applied whenever the window regains
    // focus / the activity resumes, so the back/home/recents buttons can no longer stay hidden or glitch.
    // ------------------------------------------------------------------
    public void setJsFullscreen(boolean on) {
        jsFullscreen = on;
        updateImmersive();
    }

    private void setCustomFullscreen(boolean on) {
        customFullscreen = on;
        updateImmersive();
    }

    /** Called periodically by the page: guarantees the bars are back when no player is open. */
    public void syncSystemBars(boolean playerOpen) {
        runOnUiThread(() -> {
            if (customFullscreen) return;
            if (playerOpen != jsFullscreen) {
                setJsFullscreen(playerOpen);
            } else if (!playerOpen) {
                applySystemBars(false);
            }
        });
    }

    private void updateImmersive() {
        runOnUiThread(() -> {
            boolean want = jsFullscreen || customFullscreen;
            if (want != immersiveApplied) {
                immersiveApplied = want;
                if (want) {
                    setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
                } else if (WebAppInterface.isTelevision(this)) {
                    setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE);
                } else {
                    setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
                }
            }
            applySystemBars(want);
        });
    }

    @SuppressWarnings("deprecation")
    private void applySystemBars(boolean immersive) {
        try {
            android.view.Window w = getWindow();
            androidx.core.view.WindowInsetsControllerCompat c =
                    androidx.core.view.WindowCompat.getInsetsController(w, w.getDecorView());
            // The app UI is dark: always light (white) icons, even when the phone is in light mode,
            // otherwise the dark icons vanish on the dark navigation bar.
            c.setAppearanceLightStatusBars(false);
            c.setAppearanceLightNavigationBars(false);
            if (immersive) {
                c.setSystemBarsBehavior(androidx.core.view.WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
                c.hide(androidx.core.view.WindowInsetsCompat.Type.systemBars());
            } else {
                c.show(androidx.core.view.WindowInsetsCompat.Type.systemBars());
            }
        } catch (Throwable t) {
            try {
                View d = getWindow().getDecorView();
                d.setSystemUiVisibility(immersive
                        ? (View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY | View.SYSTEM_UI_FLAG_FULLSCREEN
                        | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                        | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN)
                        : View.SYSTEM_UI_FLAG_VISIBLE);
            } catch (Throwable ignored) {
            }
        }
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) applySystemBars(jsFullscreen || customFullscreen);
    }

    @Override
    public boolean dispatchKeyEvent(android.view.KeyEvent event) {
        if (event.getAction() == android.view.KeyEvent.ACTION_DOWN) {
            pingPageActivity();
        }
        return super.dispatchKeyEvent(event);
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null) webView.onResume();
        applySystemBars(jsFullscreen || customFullscreen);
        if (providerView != null) providerView.onResume();
    }

    @Override
    protected void onPause() {
        super.onPause();
        if (webView != null) webView.onPause();
        if (providerView != null) providerView.onPause();
    }

    @Override
    protected void onDestroy() {
        if (webAppInterface != null) webAppInterface.shutdown();
        if (providerView != null) providerView.destroy();
        if (webView != null) {
            webView.destroy();
        }
        super.onDestroy();
    }
}
