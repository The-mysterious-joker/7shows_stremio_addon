// SPDX-License-Identifier: GPL-3.0-or-later
package com.kestrel.core.network

import android.webkit.CookieManager
import com.kestrel.core.preferences.KestrelSystemDeckStore
import com.kestrel.core.preferences.TunnelProtocol
import okhttp3.Authenticator
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.Credentials
import okhttp3.Dns
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.Route
import org.json.JSONObject
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.PasswordAuthentication
import java.net.Proxy
import java.net.ProxySelector
import java.net.Socket
import java.net.SocketAddress
import java.net.URI
import java.net.UnknownHostException
import java.security.KeyStore
import java.security.SecureRandom
import java.security.cert.X509Certificate
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManager
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager

/**
 * Thread-safe CookieJar synchronized with Android WebView's [CookieManager] so
 * Cloudflare clearances (`cf_clearance`), login sessions, and scraping cookies solved
 * in WebView are immediately reused by OkHttp, LNReader, IReader, Legado, and AnymeX.
 */
object KestrelCookieJar : CookieJar {
    private const val FALLBACK_MOBILE_UA =
        "Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"

    @Volatile
    var defaultWebViewUserAgent: String = FALLBACK_MOBILE_UA

    @Volatile
    var globalOverrideUserAgent: String? = null

    private val store = ConcurrentHashMap<String, MutableList<Cookie>>()
    private val hostUserAgents = ConcurrentHashMap<String, String>()

    fun setUserAgentForHost(url: String, userAgent: String) {
        val ua = userAgent.trim()
        if (url.isBlank() || ua.isBlank()) return
        val host = url.toHttpUrlOrNull()?.host?.lowercase() ?: return
        hostUserAgents[host] = ua
        if (host.startsWith("www.") && host.length > 4) {
            hostUserAgents[host.removePrefix("www.")] = ua
        }
    }

    fun getUserAgentForHost(url: String?): String? {
        if (url.isNullOrBlank()) return null
        val host = url.toHttpUrlOrNull()?.host?.lowercase() ?: return null
        hostUserAgents[host]?.let { return it }
        if (host.startsWith("www.") && host.length > 4) {
            hostUserAgents[host.removePrefix("www.")]?.let { return it }
        }
        val parts = host.split('.')
        if (parts.size >= 3) {
            val parent = parts.takeLast(2).joinToString(".")
            hostUserAgents[parent]?.let { return it }
        }
        return null
    }

    fun getEffectiveUserAgent(url: String? = null): String =
        globalOverrideUserAgent?.takeIf { it.isNotBlank() }
            ?: getUserAgentForHost(url)
            ?: defaultWebViewUserAgent

    /**
     * Purges all in-memory OkHttp cookies, cached host User-Agents, and Android WebView CookieManager entries.
     */
    fun clearAllCookies() {
        store.clear()
        hostUserAgents.clear()
        runCatching {
            val cm = CookieManager.getInstance()
            cm.removeAllCookies(null)
            cm.removeSessionCookies(null)
            cm.flush()
        }
    }

    fun syncFromWebView(
        url: String,
        userAgent: String? = null,
        extraCookieHeader: String? = null
    ) {
        if (url.isBlank()) return
        if (!userAgent.isNullOrBlank()) {
            setUserAgentForHost(url, userAgent)
        }
        val cmCookie = runCatching {
            CookieManager.getInstance().getCookie(url)
        }.getOrNull().orEmpty()
        val combined = listOfNotNull(
            cmCookie.takeIf { it.isNotBlank() },
            extraCookieHeader?.takeIf { it.isNotBlank() }
        ).joinToString("; ")
        if (combined.isNotBlank()) {
            importCookieHeader(url, combined)
        }
    }

    private val titleTagRegex = Regex("<title[^>]*>([^<]*)</title>", RegexOption.IGNORE_CASE)

