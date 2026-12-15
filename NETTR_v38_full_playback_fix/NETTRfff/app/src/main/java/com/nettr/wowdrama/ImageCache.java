package com.nettr.wowdrama;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.os.Build;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Disk cache for poster/cover images shown in the app UI.
 *
 *  - Each image is downloaded once and stored locally.
 *    Small files (<= 600KB) are saved directly without Bitmap decoding overhead.
 *    Larger files are downscaled to MAX_WIDTH px and stored as WebP/JPEG.
 *  - Served straight from disk on next request with long max-age HTTP headers.
 *  - Total size is capped (MAX_BYTES); the least recently used files are deleted first.
 */
public class ImageCache {
    private static final int MAX_WIDTH = 480;               // enough for 3-6 column poster grids
    private static final long MAX_BYTES = 150L * 1024 * 1024; // 150 MB cap
    private static final int MAX_DOWNLOAD = 8 * 1024 * 1024;  // ignore anything bigger than 8 MB
    private static final String UA = "Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36";

    private final File dir;
    private final AtomicLong approxSize = new AtomicLong(-1);

    // ---- Per-host protection -------------------------------------------------------------
    // A dead/slow image host (e.g. FairyAnime when it is down) used to hold WebView's image threads for
    // up to 30 s per poster (3 sequential downloads x 10 s), which delayed the posters of the healthy site too.
    //  * at most MAX_PER_HOST downloads run at once per host
    //  * after a connect/timeout failure the host is skipped for HOST_DOWN_MS (fails instantly)
    private static final int MAX_PER_HOST = 4;
    private static final long HOST_DOWN_MS = 20_000;
    // A single slow/failed download (slow mobile network, broken IPv6 route) must NOT blacklist the host:
    // only after several consecutive failures with no success in between.
    private static final int HOST_DOWN_AFTER_FAILS = 4;
    private final Map<String, Integer> hostFails = new ConcurrentHashMap<>();
    private final Map<String, Long> hostDownUntil = new ConcurrentHashMap<>();
    private final Map<String, Semaphore> hostGate = new ConcurrentHashMap<>();

    private static String hostOf(String url) {
        try { return new URL(url).getHost(); } catch (Exception e) { return ""; }
    }

    private boolean hostIsDown(String host) {
        Long until = hostDownUntil.get(host);
        if (until == null) return false;
        if (System.currentTimeMillis() >= until) { hostDownUntil.remove(host); return false; }
        return true;
    }

    private void markHostDown(String host) {
        if (host == null || host.isEmpty()) return;
        int n = hostFails.merge(host, 1, Integer::sum);
        if (n >= HOST_DOWN_AFTER_FAILS) {
            hostFails.remove(host);
            hostDownUntil.put(host, System.currentTimeMillis() + HOST_DOWN_MS);
        }
    }

    private void markHostOk(String host) {
        if (host != null && !host.isEmpty()) { hostFails.remove(host); hostDownUntil.remove(host); }
    }

    private Semaphore gateFor(String host) {
        Semaphore s = hostGate.get(host);
        if (s == null) {
            Semaphore n = new Semaphore(MAX_PER_HOST, true);
            s = hostGate.putIfAbsent(host, n);
            if (s == null) s = n;
        }
        return s;
    }

    /** Immediate "gateway timeout" so the page's <img> fires onerror right away instead of hanging. */
    private WebResourceResponse failFast() {
        Map<String, String> headers = new HashMap<>();
        headers.put("Access-Control-Allow-Origin", "*");
        headers.put("Cache-Control", "no-store");
        return new WebResourceResponse("image/png", null, 504, "Gateway Timeout", headers,
                new java.io.ByteArrayInputStream(new byte[0]));
    }

    public ImageCache(Context context) {
        dir = new File(context.getCacheDir(), "nettr_img");
        //noinspection ResultOfMethodCallIgnored
        dir.mkdirs();
    }

