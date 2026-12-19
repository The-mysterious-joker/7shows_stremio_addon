// SPDX-License-Identifier: GPL-3.0-or-later
package com.kestrel.pluginhost.mangafire

import android.annotation.SuppressLint
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import com.hikari.app.HikariApp
import com.kestrel.core.network.KestrelCookieJar
import com.kestrel.domain.model.MangaCatalogPage
import com.kestrel.domain.model.MangaChapter
import com.kestrel.domain.model.MangaDetails
import com.kestrel.domain.model.MangaPage
import com.kestrel.domain.model.MangaSummary
import com.kestrel.domain.provider.MangaSourceProvider
import com.lagradost.cloudstream3.CommonActivity
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import org.json.JSONArray
import org.json.JSONObject
import org.jsoup.Jsoup
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.zip.Inflater
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * Self-healing native MangaFire API v2 provider.
 *
 * MangaFire retired `/api/titles` and rotates VM-obfuscated HMAC (`vrf`) and AES-GCM (`x-enc: 1`)
 * keys inside its `polyfill-*.js` module. Rather than hardcoding static keys that expire, this
 * provider hooks `SubtleCrypto.prototype.importKey` inside a headless Chromium WebView to extract
 * the live `{ prefix, sign, data }` keys at runtime, caches them across all MangaFire language
 * sources, and automatically refreshes and retries on `403` `key_retired` / `invalid_token` /
 * `missing_token` responses.
 */