    fun isCloudflareOrWafHtml(html: String): Boolean {
        if (html.isBlank()) return false
        val head = html.take(12_288).lowercase()
        val title = titleTagRegex.find(head)?.groupValues?.getOrNull(1)?.trim().orEmpty()
        val isChallengeTitle =
            title.startsWith("just a moment") ||
                title.startsWith("one moment") ||
                title.startsWith("un instant") ||
                title.startsWith("wait a moment") ||
                title.contains("attention required! | cloudflare") ||
                title.contains("bot verification") ||
                title.contains("checking your browser") ||
                title.contains("ddos-guard") ||
                title.contains("you are being redirected") ||
                title == "access denied" ||
                title == "cloudflare" ||
                title.contains("请求被禁止访问") ||
                title.contains("访问被拒绝") ||
                title.contains("访问受限") ||
                title.contains("安全验证") ||
                title.contains("人机验证") ||
                title.contains("浏览器验证")
        if (isChallengeTitle) return true

        val hasHardCfInterstitial =
            "id=\"challenge-form\"" in head ||
                "id='challenge-form'" in head ||
                "cf-browser-verification" in head ||
                "cf-turnstile" in head ||
                "cdn-cgi/challenge-platform" in head ||
                "__cf_chl_opt" in head ||
                "__cf_chl_tk" in head ||
                "id=\"cf-wrapper\"" in head ||
                "class=\"cf-error-details\"" in head ||
                "checking if the site connection is secure" in head ||
                "enable javascript and cookies to continue" in head ||
                "checking your browser before accessing" in head ||
                "ddos-guard" in head ||
                "__gatekeeper_challenge" in head ||
                "\"challenge_required\"" in head
        if (hasHardCfInterstitial) return true

        val hasJustAMomentHeading =
            "<h1" in head && ("just a moment" in head || "one moment, please" in head || "wait a moment" in head)
        if (hasJustAMomentHeading && ("cloudflare" in head || "ray id" in head)) return true

        if (html.length < 16_384) {
            if ("verify you are human" in head && ("cloudflare" in head || "ray id" in head)) return true
            if ("attention required! | cloudflare" in head) return true
            if ("请求被禁止访问" in head || "访问过于频繁" in head || "安全验证" in head || "人机验证" in head) return true
            if ("challenge_url" in head && "challenge_required" in head) return true
        }
        return false
    }

    override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {
        if (cookies.isEmpty()) return
        val key = url.host.lowercase()
        val existing = store.getOrPut(key) { mutableListOf() }
        synchronized(existing) {
            val now = System.currentTimeMillis()
            existing.removeAll { it.expiresAt < now }
            for (incoming in cookies) {
                existing.removeAll { it.name == incoming.name && it.domain == incoming.domain && it.path == incoming.path }
                if (incoming.expiresAt >= now) {
                    existing.add(incoming)
                }
            }
        }
        runCatching {
            val cm = CookieManager.getInstance()
            val urlStr = url.toString()
            for (cookie in cookies) {
                cm.setCookie(urlStr, cookie.toString())
            }
        }
    }

    fun importCookieHeader(url: String, cookieHeader: String) {
        if (url.isBlank() || cookieHeader.isBlank()) return
        val httpUrl = url.toHttpUrlOrNull() ?: return
        val host = httpUrl.host.lowercase()
        val expiry = System.currentTimeMillis() + TimeUnit.HOURS.toMillis(6)
        val parsed = cookieHeader.split(';')
            .map { it.trim() }
            .filter { '=' in it }
            .mapNotNull { pair ->
                val idx = pair.indexOf('=')
                val name = pair.substring(0, idx).trim()
                val value = pair.substring(idx + 1).trim()
                if (name.isEmpty()) return@mapNotNull null
                runCatching {
                    Cookie.Builder()
                        .name(name)
                        .value(value)
                        .domain(host)
                        .path("/")
                        .expiresAt(expiry)
                        .apply { if (httpUrl.isHttps) secure() }
                        .build()
                }.getOrNull()
            }
        if (parsed.isEmpty()) return
        val hostsToStore = buildList {
            add(host)
            if (host.startsWith("www.") && host.length > 4) {
                add(host.removePrefix("www."))
            }
        }
        for (targetHost in hostsToStore) {
            val existing = store.getOrPut(targetHost) { mutableListOf() }
            synchronized(existing) {
                val now = System.currentTimeMillis()
                existing.removeAll { it.expiresAt < now }
                for (incoming in parsed) {
                    val hostCookie = if (targetHost == host) incoming else runCatching {
                        Cookie.Builder()
                            .name(incoming.name)
                            .value(incoming.value)
                            .domain(targetHost)
                            .path("/")
                            .expiresAt(incoming.expiresAt)
                            .apply { if (httpUrl.isHttps) secure() }
                            .build()
                    }.getOrDefault(incoming)
                    existing.removeAll { it.name == hostCookie.name && it.domain == hostCookie.domain }
                    existing.add(hostCookie)
                }
            }
        }
        runCatching {
            val cm = CookieManager.getInstance()
            for (c in parsed) {
                cm.setCookie(url, "${c.name}=${c.value}; path=/")
            }
        }
    }

