package com.nettr.wowdrama;

import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.URL;
import java.net.UnknownHostException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;

import okhttp3.Dns;
import okhttp3.HttpUrl;
import okhttp3.OkHttpClient;
import okhttp3.dnsoverhttps.DnsOverHttps;

/**
 * HttpURLConnection factory whose DNS lookups go to Cloudflare (1.1.1.1 / 1.0.0.1, DNS-over-HTTPS) first and only
 * fall back to the phone's own DNS when Cloudflare cannot be reached. Fixes posters/lists that fail on networks
 * whose default DNS blocks or mis-resolves the movie sites. IPv4 only (broken IPv6 routes caused timeouts).
 */
public final class CfDns {
    private CfDns() {}

    private static final long TTL_MS = 10 * 60 * 1000L;

    private static final class Entry {
        final List<InetAddress> addrs;
        final long expires;
        Entry(List<InetAddress> a, long e) { addrs = a; expires = e; }
    }

    private static final Map<String, Entry> CACHE = new ConcurrentHashMap<>();
    private static volatile OkHttpClient factory;

    private static final class CloudflareFirstDns implements Dns {
        private final DnsOverHttps doh;
        CloudflareFirstDns(DnsOverHttps doh) { this.doh = doh; }

        @Override
        public List<InetAddress> lookup(String hostname) throws UnknownHostException {
            Entry e = CACHE.get(hostname);
            if (e != null && e.expires > System.currentTimeMillis()) return e.addrs;
            try {
                List<InetAddress> r = doh.lookup(hostname);
                if (r != null && !r.isEmpty()) {
                    CACHE.put(hostname, new Entry(r, System.currentTimeMillis() + TTL_MS));
                    return r;
                }
            } catch (Exception ignored) {
                // Cloudflare unreachable -> fall through to the system resolver
            }
            if (e != null) return e.addrs; // expired but better than nothing
            return Dns.SYSTEM.lookup(hostname);
        }
    }

    private static OkHttpClient getFactory() {
        OkHttpClient f = factory;
        if (f != null) return f;
        synchronized (CfDns.class) {
            if (factory != null) return factory;
            Dns dns;
            try {
                OkHttpClient bootstrap = new OkHttpClient.Builder()
                        .connectTimeout(4, TimeUnit.SECONDS)
                        .readTimeout(5, TimeUnit.SECONDS)
                        .build();
                List<InetAddress> boot = new ArrayList<>();
                boot.add(InetAddress.getByAddress("one.one.one.one", new byte[]{1, 1, 1, 1}));
                boot.add(InetAddress.getByAddress("one.one.one.one", new byte[]{1, 0, 0, 1}));
                DnsOverHttps doh = new DnsOverHttps.Builder()
                        .client(bootstrap)
                        .url(HttpUrl.get("https://cloudflare-dns.com/dns-query"))
                        .bootstrapDnsHosts(boot)
                        .includeIPv6(false)
                        .build();
                dns = new CloudflareFirstDns(doh);
            } catch (Throwable t) {
                dns = Dns.SYSTEM;
            }
            factory = new OkHttpClient.Builder().dns(dns).build();
            return factory;
        }
    }

    /** Drop-in replacement for (HttpURLConnection) url.openConnection() that uses Cloudflare DNS. */
    public static HttpURLConnection open(URL url) throws IOException {
        try {
            return new CfConn(url, getFactory());
        } catch (Throwable t) {
            return (HttpURLConnection) url.openConnection();
        }
    }
}
