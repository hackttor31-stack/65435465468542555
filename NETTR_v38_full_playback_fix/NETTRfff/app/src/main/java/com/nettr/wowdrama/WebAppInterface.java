package com.nettr.wowdrama;

import android.app.Activity;
import android.app.UiModeManager;
import android.content.Context;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.media.AudioManager;
import android.provider.Settings;
import android.view.WindowManager;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.webkit.JavascriptInterface;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Iterator;

public class WebAppInterface {
    private final Activity activity;

    private android.webkit.WebView webView;
    // Background threads for network work so the JS/UI thread is never blocked
    private final java.util.concurrent.ExecutorService netPool =
            java.util.concurrent.Executors.newFixedThreadPool(4);
    // Separate threads for the anime providers: a slow or blocked cartoon site must never queue series requests
    private final java.util.concurrent.ExecutorService animePool =
            java.util.concurrent.Executors.newFixedThreadPool(3);
    // FairyAnime has its own small pool: when that site is down/slow its hanging requests can only block
    // themselves, never AnimeRuka (they used to share one pool, so a dead FairyAnime stalled everything).
    private final java.util.concurrent.ExecutorService fairyPool =
            java.util.concurrent.Executors.newFixedThreadPool(2);

    public WebAppInterface(Activity activity) {
        this.activity = activity;
    }

    private boolean docStartAgent = false;

    public void setDocStartAgent(boolean v) {
        docStartAgent = v;
    }

    /** True when the player agent is injected into player frames, so the page can rely on its messages. */
    @JavascriptInterface
    public boolean supportsDocStart() {
        return docStartAgent;
    }

    public void setWebView(android.webkit.WebView webView) {
        this.webView = webView;
    }

    public void shutdown() {
        netPool.shutdownNow();
        animePool.shutdownNow();
        fairyPool.shutdownNow();
    }

    /**
     * Non-blocking HTTP fetch. Returns immediately; the result is delivered later by calling
     * window.__nettrHttp(id, {status, data, error}) in the page.
     */
    @JavascriptInterface
    public void httpFetchAsync(String id, String urlStr, String method, String headersJson, String postBody) {
        boolean isNung2 = isNung2HddHost(urlStr);
        (isFairyHost(urlStr) ? fairyPool : (isAnimeHost(urlStr) || isNung2 ? animePool : netPool)).execute(() -> {
            String json = httpFetch(urlStr, method, headersJson, postBody);
            boolean isGet = method == null || method.isEmpty() || "GET".equalsIgnoreCase(method);
            if (isGet && (isAnimeHost(urlStr) || isNung2) && looksBlocked(json)) {
                // Anti-bot page (403/503 or "Just a moment"): load it in a real WebView instead
                webViewFetch(urlStr, result -> deliver(id, result != null ? result : json));
            } else {
                deliver(id, json);
            }
        });
    }

    private void deliver(String id, String json) {
        final String js = "window.__nettrHttp&&window.__nettrHttp(" + JSONObject.quote(id) + "," + json + ");";
        if (webView != null) {
            webView.post(() -> webView.evaluateJavascript(js, null));
        }
    }

    /** Only the two anime providers get the cookie/WebView handling; every other host keeps the original plain fetch. */
    private static boolean isAnimeHost(String urlStr) {
        try {
            String h = new URL(urlStr).getHost().toLowerCase();
            return h.equals("animeruka.com") || h.endsWith(".animeruka.com")
                    || h.equals("anime-waku.com") || h.endsWith(".anime-waku.com");
        } catch (Exception e) {
            return false;
        }
    }

    /** FairyAnime keeps the plain (original) fetch, but on the cartoon thread group so it can never queue series requests. */
    private static boolean isFairyHost(String urlStr) {
        try {
            String h = new URL(urlStr).getHost().toLowerCase();
            return h.equals("fairyanime.net") || h.endsWith(".fairyanime.net");
        } catch (Exception e) {
            return false;
        }
    }

    private static boolean isNung2HddHost(String urlStr) {
        try {
            String h = new URL(urlStr).getHost().toLowerCase();
            return h.equals("nung2-hdd.com") || h.endsWith(".nung2-hdd.com");
        } catch (Exception e) {
            return false;
        }
    }

    private static boolean looksBlocked(String json) {
        try {
            JSONObject o = new JSONObject(json);
            int st = o.optInt("status", 0);
            String data = o.optString("data", "");
            if (st == 403 || st == 503) return true;
            return st == 200 && data.length() < 20000 && data.contains("Just a moment");
        } catch (Exception e) {
            return false;
        }
    }