    /** Returns a response for an app image request, or null to let WebView handle it normally. */
    public WebResourceResponse handle(WebResourceRequest request) {
        try {
            if (!"GET".equalsIgnoreCase(request.getMethod())) return null;
            String url = request.getUrl().toString();
            if (!url.startsWith("http")) return null;

            String path = request.getUrl().getPath();
            String lower = path == null ? "" : path.toLowerCase();
            if (lower.endsWith(".gif") || lower.endsWith(".svg") || lower.endsWith(".ico")
                    || lower.contains(".m3u8") || lower.contains(".mp4") || lower.contains(".ts")) {
                return null;
            }

            Map<String, String> h = request.getRequestHeaders();
            String accept = h == null ? null : h.get("Accept");
            boolean looksLikeImage = lower.endsWith(".jpg") || lower.endsWith(".jpeg")
                    || lower.endsWith(".png") || lower.endsWith(".webp")
                    || (accept != null && accept.contains("image/") && !accept.contains("text/html"));
            if (!looksLikeImage) return null;

            String referer = h == null ? null : h.get("Referer");
            // Only images requested by the app page itself (Referer = wow-drama.com) are cached.
            // Anything from a player iframe (video segments are often disguised as .jpg/.png) MUST go
            // straight to Chromium; otherwise each segment is fully downloaded (blocking) and written
            // to disk before playback can use it -> stutter.
            if (referer != null && !referer.contains("wow-drama.com")) return null;

            String key = sha1(url);
            File hit = findCached(key);
            if (hit != null) {
                //noinspection ResultOfMethodCallIgnored
                hit.setLastModified(System.currentTimeMillis()); // mark as recently used
                return respond(hit);
            }

            String host = hostOf(url);
            if (hostIsDown(host)) return failFast();

            Semaphore gate = gateFor(host);
            boolean got = false;
            try {
                got = gate.tryAcquire(20, TimeUnit.SECONDS);
                if (!got) return null; // let WebView load it itself
                if (hostIsDown(host)) return failFast(); // went down while this request was waiting

                // Fast single-pass download with origin or direct referer
                String own = originOf(url);
                String refToUse = !own.isEmpty() ? own + "/" : "";
                File saved = download(url, key, refToUse);
                // Retry with other referers only when the server answered (e.g. hot-link protection);
                // never after a connect/timeout failure.
                if (saved == null && !hostIsDown(host) && referer != null && !referer.isEmpty()) {
                    saved = download(url, key, referer);
                }
                if (saved == null && !hostIsDown(host)) {
                    saved = download(url, key, "");
                }
                if (saved != null) return respond(saved);
                return null; // our download failed: let WebView's own loader try (it has its own network stack/IPv6 fallback)
            } finally {
                if (got) gate.release();
            }
        } catch (Throwable t) {
            return null; // on any problem fall back to WebView's own loader
        }
    }

    private WebResourceResponse respond(File f) throws Exception {
        String name = f.getName();
        String mime = name.endsWith(".png") ? "image/png" : name.endsWith(".webp") ? "image/webp" : "image/jpeg";
        Map<String, String> headers = new HashMap<>();
        headers.put("Access-Control-Allow-Origin", "*");
        headers.put("Cache-Control", "public, max-age=31536000, immutable");
        return new WebResourceResponse(mime, null, 200, "OK", headers, new FileInputStream(f));
    }

    private File findCached(String key) {
        String[] exts = {".webp", ".jpg", ".png"};
        for (String e : exts) {
            File f = new File(dir, key + e);
            if (f.isFile() && f.length() > 0) return f;
        }
        return null;
    }