class MangaFireV2Provider(
    private val delegate: MangaSourceProvider,
    baseClient: OkHttpClient,
    private val appContext: Context? = null
) : MangaSourceProvider {

    override val extensionId: String get() = delegate.extensionId
    override val sourceId: String get() = delegate.sourceId
    override val name: String get() = delegate.name.ifBlank { "MangaFire" }
    override val lang: String get() = delegate.lang.ifBlank { "en" }
    override val baseUrl: String
        get() = delegate.baseUrl.trimEnd('/').takeIf {
            it.startsWith("http://", true) || it.startsWith("https://", true)
        } ?: DEFAULT_BASE_URL
    override val supportsLatest: Boolean = true

    private val client: OkHttpClient by lazy {
        baseClient.newBuilder()
            .cookieJar(KestrelCookieJar)
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(15, TimeUnit.SECONDS)
            .writeTimeout(10, TimeUnit.SECONDS)
            .callTimeout(20, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .followRedirects(true)
            .followSslRedirects(true)
            .build()
    }

    private val langCode: String
        get() = when (lang.trim().lowercase(Locale.US)) {
            "es-419", "es-la" -> "es-la"
            "pt-br" -> "pt-br"
            "all", "multi", "" -> "en"
            else -> lang.trim().lowercase(Locale.US)
        }

    private fun imageHeaders(): Map<String, String> = mapOf(
        "User-Agent" to KestrelCookieJar.getEffectiveUserAgent(baseUrl),
        "Referer" to "${baseUrl.trimEnd('/')}/"
    )

    override suspend fun getPopular(page: Int): Result<MangaCatalogPage> = withContext(Dispatchers.IO) {
        runCatching {
            val cacheKey = "pop:$sourceId:$langCode:$page"
            getCachedCatalog(cacheKey)?.let { return@runCatching it }
            val url = "${baseUrl.trimEnd('/')}/api/v2/titles".toHttpUrl().newBuilder()
                .addQueryParameter("order[views_30d]", "desc")
                .addQueryParameter("languages[]", langCode)
                .addQueryParameter("page", page.coerceAtLeast(1).toString())
                .addQueryParameter("limit", "50")
                .build()
            val body = executeSignedGet(url)
            parseMangaList(body).also { putCachedCatalog(cacheKey, it) }
        }
    }

    override suspend fun getLatest(page: Int): Result<MangaCatalogPage> = withContext(Dispatchers.IO) {
        runCatching {
            val cacheKey = "lat:$sourceId:$langCode:$page"
            getCachedCatalog(cacheKey)?.let { return@runCatching it }
            val url = "${baseUrl.trimEnd('/')}/api/v2/titles".toHttpUrl().newBuilder()
                .addQueryParameter("order[chapter_updated_at]", "desc")
                .addQueryParameter("languages[]", langCode)
                .addQueryParameter("page", page.coerceAtLeast(1).toString())
                .addQueryParameter("limit", "50")
                .build()
            val body = executeSignedGet(url)
            parseMangaList(body).also { putCachedCatalog(cacheKey, it) }
        }
    }

    override suspend fun search(query: String, page: Int): Result<MangaCatalogPage> = withContext(Dispatchers.IO) {
        runCatching {
            val trimmed = query.trim()
            val cacheKey = "search:$sourceId:$langCode:$page:${trimmed.lowercase(Locale.US)}"
            getCachedCatalog(cacheKey)?.let { return@runCatching it }
            val url = "${baseUrl.trimEnd('/')}/api/v2/titles".toHttpUrl().newBuilder().apply {
                if (trimmed.isNotBlank()) addQueryParameter("keyword", trimmed)
                addQueryParameter("languages[]", langCode)
                addQueryParameter("page", page.coerceAtLeast(1).toString())
                addQueryParameter("limit", "50")
            }.build()
            val body = executeSignedGet(url)
            parseMangaList(body).also { putCachedCatalog(cacheKey, it) }
        }
    }

    override suspend fun getDetails(manga: MangaSummary): Result<MangaDetails> = withContext(Dispatchers.IO) {
        runCatching {
            val hid = extractHid(manga.url)
            require(hid.isNotBlank()) { "Invalid MangaFire title URL: ${manga.url}" }
            val detailKey = "$sourceId:$langCode:$hid"
            getCachedDetails(detailKey)?.let { cached ->
                return@runCatching cached.copy(
                    summary = cached.summary.copy(
                        coverHeaders = cached.summary.coverHeaders.ifEmpty { imageHeaders() }
                    )
                )
            }
            val detailsUrl = "${baseUrl.trimEnd('/')}/api/v2/titles/$hid".toHttpUrl()
            val (detailJson, chapters) = coroutineScope {
                val detailJob = async { executeSignedGet(detailsUrl) }
                val chapterJob = async { runCatching { fetchChapters(hid) }.getOrDefault(emptyList()) }
                detailJob.await() to chapterJob.await()
            }
            val parsed = parseMangaDetails(detailJson, manga, chapters)
            putCachedDetails(detailKey, parsed)
            parsed
        }
    }

    override suspend fun getChapters(manga: MangaSummary): Result<List<MangaChapter>> = withContext(Dispatchers.IO) {
        runCatching {
            val hid = extractHid(manga.url)
            require(hid.isNotBlank()) { "Invalid MangaFire title URL: ${manga.url}" }
            fetchChapters(hid)
        }
    }

    override suspend fun getPages(chapter: MangaChapter): Result<List<MangaPage>> = withContext(Dispatchers.IO) {
        runCatching {
            val rawUrl = chapter.url.trim()
            if (rawUrl.isBlank() || rawUrl.startsWith("/")) {
                throw IllegalStateException("Refresh Chapter List")
            }
            val endpoint = if (rawUrl.startsWith(VOLUME_PREFIX)) {
                "volumes/${rawUrl.removePrefix(VOLUME_PREFIX)}"
            } else {
                "chapters/$rawUrl"
            }
            val url = "${baseUrl.trimEnd('/')}/api/v2/$endpoint".toHttpUrl()
            val body = executeSignedGet(url)
            val root = JSONObject(body)
            val data = root.optJSONObject("data") ?: throw IllegalStateException("Refresh Chapter List")
            val pagesObj = data.optJSONObject("pages") ?: throw IllegalStateException("Refresh Chapter List")
            val items = pagesObj.optJSONArray("items") ?: JSONArray()
            val hdrs = imageHeaders()
            val pages = ArrayList<MangaPage>(items.length())
            for (i in 0 until items.length()) {
                val item = items.optJSONObject(i) ?: continue
                val imgUrl = item.optString("url").trim()
                if (imgUrl.isBlank()) continue
                pages.add(MangaPage(index = pages.size, imageUrl = resolveMediaUrl(imgUrl), headers = hdrs))
            }
            if (pages.isEmpty()) {
                throw IllegalStateException("No pages returned for ${chapter.name}")
            }
            pages
        }
    }

    private suspend fun fetchChapters(hid: String): List<MangaChapter> {
        val chapters = fetchAllChapterPages("${baseUrl.trimEnd('/')}/api/v2/titles/$hid/chapters") { arr ->
            parseChaptersArray(arr)
        }
        if (chapters.isNotEmpty()) return chapters
        return fetchAllChapterPages("${baseUrl.trimEnd('/')}/api/v2/titles/$hid/volumes") { arr ->
            parseVolumesArray(arr)
        }
    }

    private suspend fun fetchAllChapterPages(
        endpoint: String,
        parseItems: (JSONArray) -> List<MangaChapter>
    ): List<MangaChapter> = coroutineScope {
        fun pageUrl(page: Int): HttpUrl = endpoint.toHttpUrl().newBuilder()
            .addQueryParameter("language", langCode)
            .addQueryParameter("order", "desc")
            .addQueryParameter("page", page.toString())
            .addQueryParameter("limit", "200")
            .addQueryParameter("with_total", "1")
            .build()

        val firstJson = JSONObject(executeSignedGet(pageUrl(1)))
        val firstItems = firstJson.optJSONArray("data")?.let(parseItems).orEmpty()
        val lastPage = firstJson.optJSONObject("meta")?.optInt("last_page", 1)?.coerceIn(1, 20) ?: 1
        if (lastPage <= 1) return@coroutineScope firstItems

        val semaphore = Semaphore(3)
        val rest = (2..lastPage).map { p ->
            async {
                semaphore.withPermit {
                    val pageJson = JSONObject(executeSignedGet(pageUrl(p)))
                    pageJson.optJSONArray("data")?.let(parseItems).orEmpty()
                }
            }
        }.awaitAll().flatten()

        firstItems + rest
    }

    private fun parseChaptersArray(arr: JSONArray): List<MangaChapter> {
        val out = ArrayList<MangaChapter>(arr.length())
        for (i in 0 until arr.length()) {
            val obj = arr.optJSONObject(i) ?: continue
            val id = obj.optString("id").trim()
            if (id.isBlank()) continue
            val number = obj.optDouble("number", 0.0).toFloat()
            val numberText = formatChapterNumber(number)
            val title = obj.optString("name").trim()
            val displayName = if (title.isBlank()) "Ch. $numberText" else "Ch. $numberText - $title"
            val createdAt = obj.optLong("created_at", 0L).let { if (it > 0L && it < 10_000_000_000L) it * 1000L else it }
            val scanlator = obj.optString("type").trim().ifBlank { null }
            out.add(
                MangaChapter(
                    id = "$sourceId:$id",
                    name = displayName,
                    url = id,
                    chapterNumber = number,
                    scanlator = scanlator,
                    dateUploadEpochMs = createdAt
                )
            )
        }
        return out
    }

    private fun parseVolumesArray(arr: JSONArray): List<MangaChapter> {
        val out = ArrayList<MangaChapter>(arr.length())
        for (i in 0 until arr.length()) {
            val obj = arr.optJSONObject(i) ?: continue
            val id = obj.optString("id").trim()
            if (id.isBlank()) continue
            val number = obj.optDouble("number", 0.0).toFloat()
            val numberText = formatChapterNumber(number)
            val title = obj.optString("name").trim()
            val displayName = if (title.isBlank()) "Vol. $numberText" else "Vol. $numberText - $title"
            out.add(
                MangaChapter(
                    id = "$sourceId:${VOLUME_PREFIX}$id",
                    name = displayName,
                    url = VOLUME_PREFIX + id,
                    chapterNumber = number
                )
            )
        }
        return out
    }

    private fun parseMangaList(body: String): MangaCatalogPage {
        val root = JSONObject(body)
        val arr = root.optJSONArray("data") ?: JSONArray()
        val hdrs = imageHeaders()
        val items = ArrayList<MangaSummary>(arr.length())
        for (i in 0 until arr.length()) {
            val obj = arr.optJSONObject(i) ?: continue
            val id = obj.optString("id").trim()
            val title = obj.optString("title").trim()
            if (id.isBlank() || title.isBlank()) continue
            val slug = obj.optString("slug").trim().takeIf { it.isNotBlank() && it != "null" }
            val url = if (slug != null) "/title/$id-$slug" else "/title/$id"
            val poster = obj.optJSONObject("poster")
            val cover = pickPoster(poster)?.let(::resolveMediaUrl)
            items.add(
                MangaSummary(
                    id = "$sourceId:$url",
                    extensionId = extensionId,
                    sourceId = sourceId,
                    sourceName = name,
                    title = title,
                    url = url,
                    coverUrl = cover,
                    coverHeaders = hdrs
                )
            )
        }
        val hasMore = root.optJSONObject("meta")?.optBoolean("has_more", false) ?: false
        return MangaCatalogPage(items = items, hasNextPage = hasMore)
    }

    private fun parseMangaDetails(
        body: String,
        fallback: MangaSummary,
        chapters: List<MangaChapter>
    ): MangaDetails {
        val data = JSONObject(body).optJSONObject("data")
            ?: return MangaDetails(summary = fallback, chapters = chapters)
        val id = data.optString("id").trim().ifBlank { extractHid(fallback.url) }
        val slug = data.optString("slug").trim().takeIf { it.isNotBlank() && it != "null" }
        val url = if (id.isNotBlank()) {
            if (slug != null) "/title/$id-$slug" else "/title/$id"
        } else {
            fallback.url
        }
        val title = data.optString("title").trim().ifBlank { fallback.title }.ifBlank { "Untitled" }
        val cover = pickPoster(data.optJSONObject("poster"))?.let(::resolveMediaUrl) ?: fallback.coverUrl
        val authors = joinNames(data.optJSONArray("authors"))
        val artists = joinNames(data.optJSONArray("artists"))
        val status = when (data.optString("status").trim().lowercase(Locale.US)) {
            "releasing" -> "Ongoing"
            "finished" -> "Completed"
            "on_hiatus" -> "On Hiatus"
            "discontinued" -> "Cancelled"
            else -> fallback.status
        }
        val ratingObj = data.optJSONObject("rating")
        val rating = ratingObj?.takeIf { it.optInt("count", 0) > 0 }?.optDouble("average", 0.0)
            ?.takeIf { it > 0.0 }
        val synopsisHtml = data.optString("synopsis_html").trim().takeIf { it.isNotBlank() && it != "null" }
        val synopsisText = synopsisHtml?.let { Jsoup.parseBodyFragment(it).text().trim() }
            ?.ifBlank { null }
            ?: fallback.description
        val genres = buildList {
            data.optString("type").trim().takeIf { it.isNotBlank() && it != "null" }?.let { t ->
                add(t.replaceFirstChar { it.uppercaseChar() })
            }
            addAll(listNames(data.optJSONArray("genres")))
            addAll(listNames(data.optJSONArray("demographics")))
            addAll(listNames(data.optJSONArray("themes")))
        }.distinct()

        return MangaDetails(
            summary = fallback.copy(
                id = "$sourceId:$url",
                sourceName = name,
                title = title,
                url = url,
                coverUrl = cover,
                coverHeaders = imageHeaders(),
                author = authors ?: fallback.author,
                status = status,
                description = synopsisText,
                rating = rating ?: fallback.rating
            ),
            artist = artists,
            description = synopsisText,
            genres = genres,
            chapters = chapters
        )
    }

    private suspend fun executeSignedGet(url: HttpUrl): String {
        var keys = getOrLoadSiteKeys(forceRefresh = false)
        var tries = 0
        while (true) {
            val request = signRequest(url, keys)
            val response = client.newCall(request).execute()
            response.use { resp ->
                if (resp.isSuccessful) {
                    return decodeResponseBody(resp, keys.dataBytes)
                }
                val errBody = runCatching { resp.peekBody(4096L).string() }.getOrDefault("")
                if (resp.code == 403 && isKeyOrTokenError(errBody) && tries < MAX_KEY_RETRIES) {
                    tries++
                    invalidateKeys(keys)
                    keys = getOrLoadSiteKeys(forceRefresh = true)
                    return@use
                }
                if (resp.code == 403 && errBody.contains("captcha_required", ignoreCase = true)) {
                    throw IOException("MangaFire requested captcha verification. Open MangaFire in WebView once to solve it, then retry.")
                }
                if (resp.code == 403 && isKeyOrTokenError(errBody)) {
                    throw IOException("MangaFire API token was rejected (HTTP 403). Please retry in a moment.")
                }
                throw IOException("MangaFire HTTP ${resp.code}")
            }
        }
    }

    private fun signRequest(url: HttpUrl, keys: SiteKeys): Request {
        val period = (System.currentTimeMillis() / 1000L / 600L).toString(36)
        val query = url.encodedQuery
        val target = url.encodedPath + if (!query.isNullOrEmpty()) "?$query" else ""
        val mac = hmacSha256(keys.signBytes, "$period\n$target".toByteArray(Charsets.UTF_8))
        val sig = Base64.encodeToString(mac, Base64.URL_SAFE or Base64.NO_WRAP).take(16)
        val vrf = "${keys.prefix}.$period.$sig"
        val signedUrl = url.newBuilder().addQueryParameter("vrf", vrf).build()
        return Request.Builder()
            .url(signedUrl)
            .header("Accept", "application/json")
            .header("Referer", "${baseUrl.trimEnd('/')}/")
            .header("X-Requested-With", "XMLHttpRequest")
            .header("User-Agent", KestrelCookieJar.getEffectiveUserAgent(baseUrl))
            .get()
            .build()
    }

    private fun decodeResponseBody(response: Response, dataKey: ByteArray): String {
        if (response.header("x-enc") != "1") {
            return response.body?.string().orEmpty()
        }
        val body = response.body?.bytes() ?: return ""
        if (body.size <= GCM_IV_SIZE) {
            throw IOException("MangaFire returned truncated encrypted payload")
        }
        val iv = body.copyOfRange(0, GCM_IV_SIZE)
        val cipherBytes = body.copyOfRange(GCM_IV_SIZE, body.size)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(dataKey, "AES"), GCMParameterSpec(128, iv))
        val deflated = cipher.doFinal(cipherBytes)
        return inflateRaw(deflated)
    }

    private fun inflateRaw(input: ByteArray): String {
        val inflater = Inflater(true)
        return try {
            inflater.setInput(input)
            val buffer = ByteArray(8192)
            val out = ByteArrayOutputStream(input.size * 2)
            while (!inflater.finished()) {
                val count = inflater.inflate(buffer)
                if (count > 0) {
                    out.write(buffer, 0, count)
                } else if (inflater.needsInput() || inflater.needsDictionary()) {
                    break
                }
            }
            out.toString(Charsets.UTF_8.name())
        } finally {
            inflater.end()
        }
    }

    private suspend fun getOrLoadSiteKeys(forceRefresh: Boolean): SiteKeys {
        if (!forceRefresh) {
            cachedKeys?.let { return it }
        }
        return keyMutex.withLock {
            if (!forceRefresh) {
                cachedKeys?.let { return@withLock it }
            }
            val loaded = fetchSiteKeys()
            cachedKeys = loaded
            loaded
        }
    }

    private fun invalidateKeys(stale: SiteKeys) {
        synchronized(Companion) {
            if (cachedKeys === stale) {
                cachedKeys = null
            }
        }
    }

    private suspend fun fetchSiteKeys(): SiteKeys {
        val origin = baseUrl.trimEnd('/')
        val homeHtml = client.newCall(
            Request.Builder()
                .url("$origin/")
                .header("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
                .header("User-Agent", KestrelCookieJar.getEffectiveUserAgent(origin))
                .get()
                .build()
        ).execute().use { resp ->
            if (!resp.isSuccessful) {
                throw IOException("Failed to fetch MangaFire homepage (HTTP ${resp.code})")
            }
            resp.body?.string().orEmpty()
        }
        val scriptUrl = POLYFILL_SCRIPT_REGEX.find(homeHtml)?.value
            ?: throw IOException("MangaFire security script not found on homepage")
        val ctx = resolveWebViewContext()
            ?: throw IOException("WebView unavailable to load MangaFire security keys")
        val extracted = withTimeoutOrNull(KEY_WEBVIEW_TIMEOUT_MS) {
            extractKeysViaWebView(ctx, origin, scriptUrl)
        } ?: throw IOException("Timed out extracting MangaFire API keys")
        return extracted
    }

    @SuppressLint("SetJavaScriptEnabled")
    private suspend fun extractKeysViaWebView(
        context: Context,
        origin: String,
        scriptUrl: String
    ): SiteKeys = withContext(Dispatchers.Main) {
        val deferred = CompletableDeferred<SiteKeys>()
        val mainHandler = Handler(Looper.getMainLooper())
        var webView: WebView? = null
        var destroyed = false
        try {
            val cm = runCatching { CookieManager.getInstance() }.getOrNull()
            runCatching { cm?.setAcceptCookie(true) }
            val bridge = object {
                @JavascriptInterface
                fun onKeys(payload: String) {
                    if (destroyed || deferred.isCompleted) return
                    runCatching {
                        val json = JSONObject(payload)
                        val prefix = json.optString("prefix").trim()
                        val signHex = json.optString("sign").trim()
                        val dataHex = json.optString("data").trim()
                        if (prefix.isNotBlank() && signHex.length >= 32 && dataHex.length >= 32) {
                            val keys = SiteKeys(
                                prefix = prefix,
                                signBytes = hexToBytes(signHex),
                                dataBytes = hexToBytes(dataHex)
                            )
                            deferred.complete(keys)
                        } else {
                            deferred.completeExceptionally(
                                IOException("Incomplete MangaFire keys extracted")
                            )
                        }
                    }.onFailure { err ->
                        deferred.completeExceptionally(err)
                    }
                }

                @JavascriptInterface
                fun onError(message: String) {
                    if (!destroyed && !deferred.isCompleted) {
                        deferred.completeExceptionally(
                            IOException("MangaFire key loader error: $message")
                        )
                    }
                }
            }
            webView = WebView(context).apply {
                settings.javaScriptEnabled = true
                settings.domStorageEnabled = true
                settings.loadsImagesAutomatically = false
                settings.blockNetworkImage = true
                settings.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
                runCatching {
                    val realUa = settings.userAgentString
                    if (!realUa.isNullOrBlank()) {
                        KestrelCookieJar.defaultWebViewUserAgent = realUa
                    }
                }
                addJavascriptInterface(bridge, "KestrelMFBridge")
                webViewClient = object : WebViewClient() {
                    override fun shouldInterceptRequest(
                        view: WebView?,
                        request: WebResourceRequest?
                    ): WebResourceResponse? {
                        val u = request?.url?.toString().orEmpty()
                        if (request?.isForMainFrame != true && BLOCKED_SUBRESOURCE_REGEX.containsMatchIn(u)) {
                            return WebResourceResponse(
                                "text/plain",
                                "utf-8",
                                204,
                                "No Content",
                                emptyMap(),
                                ByteArrayInputStream(ByteArray(0))
                            )
                        }
                        return super.shouldInterceptRequest(view, request)
                    }
                }
            }
            val html = buildKeysExtractionHtml(scriptUrl)
            webView.loadDataWithBaseURL("$origin/", html, "text/html", "UTF-8", null)
            deferred.await()
        } finally {
            destroyed = true
            mainHandler.removeCallbacksAndMessages(null)
            runCatching {
                webView?.removeJavascriptInterface("KestrelMFBridge")
                webView?.stopLoading()
                webView?.destroy()
            }
        }
    }

    private fun buildKeysExtractionHtml(scriptUrl: String): String {
        val safeUrl = JSONObject.quote(scriptUrl)
        return """
            <!doctype html>
            <html>
            <head><meta charset="utf-8"></head>
            <body>
            <script type="module">
              (async () => {
                try {
                  const keys = {};
                  const origImportKey = SubtleCrypto.prototype.importKey;
                  SubtleCrypto.prototype.importKey = function(format, key, algorithm) {
                    try {
                      const algoName = (algorithm && algorithm.name) ? algorithm.name : String(algorithm);
                      const bytes = ArrayBuffer.isView(key)
                        ? new Uint8Array(key.buffer, key.byteOffset, key.byteLength)
                        : new Uint8Array(key);
                      if (bytes.length > 0) {
                        keys[algoName] = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
                      }
                    } catch (_) {}
                    return origImportKey.apply(this, arguments);
                  };
                  const site = await import($safeUrl);
                  const candidates = Object.values(site).filter((v) => typeof v === 'function' && v.length === 2);
                  let prefix = '';
                  for (const fn of candidates) {
                    try {
                      const res = await fn({ url: location.origin + '/api/v2/me' }, (cfg) => cfg.url);
                      const outUrl = res && typeof res.url === 'string' ? res.url : '';
                      const vrf = outUrl ? new URL(outUrl, location.origin).searchParams.get('vrf') : null;
                      if (vrf && vrf.includes('.')) {
                        prefix = vrf.split('.')[0];
                        break;
                      }
                    } catch (_) {}
                  }
                  if (prefix && keys['HMAC'] && keys['AES-GCM']) {
                    window.KestrelMFBridge.onKeys(JSON.stringify({
                      prefix,
                      sign: keys['HMAC'],
                      data: keys['AES-GCM']
                    }));
                  } else {
                    window.KestrelMFBridge.onError(
                      'Missing keys (prefix=' + prefix + ', hmac=' + !!keys['HMAC'] + ', aes=' + !!keys['AES-GCM'] + ')'
                    );
                  }
                } catch (err) {
                  window.KestrelMFBridge.onError(String(err && err.message ? err.message : err));
                }
              })();
            </script>
            </body>
            </html>
        """.trimIndent()
    }

    private fun resolveWebViewContext(): Context? {
        val activity = CommonActivity.activity ?: HikariApp.mainActivity
        if (activity != null && !activity.isFinishing && !activity.isDestroyed) {
            return activity
        }
        return appContext?.applicationContext
            ?: runCatching { HikariApp.instance.applicationContext }.getOrNull()
    }

    private fun resolveMediaUrl(raw: String): String {
        val trimmed = raw.trim()
        return when {
            trimmed.startsWith("http://", true) || trimmed.startsWith("https://", true) -> trimmed
            trimmed.startsWith("//") -> "https:$trimmed"
            trimmed.startsWith("/") -> "${baseUrl.trimEnd('/')}$trimmed"
            else -> "${baseUrl.trimEnd('/')}/$trimmed"
        }
    }

    private fun pickPoster(poster: JSONObject?): String? {
        if (poster == null) return null
        return listOf("large", "medium", "small")
            .map { poster.optString(it).trim() }
            .firstOrNull { it.isNotBlank() && it != "null" }
    }

    private fun listNames(arr: JSONArray?): List<String> {
        if (arr == null) return emptyList()
        val out = ArrayList<String>(arr.length())
        for (i in 0 until arr.length()) {
            val name = arr.optJSONObject(i)?.optString("name")?.trim().orEmpty()
            if (name.isNotBlank() && name != "null") out.add(name)
        }
        return out
    }

    private fun joinNames(arr: JSONArray?): String? =
        listNames(arr).takeIf { it.isNotEmpty() }?.joinToString(", ")

    private fun extractHid(url: String): String {
        val clean = url.substringBefore('?').substringBefore('#').trimEnd('/')
        val lastPart = clean.substringAfterLast('/')
        return when {
            '.' in lastPart -> lastPart.substringAfterLast('.')
            '-' in lastPart -> lastPart.substringBefore('-')
            else -> lastPart
        }.trim()
    }

    private fun formatChapterNumber(number: Float): String {
        val text = number.toString()
        return if (text.endsWith(".0")) text.removeSuffix(".0") else text
    }

    private fun isKeyOrTokenError(body: String): Boolean {
        val lower = body.lowercase(Locale.US)
        return "key_retired" in lower || "invalid_token" in lower || "missing_token" in lower
    }

    private fun hmacSha256(key: ByteArray, data: ByteArray): ByteArray {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(key, "HmacSHA256"))
        return mac.doFinal(data)
    }

    private fun hexToBytes(hex: String): ByteArray {
        val clean = hex.trim()
        val out = ByteArray(clean.length / 2)
        var i = 0
        while (i + 1 < clean.length) {
            out[i / 2] = clean.substring(i, i + 2).toInt(16).toByte()
            i += 2
        }
        return out
    }

    private fun getCachedCatalog(key: String): MangaCatalogPage? {
        val entry = catalogCache[key] ?: return null
        if (System.currentTimeMillis() - entry.first > CATALOG_CACHE_TTL_MS) {
            catalogCache.remove(key)
            return null
        }
        return entry.second
    }

    private fun putCachedCatalog(key: String, page: MangaCatalogPage) {
        if (page.items.isNotEmpty()) {
            if (catalogCache.size > 40) catalogCache.clear()
            catalogCache[key] = System.currentTimeMillis() to page
        }
    }

    private fun getCachedDetails(key: String): MangaDetails? {
        val entry = detailsCache[key] ?: return null
        if (System.currentTimeMillis() - entry.first > DETAILS_CACHE_TTL_MS) {
            detailsCache.remove(key)
            return null
        }
        return entry.second
    }

    private fun putCachedDetails(key: String, details: MangaDetails) {
        if (detailsCache.size > 40) detailsCache.clear()
        detailsCache[key] = System.currentTimeMillis() to details
    }

    private class SiteKeys(
        val prefix: String,
        val signBytes: ByteArray,
        val dataBytes: ByteArray
    )

    companion object {
        const val DEFAULT_BASE_URL = "https://mangafire.to"
        const val VOLUME_PREFIX = "volume/"

        private const val GCM_IV_SIZE = 12
        private const val MAX_KEY_RETRIES = 2
        private const val KEY_WEBVIEW_TIMEOUT_MS = 12_000L
        private const val CATALOG_CACHE_TTL_MS = 5 * 60_000L
        private const val DETAILS_CACHE_TTL_MS = 2 * 60_000L

        private val POLYFILL_SCRIPT_REGEX = Regex("""https:[^"']+/polyfill-[^"']+\.js""")
        private val BLOCKED_SUBRESOURCE_REGEX = Regex(
            """\.(png|jpe?g|gif|webp|avif|svg|ico|bmp|woff2?|ttf|otf|eot|css)(\?|$|#)|doubleclick\.net|googlesyndication\.com|googletagmanager\.com|google-analytics\.com""",
            RegexOption.IGNORE_CASE
        )

        private val keyMutex = Mutex()
        @Volatile
        private var cachedKeys: SiteKeys? = null
        private val catalogCache = ConcurrentHashMap<String, Pair<Long, MangaCatalogPage>>()
        private val detailsCache = ConcurrentHashMap<String, Pair<Long, MangaDetails>>()

        fun isMangaFireProvider(provider: MangaSourceProvider): Boolean {
            val host = provider.baseUrl.toHttpUrlOrNull()?.host?.lowercase(Locale.US).orEmpty()
            if (host == "mangafire.to" || host.endsWith(".mangafire.to")) return true
            return provider.name.trim().equals("MangaFire", ignoreCase = true)
        }
    }
}