    /** Loads a URL in a hidden WebView (runs the site's JS, shares cookies) and returns the rendered HTML as an httpFetch-style JSON, or null on failure. */
    private void webViewFetch(String urlStr, java.util.function.Consumer<String> done) {
        activity.runOnUiThread(() -> {
            try {
                final android.webkit.WebView wv = new android.webkit.WebView(activity);
                final Handler h = new Handler(Looper.getMainLooper());
                final boolean[] finished = {false};
                final int[] tries = {0};
                android.webkit.WebSettings st = wv.getSettings();
                st.setJavaScriptEnabled(true);
                st.setDomStorageEnabled(true);
                st.setLoadsImagesAutomatically(false);
                st.setUserAgentString("Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36");
                android.webkit.CookieManager.getInstance().setAcceptThirdPartyCookies(wv, true);
                wv.setWebViewClient(new android.webkit.WebViewClient());
                final Runnable[] poll = new Runnable[1];
                poll[0] = () -> {
                    if (finished[0]) return;
                    wv.evaluateJavascript("document.documentElement.outerHTML", v -> {
                        if (finished[0]) return;
                        String html = null;
                        try {
                            if (v != null && !v.equals("null")) html = new org.json.JSONArray("[" + v + "]").getString(0);
                        } catch (Exception ignored) {}
                        boolean ready = html != null && html.length() > 3000
                                && !html.contains("Just a moment");
                        tries[0]++;
                        if (ready || tries[0] >= 15) {
                            finished[0] = true;
                            try { wv.stopLoading(); wv.destroy(); } catch (Exception ignored) {}
                            try {
                                JSONObject r = new JSONObject();
                                if (ready) {
                                    r.put("status", 200);
                                    r.put("data", html);
                                    done.accept(r.toString());
                                } else {
                                    done.accept(null);
                                }
                            } catch (Exception e) {
                                done.accept(null);
                            }
                        } else {
                            h.postDelayed(poll[0], 1000);
                        }
                    });
                };
                wv.loadUrl(urlStr);
                h.postDelayed(poll[0], 1500);
            } catch (Exception e) {
                done.accept(null);
            }
        });
    }

    public static boolean isTelevision(Context context) {
        try {
            UiModeManager uiModeManager = (UiModeManager) context.getSystemService(Context.UI_MODE_SERVICE);
            if (uiModeManager != null && uiModeManager.getCurrentModeType() == Configuration.UI_MODE_TYPE_TELEVISION) {
                return true;
            }
            PackageManager pm = context.getPackageManager();
            if (pm != null) {
                if (pm.hasSystemFeature(PackageManager.FEATURE_LEANBACK)
                        || pm.hasSystemFeature("android.hardware.type.television")
                        || pm.hasSystemFeature("android.software.leanback")) {
                    return true;
                }
            }
        } catch (Exception ignored) {}
        return false;
    }

    @JavascriptInterface
    public void showToast(String message) {
        new Handler(Looper.getMainLooper()).post(() ->
                Toast.makeText(activity, message, Toast.LENGTH_SHORT).show()
        );
    }

    /** Opens an anime provider episode page as a top-level page in the overlay WebView. */
    @JavascriptInterface
    public void openProviderPlayer(String url) {
        if (activity instanceof MainActivity) ((MainActivity) activity).openProviderPlayer(url);
    }

    @JavascriptInterface
    public void closeProviderPlayer() {
        if (activity instanceof MainActivity) ((MainActivity) activity).closeProviderFromPage();
    }

    @JavascriptInterface
    public void setProviderBar(int px) {
        if (activity instanceof MainActivity) ((MainActivity) activity).setProviderBar(px);
    }

    @JavascriptInterface
    public void providerPost(String json) {
        if (activity instanceof MainActivity) ((MainActivity) activity).providerPost(json);
    }

    // ---- ท่าทางปัดในตัวเล่น: ความสว่างหน้าจอ / เสียงของเครื่อง (ค่า 0..1) ----
    private float brightnessLevel = -1f;
    private float volumeAcc = -1f;

    /** delta = สัดส่วนที่เปลี่ยน (+ สว่างขึ้น) คืนค่าความสว่างใหม่ 0.02..1 */
    @JavascriptInterface
    public synchronized double adjustBrightness(double delta) {
        try {
            if (brightnessLevel < 0) {
                float cur = activity.getWindow().getAttributes().screenBrightness;
                if (cur < 0) {
                    cur = Settings.System.getInt(activity.getContentResolver(), Settings.System.SCREEN_BRIGHTNESS, 128) / 255f;
                }
                brightnessLevel = cur;
            }
            brightnessLevel = Math.max(0.02f, Math.min(1f, brightnessLevel + (float) delta));
            final float lvl = brightnessLevel;
            activity.runOnUiThread(() -> {
                WindowManager.LayoutParams lp = activity.getWindow().getAttributes();
                lp.screenBrightness = lvl;
                activity.getWindow().setAttributes(lp);
            });
            return lvl;
        } catch (Throwable t) {
            return 0.5;
        }
    }