    private File download(String urlStr, String key, String referer) {
        HttpURLConnection conn = null;
        try {
            conn = CfDns.open(new URL(urlStr));
            conn.setConnectTimeout(8000);
            conn.setReadTimeout(15000);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestProperty("User-Agent", UA);
            conn.setRequestProperty("Accept", "image/webp,image/apng,image/*,*/*;q=0.8");
            if (referer != null && !referer.isEmpty()) conn.setRequestProperty("Referer", referer);
            String ck = android.webkit.CookieManager.getInstance().getCookie(urlStr);
            if (ck != null && !ck.isEmpty()) conn.setRequestProperty("Cookie", ck);
            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) return null;
            String type = conn.getContentType();
            if (type != null && !type.startsWith("image/")) return null;

            byte[] data;
            try (InputStream in = conn.getInputStream()) {
                ByteArrayOutputStream out = new ByteArrayOutputStream(64 * 1024);
                byte[] buf = new byte[16 * 1024];
                int n;
                while ((n = in.read(buf)) > 0) {
                    out.write(buf, 0, n);
                    if (out.size() > MAX_DOWNLOAD) return null;
                }
                data = out.toByteArray();
            }
            if (data.length == 0) return null;

            String ext;
            byte[] toStore;
            // Direct save for reasonably sized images (<= 600KB) to avoid slow Bitmap re-encoding overhead
            if (data.length <= 150 * 1024 && looksLikeImageBytes(data)) {
                toStore = data;
                ext = (type != null && type.contains("png")) ? ".png"
                        : (type != null && type.contains("webp")) ? ".webp" : ".jpg";
            } else {
                BitmapFactory.Options bounds = new BitmapFactory.Options();
                bounds.inJustDecodeBounds = true;
                BitmapFactory.decodeByteArray(data, 0, data.length, bounds);
                if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null; // not a decodable image

                if (bounds.outWidth > MAX_WIDTH) {
                    int sample = 1;
                    while (bounds.outWidth / (sample * 2) >= MAX_WIDTH) sample *= 2;
                    BitmapFactory.Options opt = new BitmapFactory.Options();
                    opt.inSampleSize = sample;
                    Bitmap bmp = BitmapFactory.decodeByteArray(data, 0, data.length, opt);
                    if (bmp == null) return null;
                    if (bmp.getWidth() > MAX_WIDTH) {
                        int h = Math.max(1, Math.round(bmp.getHeight() * (MAX_WIDTH / (float) bmp.getWidth())));
                        Bitmap scaled = Bitmap.createScaledBitmap(bmp, MAX_WIDTH, h, true);
                        if (scaled != bmp) bmp.recycle();
                        bmp = scaled;
                    }
                    ByteArrayOutputStream out = new ByteArrayOutputStream(48 * 1024);
                    if (Build.VERSION.SDK_INT >= 30) {
                        bmp.compress(Bitmap.CompressFormat.WEBP_LOSSY, 80, out);
                        ext = ".webp";
                    } else {
                        bmp.compress(Bitmap.CompressFormat.JPEG, 82, out);
                        ext = ".jpg";
                    }
                    bmp.recycle();
                    toStore = out.toByteArray();
                } else {
                    toStore = data;
                    ext = (type != null && type.contains("png")) ? ".png"
                            : (type != null && type.contains("webp")) ? ".webp" : ".jpg";
                }
            }

            File target = new File(dir, key + ext);
            File tmp = new File(dir, key + ".tmp" + Thread.currentThread().getId());
            try (FileOutputStream fos = new FileOutputStream(tmp)) {
                fos.write(toStore);
            }
            if (!tmp.renameTo(target)) {
                //noinspection ResultOfMethodCallIgnored
                tmp.delete();
                return null;
            }
            trimIfNeeded(toStore.length);
            markHostOk(hostOf(urlStr));
            return target;
        } catch (java.net.SocketTimeoutException | java.net.ConnectException | java.net.UnknownHostException e) {
            markHostDown(hostOf(urlStr));
            return null;
        } catch (Throwable t) {
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static boolean looksLikeImageBytes(byte[] d) {
        if (d.length < 12) return false;
        if ((d[0] & 0xFF) == 0xFF && (d[1] & 0xFF) == 0xD8) return true;                       // JPEG
        if ((d[0] & 0xFF) == 0x89 && d[1] == 'P' && d[2] == 'N' && d[3] == 'G') return true;   // PNG
        return d[0] == 'R' && d[1] == 'I' && d[2] == 'F' && d[3] == 'F'
                && d[8] == 'W' && d[9] == 'E' && d[10] == 'B' && d[11] == 'P';                 // WebP
    }

    /** Delete least-recently-used files when the cache grows past MAX_BYTES. */
    private synchronized void trimIfNeeded(long added) {
        long size = approxSize.get();
        if (size < 0) {
            size = 0;
            File[] all = dir.listFiles();
            if (all != null) for (File f : all) size += f.length();
        }
        size += added;
        if (size > MAX_BYTES) {
            File[] all = dir.listFiles();
            if (all != null) {
                java.util.Arrays.sort(all, (a, b) -> Long.compare(a.lastModified(), b.lastModified()));
                size = 0;
                for (File f : all) size += f.length();
                long target = (long) (MAX_BYTES * 0.8);
                for (File f : all) {
                    if (size <= target) break;
                    long len = f.length();
                    if (f.delete()) size -= len;
                }
            }
        }
        approxSize.set(size);
    }

    /** Wipe the whole image cache (available for clear cache). */
    public void clear() {
        File[] all = dir.listFiles();
        if (all != null) for (File f : all) //noinspection ResultOfMethodCallIgnored
            f.delete();
        approxSize.set(0);
    }

    private static String originOf(String u) {
        try {
            java.net.URI uri = new java.net.URI(u);
            if (uri.getScheme() == null || uri.getHost() == null) return "";
            return uri.getScheme() + "://" + uri.getHost();
        } catch (Exception e) {
            return "";
        }
    }

    private static String sha1(String s) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-1");
        byte[] d = md.digest(s.getBytes("UTF-8"));
        StringBuilder sb = new StringBuilder();
        for (byte b : d) sb.append(String.format("%02x", b));
        return sb.toString();
    }
}