    override fun loadForRequest(url: HttpUrl): List<Cookie> {
        val now = System.currentTimeMillis()
        val host = url.host.lowercase()
        val merged = LinkedHashMap<String, Cookie>()

        val webViewHeader = runCatching {
            CookieManager.getInstance().getCookie(url.toString())
        }.getOrNull()
        if (!webViewHeader.isNullOrBlank()) {
            val expiry = now + TimeUnit.HOURS.toMillis(6)
            webViewHeader.split(';').forEach { part ->
                val trimmed = part.trim()
                val idx = trimmed.indexOf('=')
                if (idx <= 0) return@forEach
                val name = trimmed.substring(0, idx).trim()
                val value = trimmed.substring(idx + 1).trim()
                if (name.isEmpty()) return@forEach
                runCatching {
                    Cookie.Builder()
                        .name(name)
                        .value(value)
                        .domain(host)
                        .path("/")
                        .expiresAt(expiry)
                        .build()
                }.getOrNull()?.let { c ->
                    merged[name] = c
                }
            }
        }

        for ((domainKey, list) in store) {
            if (host == domainKey || host.endsWith(".$domainKey")) {
                synchronized(list) {
                    list.removeAll { it.expiresAt < now }
                    for (c in list) {
                        if (c.matches(url)) {
                            merged[c.name] = c
                        }
                    }
                }
            }
        }
        return merged.values.toList()
    }
}

/**
 * Adaptive DNS resolver honoring [KestrelSystemDeckStore] NetShield DoH configuration:
 * - When Encrypted DNS Shield is enabled: queries the selected DoH upstream FIRST (Cloudflare,
 *   Google, Quad9, AdGuard, NextDNS, or Custom), falling back cleanly to secondary DoH or System DNS.
 * - When disabled: uses System DNS immediately with DoH fallback when ISP DNS fails or hijacks.
 */
object KestrelDohDns : Dns {
    private data class CacheEntry(val addresses: List<InetAddress>, val expiresAtMs: Long)

    private const val CACHE_TTL_MS = 5 * 60_000L
    private const val ENDPOINT_COOLDOWN_MS = 2 * 60_000L
    private const val MAX_CACHE_ENTRIES = 512

    private val cache = ConcurrentHashMap<String, CacheEntry>()
    private val endpointCooldownUntil = ConcurrentHashMap<String, Long>()