    /** ปิดตัวเล่นแล้วคืนความสว่างตามค่าของระบบ */
    @JavascriptInterface
    public synchronized void resetBrightness() {
        if (brightnessLevel < 0) return;
        brightnessLevel = -1f;
        activity.runOnUiThread(() -> {
            WindowManager.LayoutParams lp = activity.getWindow().getAttributes();
            lp.screenBrightness = WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE;
            activity.getWindow().setAttributes(lp);
        });
    }

    /** delta = สัดส่วนที่เปลี่ยน (+ ดังขึ้น) คืนระดับเสียงใหม่ 0..1 (เสียงสื่อของเครื่อง) */
    @JavascriptInterface
    public synchronized double adjustVolume(double delta) {
        try {
            AudioManager am = (AudioManager) activity.getSystemService(Context.AUDIO_SERVICE);
            int max = Math.max(1, am.getStreamMaxVolume(AudioManager.STREAM_MUSIC));
            int cur = am.getStreamVolume(AudioManager.STREAM_MUSIC);
            // เก็บค่าทศนิยมไว้สะสมการปัดเล็กๆ แต่ถ้าผู้ใช้กดปุ่มเสียงของเครื่องเอง ให้ซิงก์ตามค่าจริง
            if (volumeAcc < 0 || Math.abs(volumeAcc * max - cur) > 1.01f) volumeAcc = cur / (float) max;
            volumeAcc = Math.max(0f, Math.min(1f, volumeAcc + (float) delta));
            int target = Math.round(volumeAcc * max);
            if (target != cur) am.setStreamVolume(AudioManager.STREAM_MUSIC, target, 0);
            return volumeAcc;
        } catch (Throwable t) {
            return 0.5;
        }
    }

    @JavascriptInterface
    public boolean isTvDevice() {
        return isTelevision(activity);
    }

    /** Idempotent: the page reports whether a player is open; the bars are restored if it is not. */
    @JavascriptInterface
    public void syncSystemBars(boolean playerOpen) {
        if (activity instanceof MainActivity) ((MainActivity) activity).syncSystemBars(playerOpen);
    }

