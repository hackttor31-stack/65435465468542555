package com.nettr.wowdrama;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;

import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.ResponseBody;

/** Minimal HttpURLConnection on top of OkHttp (so the app can plug in its own DNS). Request is sent lazily. */
final class CfConn extends HttpURLConnection {
    private final OkHttpClient base;
    private final Map<String, List<String>> reqHeaders = new LinkedHashMap<>();
    private final ByteArrayOutputStream body = new ByteArrayOutputStream();
    private Response resp;

    CfConn(URL url, OkHttpClient base) {
        super(url);
        this.base = base;
    }

    @Override public void connect() { connected = true; }

    @Override public void disconnect() {
        try { if (resp != null) resp.close(); } catch (Throwable ignored) {}
    }

    @Override public boolean usingProxy() { return false; }

    @Override public void setRequestProperty(String key, String value) {
        if (key == null) return;
        List<String> l = new ArrayList<>();
        l.add(value);
        for (String k : new ArrayList<>(reqHeaders.keySet())) if (k.equalsIgnoreCase(key)) reqHeaders.remove(k);
        reqHeaders.put(key, l);
    }

    @Override public void addRequestProperty(String key, String value) {
        if (key == null) return;
        for (Map.Entry<String, List<String>> e : reqHeaders.entrySet()) {
            if (e.getKey().equalsIgnoreCase(key)) { e.getValue().add(value); return; }
        }
        setRequestProperty(key, value);
    }

    @Override public String getRequestProperty(String key) {
        for (Map.Entry<String, List<String>> e : reqHeaders.entrySet()) {
            if (e.getKey().equalsIgnoreCase(key)) return e.getValue().isEmpty() ? null : e.getValue().get(e.getValue().size() - 1);
        }
        return null;
    }

    @Override public OutputStream getOutputStream() {
        doOutput = true;
        return body;
    }

    private void exec() throws IOException {
        if (resp != null) return;
        OkHttpClient c = base.newBuilder()
                .connectTimeout(getConnectTimeout(), TimeUnit.MILLISECONDS)
                .readTimeout(getReadTimeout(), TimeUnit.MILLISECONDS)
                .followRedirects(getInstanceFollowRedirects())
                .followSslRedirects(getInstanceFollowRedirects())
                .build();
        Request.Builder rb = new Request.Builder().url(getURL());
        String ctype = null;
        for (Map.Entry<String, List<String>> e : reqHeaders.entrySet()) {
            for (String v : e.getValue()) rb.addHeader(e.getKey(), v == null ? "" : v);
            if (e.getKey().equalsIgnoreCase("Content-Type") && !e.getValue().isEmpty()) ctype = e.getValue().get(0);
        }
        String m = getRequestMethod();
        byte[] bytes = body.toByteArray();
        RequestBody rbody = null;
        boolean needs = m.equals("POST") || m.equals("PUT") || m.equals("PATCH");
        if (needs || (bytes.length > 0 && !m.equals("GET") && !m.equals("HEAD"))) {
            rbody = RequestBody.create(ctype != null ? MediaType.parse(ctype) : null, bytes);
        }
        rb.method(m, rbody);
        connected = true;
        resp = c.newCall(rb.build()).execute();
    }

    @Override public int getResponseCode() throws IOException { exec(); return resp.code(); }

    @Override public String getResponseMessage() throws IOException { exec(); return resp.message(); }

    @Override public InputStream getInputStream() throws IOException {
        exec();
        if (resp.code() >= 400) throw new IOException("HTTP " + resp.code());
        ResponseBody b = resp.body();
        if (b == null) throw new IOException("empty body");
        return b.byteStream();
    }

    @Override public InputStream getErrorStream() {
        try {
            exec();
            if (resp.code() < 400) return null;
            ResponseBody b = resp.body();
            return b == null ? null : b.byteStream();
        } catch (IOException e) {
            return null;
        }
    }

    @Override public String getHeaderField(String name) {
        try { exec(); } catch (IOException e) { return null; }
        return name == null ? null : resp.header(name);
    }

    @Override public Map<String, List<String>> getHeaderFields() {
        try { exec(); } catch (IOException e) { return new LinkedHashMap<>(); }
        return resp.headers().toMultimap();
    }
}