    private val bootstrapClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .dns(Dns.SYSTEM)
            .connectTimeout(2500, TimeUnit.MILLISECONDS)
            .readTimeout(2500, TimeUnit.MILLISECONDS)
            .callTimeout(3200, TimeUnit.MILLISECONDS)
            .build()
    }

    private val fallbackDohEndpoints = listOf(
        "https://dns.google/resolve",
        "https://1.1.1.1/dns-query"
    )

    private val bootstrapHosts = setOf(
        "1.1.1.1",
        "dns.google",
        "cloudflare-dns.com",
        "dns.quad9.net",
        "dns.adguard-dns.com",
        "dns.nextdns.io"
    )

    fun clearCache() {
        cache.clear()
        endpointCooldownUntil.clear()
    }

    override fun lookup(hostname: String): List<InetAddress> {
        val cleanHost = hostname.trim().lowercase()
        if (cleanHost.isEmpty()) throw UnknownHostException(hostname)

        val netCfg = KestrelSystemDeckStore.current.netShield
        val customDohHost = netCfg.customDohEndpoint.toHttpUrlOrNull()?.host?.lowercase()

        if (cleanHost in bootstrapHosts || cleanHost == customDohHost || isIpLiteral(cleanHost)) {
            return Dns.SYSTEM.lookup(hostname)
        }

        val now = System.currentTimeMillis()
        cache[cleanHost]?.let { entry ->
            if (entry.expiresAtMs > now && entry.addresses.isNotEmpty()) {
                return entry.addresses
            }
        }

        val finalList = if (netCfg.encryptedDnsEnabled) {
            val primaryEndpoint = netCfg.resolveDohEndpoint()
            val orderedEndpoints = (listOf(primaryEndpoint) + fallbackDohEndpoints).distinct()
            val dohFirst = resolveViaDoh(cleanHost, now, orderedEndpoints)
            if (dohFirst.isNotEmpty()) {
                dohFirst
            } else {
                runCatching { Dns.SYSTEM.lookup(hostname) }.getOrDefault(emptyList())
            }
        } else {
            val systemResult = runCatching { Dns.SYSTEM.lookup(hostname) }.getOrNull()
            val validSystem = systemResult?.filterNot {
                it.isLoopbackAddress || it.isAnyLocalAddress || it.hostAddress == "0.0.0.0"
            }.orEmpty()
            when {
                validSystem.isNotEmpty() -> validSystem
                else -> {
                    val dohFallback = resolveViaDoh(cleanHost, now, fallbackDohEndpoints)
                    when {
                        dohFallback.isNotEmpty() -> dohFallback
                        !systemResult.isNullOrEmpty() -> systemResult
                        else -> emptyList()
                    }
                }
            }
        }

        if (finalList.isEmpty()) {
            throw UnknownHostException("Unable to resolve host $hostname via System DNS or DoH")
        }

        if (cache.size > MAX_CACHE_ENTRIES) {
            cache.entries.removeIf { it.value.expiresAtMs <= now }
            if (cache.size > MAX_CACHE_ENTRIES) cache.clear()
        }
        cache[cleanHost] = CacheEntry(finalList, now + CACHE_TTL_MS)
        return finalList
    }

    private fun resolveViaDoh(hostname: String, nowMs: Long, endpoints: List<String>): List<InetAddress> {
        for (endpoint in endpoints) {
            if (endpoint.isBlank()) continue
            val blockedUntil = endpointCooldownUntil[endpoint] ?: 0L
            if (blockedUntil > nowMs) continue
            val resolved = queryEndpoint(endpoint, hostname)
            if (resolved.isNotEmpty()) return resolved
            endpointCooldownUntil[endpoint] = System.currentTimeMillis() + ENDPOINT_COOLDOWN_MS
        }
        return emptyList()
    }

    private fun queryEndpoint(endpoint: String, hostname: String): List<InetAddress> {
        return runCatching {
            val sep = if ('?' in endpoint) "&" else "?"
            val req = Request.Builder()
                .url("$endpoint${sep}name=$hostname&type=A")
                .header("Accept", "application/dns-json")
                .get()
                .build()
            bootstrapClient.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) return emptyList()
                val body = resp.body?.string() ?: return emptyList()
                val json = JSONObject(body)
                val answers = json.optJSONArray("Answer") ?: return emptyList()
                val out = mutableListOf<InetAddress>()
                for (i in 0 until answers.length()) {
                    val ans = answers.optJSONObject(i) ?: continue
                    if (ans.optInt("type") == 1) {
                        val ip = ans.optString("data").trim()
                        if (ip.isNotBlank() && ip != "0.0.0.0" && ip != "127.0.0.1") {
                            runCatching { InetAddress.getByName(ip) }.getOrNull()?.let(out::add)
                        }
                    }
                }
                out
            }
        }.getOrDefault(emptyList())
    }

    private fun isIpLiteral(host: String): Boolean {
        return host.all { it.isDigit() || it == '.' } || host.contains(':')
    }
}

/**
 * Live runtime controller connecting [KestrelSystemDeckStore.current.netShield] directly to
 * OkHttp's User-Agent interceptor, dynamic HTTP/SOCKS5 proxy selector, proxy authenticator,
 * and dynamic Strict TLS Guard without needing an app restart.
 */
object KestrelNetShieldRuntime {

    private val systemTrustManager: X509TrustManager by lazy {
        val factory = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
        factory.init(null as KeyStore?)
        factory.trustManagers.filterIsInstance<X509TrustManager>().first()
    }

    private val dynamicTrustManager: X509TrustManager = object : X509TrustManager {
        override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) {
            if (KestrelSystemDeckStore.current.netShield.strictTlsGuard) {
                systemTrustManager.checkClientTrusted(chain, authType)
            }
        }