    @JavascriptInterface
    public void setFullscreen(boolean isFullscreen) {
        if (activity instanceof MainActivity) {
            ((MainActivity) activity).setJsFullscreen(isFullscreen);
            return;
        }
        activity.runOnUiThread(() -> {
            boolean isTv = isTelevision(activity);

            if (isFullscreen) {
                activity.setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
                View decorView = activity.getWindow().getDecorView();
                if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.R) {
                    WindowInsetsController controller = decorView.getWindowInsetsController();
                    if (controller != null) {
                        controller.hide(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
                        controller.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
                    }
                } else {
                    decorView.setSystemUiVisibility(
                            View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                                    | View.SYSTEM_UI_FLAG_FULLSCREEN
                                    | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                                    | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                                    | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                                    | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                    );
                }
            } else {
                // If TV / Smart TV / Mi Box, DO NOT force portrait! Keep landscape!
                if (isTv) {
                    activity.setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE);
                } else {
                    // Mobile phones: restore to sensor / portrait
                    activity.setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
                }

                View decorView = activity.getWindow().getDecorView();
                if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.R) {
                    WindowInsetsController controller = decorView.getWindowInsetsController();
                    if (controller != null) {
                        controller.show(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
                    }
                } else {
                    decorView.setSystemUiVisibility(View.SYSTEM_UI_FLAG_VISIBLE);
                }
            }
        });
    }

    @JavascriptInterface
    public String httpFetch(String urlStr, String method, String headersJson, String postBody) {
        if (isAnimeHost(urlStr)) return httpFetchEnhanced(urlStr, method, headersJson, postBody);
        return httpFetchPlain(urlStr, method, headersJson, postBody);
    }

    /** Original behaviour, unchanged, for the series site, players and everything else. */
    private String httpFetchPlain(String urlStr, String method, String headersJson, String postBody) {
        JSONObject result = new JSONObject();
        HttpURLConnection conn = null;
        try {
            URL url = new URL(urlStr);
            conn = CfDns.open(url);
            conn.setRequestMethod(method != null && !method.isEmpty() ? method.toUpperCase() : "GET");
            boolean fairyHost = isFairyHost(urlStr);
            conn.setConnectTimeout(fairyHost ? 6000 : 15000);   // dead FairyAnime must fail fast
            conn.setReadTimeout(fairyHost ? 9000 : 15000);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36");
            if (headersJson != null && !headersJson.isEmpty()) {
                JSONObject headers = new JSONObject(headersJson);
                Iterator<String> keys = headers.keys();
                while (keys.hasNext()) {
                    String key = keys.next();
                    conn.setRequestProperty(key, headers.getString(key));
                }
            }
            if (postBody != null && !postBody.isEmpty() && ("POST".equalsIgnoreCase(method) || "PUT".equalsIgnoreCase(method) || "PATCH".equalsIgnoreCase(method))) {
                conn.setDoOutput(true);
                try (OutputStream os = conn.getOutputStream()) {
                    byte[] input = postBody.getBytes(StandardCharsets.UTF_8);
                    os.write(input, 0, input.length);
                }
            }
            int code = conn.getResponseCode();
            result.put("status", code);
            InputStream is = (code >= 200 && code < 400) ? conn.getInputStream() : conn.getErrorStream();
            if (is != null) {
                BufferedReader reader = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8));
                StringBuilder sb = new StringBuilder();
                String line;
                while ((line = reader.readLine()) != null) {
                    sb.append(line).append("\n");
                }
                reader.close();
                result.put("data", sb.toString());
            } else {
                result.put("data", "");
            }
        } catch (Exception e) {
            try {
                result.put("status", 500);
                result.put("error", e.getMessage());
            } catch (Exception ignored) {}
        } finally {
            if (conn != null) {
                conn.disconnect();
            }
        }
        return result.toString();
    }

    private String httpFetchEnhanced(String urlStr, String method, String headersJson, String postBody) {
        JSONObject result = new JSONObject();
        HttpURLConnection conn = null;
        try {
            String m = method != null && !method.isEmpty() ? method.toUpperCase() : "GET";
            JSONObject headers = (headersJson != null && !headersJson.isEmpty()) ? new JSONObject(headersJson) : new JSONObject();
            String curUrl = urlStr;
            int code = 0;
            // Follow redirects by hand: HttpURLConnection will not follow http<->https redirects itself.
            for (int hop = 0; hop < 6; hop++) {
                URL url = new URL(curUrl);
                conn = CfDns.open(url);
                conn.setRequestMethod(m);
                conn.setConnectTimeout(15000);
                conn.setReadTimeout(20000);
                conn.setInstanceFollowRedirects(false);

                // Same UA as the WebView, so Cloudflare-style clearance cookies stay valid
                conn.setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36");
                conn.setRequestProperty("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8");
                conn.setRequestProperty("Accept-Language", "th-TH,th;q=0.9,en;q=0.8");
                conn.setRequestProperty("Referer", url.getProtocol() + "://" + url.getHost() + "/");

                // Custom headers override the defaults above
                Iterator<String> keys = headers.keys();
                while (keys.hasNext()) {
                    String key = keys.next();
                    conn.setRequestProperty(key, headers.getString(key));
                }

                // Share cookies with the WebView (session / clearance cookies)
                try {
                    if (!headers.has("Cookie")) {
                        String ck = android.webkit.CookieManager.getInstance().getCookie(curUrl);
                        if (ck != null && !ck.isEmpty()) conn.setRequestProperty("Cookie", ck);
                    }
                } catch (Exception ignored) {}

                if (postBody != null && !postBody.isEmpty() && ("POST".equalsIgnoreCase(m) || "PUT".equalsIgnoreCase(m) || "PATCH".equalsIgnoreCase(m))) {
                    conn.setDoOutput(true);
                    try (OutputStream os = conn.getOutputStream()) {
                        byte[] input = postBody.getBytes(StandardCharsets.UTF_8);
                        os.write(input, 0, input.length);
                    }
                }

                code = conn.getResponseCode();

                // Remember cookies the site sets
                try {
                    java.util.List<String> setCookies = conn.getHeaderFields().get("Set-Cookie");
                    if (setCookies != null) {
                        for (String c : setCookies) android.webkit.CookieManager.getInstance().setCookie(curUrl, c);
                    }
                } catch (Exception ignored) {}

                if (code >= 300 && code < 400 && code != 304) {
                    String loc = conn.getHeaderField("Location");
                    if (loc != null && !loc.isEmpty()) {
                        curUrl = new URL(url, loc).toString();
                        conn.disconnect();
                        conn = null;
                        if (code != 307 && code != 308) { m = "GET"; postBody = ""; }
                        continue;
                    }
                }
                break;
            }

            result.put("status", code);

            InputStream is = (code >= 200 && code < 400) ? conn.getInputStream() : conn.getErrorStream();
            if (is != null) {
                BufferedReader reader = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8));
                StringBuilder sb = new StringBuilder();
                String line;
                while ((line = reader.readLine()) != null) {
                    sb.append(line).append("\n");
                }
                reader.close();
                result.put("data", sb.toString());
            } else {
                result.put("data", "");
            }
            if (code >= 400) result.put("error", "HTTP " + code);
        } catch (Exception e) {
            try {
                result.put("status", 500);
                result.put("error", e.getMessage());
            } catch (Exception ignored) {}
        } finally {
            if (conn != null) {
                conn.disconnect();
            }
        }
        return result.toString();
    }
}