        override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
            if (KestrelSystemDeckStore.current.netShield.strictTlsGuard) {
                systemTrustManager.checkServerTrusted(chain, authType)
            }
        }

        override fun getAcceptedIssuers(): Array<X509Certificate> = systemTrustManager.acceptedIssuers
    }

    private val dynamicHostnameVerifier = HostnameVerifier { hostname, session ->
        if (KestrelSystemDeckStore.current.netShield.strictTlsGuard) {
            HttpsURLConnection.getDefaultHostnameVerifier().verify(hostname, session)
        } else {
            true
        }
    }

    private val dynamicProxySelector = object : ProxySelector() {
        override fun select(uri: URI?): List<Proxy> {
            val cfg = KestrelSystemDeckStore.current.netShield
            if (!cfg.isTunnelActive()) return listOf(Proxy.NO_PROXY)
            val host = cfg.tunnelHost.trim()
            val port = cfg.tunnelPort.coerceIn(1, 65535)
            val type = when (cfg.tunnelProtocol) {
                TunnelProtocol.HTTP -> Proxy.Type.HTTP
                TunnelProtocol.SOCKS5 -> Proxy.Type.SOCKS
            }
            return listOf(Proxy(type, InetSocketAddress.createUnresolved(host, port)))
        }

        override fun connectFailed(uri: URI?, sa: SocketAddress?, ioe: IOException?) {
            // Surface errors naturally to caller; never silently hang.
        }
    }

    private val dynamicProxyAuthenticator = object : Authenticator {
        override fun authenticate(route: Route?, response: Response): Request? {
            val cfg = KestrelSystemDeckStore.current.netShield
            if (!cfg.isTunnelActive() || cfg.tunnelUsername.isBlank()) return null
            if (response.request.header("Proxy-Authorization") != null) return null
            val credential = Credentials.basic(cfg.tunnelUsername, cfg.tunnelPassword)
            return response.request.newBuilder()
                .header("Proxy-Authorization", credential)
                .build()
        }
    }

    private val userAgentInterceptor = Interceptor { chain ->
        val req = chain.request()
        val overrideUa = KestrelSystemDeckStore.current.netShield.resolveOverrideUserAgent()
        val updated = if (!overrideUa.isNullOrBlank()) {
            req.newBuilder().header("User-Agent", overrideUa).build()
        } else {
            req
        }
        chain.proceed(updated)
    }

    /**
     * Installs all live NetShield hooks onto the shared OkHttpClient.Builder.
     */
    fun applyNetShield(builder: OkHttpClient.Builder): OkHttpClient.Builder {
        builder
            .addInterceptor(userAgentInterceptor)
            .proxySelector(dynamicProxySelector)
            .proxyAuthenticator(dynamicProxyAuthenticator)

        runCatching {
            val sslContext = SSLContext.getInstance("TLS")
            sslContext.init(null, arrayOf<TrustManager>(dynamicTrustManager), SecureRandom())
            builder.sslSocketFactory(sslContext.socketFactory, dynamicTrustManager)
            builder.hostnameVerifier(dynamicHostnameVerifier)
        }
        return builder
    }

    /**
     * Synchronizes global runtime singletons (DoH cache, SOCKS5 JVM Authenticator, UA override)
     * immediately after any NetShield setting changes.
     */
    fun syncFromStore() {
        val cfg = KestrelSystemDeckStore.current.netShield
        KestrelCookieJar.globalOverrideUserAgent = cfg.resolveOverrideUserAgent()
        KestrelDohDns.clearCache()

        if (cfg.isTunnelActive() && cfg.tunnelUsername.isNotBlank()) {
            java.net.Authenticator.setDefault(
                object : java.net.Authenticator() {
                    override fun getPasswordAuthentication(): PasswordAuthentication {
                        return PasswordAuthentication(
                            cfg.tunnelUsername,
                            cfg.tunnelPassword.toCharArray()
                        )
                    }
                }
            )
        } else {
            java.net.Authenticator.setDefault(null)
        }
    }

    /**
     * Performs a real TCP handshake against [host]:[port] and returns elapsed latency in milliseconds.
     */
    fun probeProxyLatency(host: String, port: Int, timeoutMs: Int = 3500): Result<Long> = runCatching {
        val startNs = System.nanoTime()
        Socket().use { socket ->
            socket.connect(InetSocketAddress(host.trim(), port.coerceIn(1, 65535)), timeoutMs)
        }
        ((System.nanoTime() - startNs) / 1_000_000L).coerceAtLeast(1L)
    }
}
