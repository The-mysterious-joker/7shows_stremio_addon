// SPDX-License-Identifier: GPL-3.0-or-later
package com.kestrel.pluginhost.legado

import com.hikari.app.net.Http
import com.kestrel.core.network.KestrelCookieJar
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import okhttp3.Headers.Companion.toHeaders
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import org.jsoup.Jsoup
import org.jsoup.nodes.Element
import org.mozilla.javascript.Context
import org.mozilla.javascript.ScriptableObject
import java.io.EOFException
import java.io.IOException
import java.net.ProtocolException
import java.net.URI
import java.net.URLEncoder
import java.nio.charset.Charset
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.security.MessageDigest
import javax.inject.Inject
import javax.inject.Singleton

@Serializable
data class LegadoRuleSearch(
    val bookList: String? = null,
    val name: String? = null,
    val author: String? = null,
    val intro: String? = null,
    val kind: String? = null,
    val lastChapter: String? = null,
    val coverUrl: String? = null,
    val bookUrl: String? = null
)

@Serializable
data class LegadoRuleBookInfo(
    val init: String? = null,
    val name: String? = null,
    val author: String? = null,
    val intro: String? = null,
    val kind: String? = null,
    val coverUrl: String? = null,
    val tocUrl: String? = null
)

@Serializable
data class LegadoRuleToc(
    val chapterList: String? = null,
    val chapterName: String? = null,
    val chapterUrl: String? = null,
    val nextTocUrl: String? = null
)

@Serializable
data class LegadoRuleContent(
    val content: String? = null,
    val nextContentUrl: String? = null,
    val replaceRegex: String? = null
)

@Serializable
data class LegadoBookSource(
    val bookSourceUrl: String,
    val bookSourceName: String,
    val bookSourceGroup: String? = null,
    val bookSourceType: Int = 0, // 0 = Text Novel, 1 = Audio, 2 = Image/Manga
    val enabled: Boolean = true,
    val header: String? = null,
    val searchUrl: String? = null,
    val exploreUrl: String? = null,
    val ruleSearch: LegadoRuleSearch? = null,
    val ruleExplore: LegadoRuleSearch? = null,
    val ruleBookInfo: LegadoRuleBookInfo? = null,
    val ruleToc: LegadoRuleToc? = null,
    val ruleContent: LegadoRuleContent? = null
)

data class LegadoSearchBook(
    val name: String,
    val bookUrl: String,
    val author: String? = null,
    val intro: String? = null,
    val coverUrl: String? = null
)

data class LegadoBookDetail(
    val name: String,
    val author: String? = null,
    val intro: String? = null,
    val coverUrl: String? = null,
    val genres: List<String> = emptyList(),
    val tocUrl: String
)

data class LegadoChapter(
    val name: String,
    val url: String
)

/**
 * Full Legado 3.0 BookSource execution engine.
 * Supports Legado's CSS selector chains (`tag.div@class.item@tag.a@text`), standard CSS/jQuery
 * selectors (`.cover@src`, `#main img@data-src`), `@css:`, element index suffixes (`.0`, `.-1`, `!0`),
 * lightweight XPath (`//...`, `@XPath:`), JSONPath (`$.data.list[*]`), `##regex##replacement`,
 * `||` fallback, `&&` concatenation, POST/GET URL option blocks, lazy-image attribute resolution,
 * and inline `@js:` / `<js>...</js>`.
 */
@Singleton
class LegadoRuleEngine @Inject constructor(
    private val okHttpClient: OkHttpClient,
    private val json: Json
) {
    // Dedicated fast client so unreachable or slow Legado domains fail quickly instead of stalling.
    private val legadoClient: OkHttpClient by lazy {
        okHttpClient.newBuilder()
            .cookieJar(KestrelCookieJar)
            .connectTimeout(5, TimeUnit.SECONDS)
            .readTimeout(7, TimeUnit.SECONDS)
            .writeTimeout(6, TimeUnit.SECONDS)
            .callTimeout(9, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .followRedirects(true)
            .followSslRedirects(true)
            .build()
    }

    private val legadoHttp1Client: OkHttpClient by lazy {
        okHttpClient.newBuilder()
            .cookieJar(KestrelCookieJar)
            .protocols(listOf(Protocol.HTTP_1_1))
            .connectTimeout(6, TimeUnit.SECONDS)
            .readTimeout(9, TimeUnit.SECONDS)
            .writeTimeout(6, TimeUnit.SECONDS)
            .callTimeout(11, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .followRedirects(true)
            .followSslRedirects(true)
            .build()
    }

    private fun isFatalTransportFailure(t: Throwable): Boolean {
        val msg = t.message.orEmpty().lowercase()
        return t is java.net.UnknownHostException ||
            t is java.net.ConnectException ||
            "unable to resolve host" in msg ||
            "failed to connect" in msg
    }

    private fun isStreamResetOrEof(t: Throwable): Boolean {
        val msg = t.message.orEmpty().lowercase()
        return t is EOFException ||
            t is ProtocolException ||
            "unexpected end of stream" in msg ||
            "stream was reset" in msg ||
            "connection reset" in msg ||
            "broken pipe" in msg ||
            "eof" in msg
    }

    private fun LegadoRuleSearch?.effective(): LegadoRuleSearch? =
        this?.takeIf { !it.bookList.isNullOrBlank() }

    suspend fun explore(source: LegadoBookSource, page: Int = 1): List<LegadoSearchBook> =
        withContext(Dispatchers.IO) {
            val cacheKey = "${source.bookSourceUrl.trimEnd('/')}|$page"
            exploreCache[cacheKey]?.let { (cachedAt, items) ->
                if (System.currentTimeMillis() - cachedAt < EXPLORE_CACHE_TTL_MS && items.isNotEmpty()) {
                    return@withContext items
                }
                exploreCache.remove(cacheKey)
            }

            val deadlineMs = System.currentTimeMillis() + EXPLORE_BUDGET_MS
            val result = withTimeoutOrNull(EXPLORE_HARD_TIMEOUT_MS) {
                val rawExplore = source.exploreUrl.orEmpty().trim()
                // Many Legado sources emit `"ruleExplore": {}` (non-null empty object) — always fall back to ruleSearch.
                val rule = source.ruleExplore.effective() ?: source.ruleSearch.effective()
                val parsedCandidates = if (rawExplore.isNotBlank()) {
                    parseExploreCandidateUrls(source, rawExplore)
                } else {
                    emptyList()
                }
                val remembered = workingExploreUrlBySource[source.bookSourceUrl]
                val candidates = buildList {
                    if (!remembered.isNullOrBlank()) add(remembered)
                    parsedCandidates.forEach { if (it != remembered) add(it) }
                }.take(MAX_EXPLORE_CANDIDATES)

                var lastErr: Throwable? = null
                if (rule != null && candidates.isNotEmpty()) {
                    for (entryUrl in candidates) {
                        if (System.currentTimeMillis() >= deadlineMs) break
                        val expanded = expandTemplateUrl(entryUrl, key = "", page = page, source = source)
                        val fetchRes = runCatching { fetchUrlSpecWithUrl(source, expanded) }
                        val pair = fetchRes.getOrNull()
                        if (pair == null) {
                            val err = fetchRes.exceptionOrNull()
                            lastErr = err
                            if (err != null && isFatalTransportFailure(err)) {
                                throw err
                            }
                            continue
                        }
                        val books = extractBookList(source, pair.first, pair.second, rule)
                            .ifEmpty {
                                source.ruleSearch.effective()
                                    ?.takeIf { it != rule }
                                    ?.let { extractBookList(source, pair.first, pair.second, it) }
                                    .orEmpty()
                            }
                        if (books.isNotEmpty()) {
                            workingExploreUrlBySource[source.bookSourceUrl] = entryUrl
                            cacheExplore(cacheKey, books)
                            return@withTimeoutOrNull books
                        }
                    }
                }

                // Fallback to a single fast search probe when exploreUrl is absent, category-only, or returned 0 books.
                val searchBroken = source.bookSourceName.contains("搜索暂不可用") ||
                    source.bookSourceGroup.orEmpty().contains("搜索暂不可用")
                if (!searchBroken &&
                    !source.searchUrl.isNullOrBlank() &&
                    source.ruleSearch.effective() != null &&
                    deadlineMs - System.currentTimeMillis() > MIN_STEP_BUDGET_MS
                ) {
                    val probeToken = if (looksChineseSource(source)) "一" else "a"
                    val searchRes = runCatching { search(source, probeToken, page) }
                    val found = searchRes.getOrNull().orEmpty()
                    if (found.isNotEmpty()) {
                        cacheExplore(cacheKey, found)
                        return@withTimeoutOrNull found
                    }
                    val err = searchRes.exceptionOrNull()
                    if (err != null) {
                        lastErr = err
                        if (isFatalTransportFailure(err)) throw err
                    }
                }

                // Final fallback: fetch homepage directly with active bookList rule (handles sources with broken searchUrl).
                if (rule != null && page == 1 &&
                    deadlineMs - System.currentTimeMillis() > MIN_STEP_BUDGET_MS &&
                    (source.bookSourceUrl.startsWith("http://", true) || source.bookSourceUrl.startsWith("https://", true))
                ) {
                    val homeRes = runCatching { fetchUrlSpecWithUrl(source, source.bookSourceUrl) }
                    val homePair = homeRes.getOrNull()
                    if (homePair != null) {
                        val homeBooks = extractBookList(source, homePair.first, homePair.second, rule)
                        if (homeBooks.isNotEmpty()) {
                            workingExploreUrlBySource[source.bookSourceUrl] = source.bookSourceUrl
                            cacheExplore(cacheKey, homeBooks)
                            return@withTimeoutOrNull homeBooks
                        }
                    } else {
                        lastErr = lastErr ?: homeRes.exceptionOrNull()
                    }
                }

                if (lastErr != null) throw lastErr
                emptyList()
            }
            result ?: throw IOException("Source timed out while loading (${source.bookSourceName})")
        }

    suspend fun search(source: LegadoBookSource, query: String, page: Int = 1): List<LegadoSearchBook> =
        withContext(Dispatchers.IO) {
            val searchSpec = source.searchUrl ?: return@withContext emptyList()
            val rule = source.ruleSearch ?: return@withContext emptyList()
            val expanded = expandTemplateUrl(searchSpec, key = query, page = page, source = source)
            val (html, resolvedUrl) = fetchUrlSpecWithUrl(source, expanded)
            extractBookList(source, html, resolvedUrl, rule)
        }

    suspend fun getBookDetail(source: LegadoBookSource, bookUrl: String, fallbackName: String): LegadoBookDetail =
        withContext(Dispatchers.IO) {
            val initialUrl = resolveUrl(source.bookSourceUrl, bookUrl)
            val (html, resolvedUrl) = fetchUrlSpecWithUrl(source, initialUrl)
            val rule = source.ruleBookInfo
            val effectiveBody = if (!rule?.init.isNullOrBlank()) {
                // Narrow context if rule.init points to a sub-block
                val initNodes = extractNodes(html, rule?.init)
                when (val first = initNodes.firstOrNull()) {
                    is RuleNode.Html -> first.element.outerHtml()
                    is RuleNode.JsonNode -> first.element.toString()
                    null -> html
                }
            } else {
                html
            }

            val name = evaluateString(effectiveBody, rule?.name, resolvedUrl, source).ifBlank { fallbackName }
            val author = evaluateString(effectiveBody, rule?.author, resolvedUrl, source).ifBlank { null }
            val intro = evaluateString(effectiveBody, rule?.intro, resolvedUrl, source).ifBlank { null }
            val rawCover = evaluateString(effectiveBody, rule?.coverUrl, resolvedUrl, source).trim()
                .ifBlank { extractFallbackMetaImage(html) }
            val cover = cleanCoverCandidate(rawCover)?.let { resolveUrl(resolvedUrl, it) }
            val genres = evaluateString(effectiveBody, rule?.kind, resolvedUrl, source)
                .split(',', '/', '|', '\n')
                .map { it.trim() }
                .filter { it.isNotBlank() }
            val tocUrlRaw = evaluateString(effectiveBody, rule?.tocUrl, resolvedUrl, source)
            val tocUrl = if (tocUrlRaw.isNotBlank()) resolveUrl(resolvedUrl, tocUrlRaw) else resolvedUrl
            LegadoBookDetail(
                name = name,
                author = author,
                intro = intro,
                coverUrl = cover,
                genres = genres,
                tocUrl = tocUrl
            )
        }

    suspend fun getChapters(source: LegadoBookSource, tocUrl: String): List<LegadoChapter> =
        withContext(Dispatchers.IO) {
            val rule = source.ruleToc ?: return@withContext emptyList()
            val chapters = mutableListOf<LegadoChapter>()
            val visited = mutableSetOf<String>()
            var currentUrl: String? = resolveUrl(source.bookSourceUrl, tocUrl)
            var pageGuard = 0

            while (!currentUrl.isNullOrBlank() && currentUrl !in visited && pageGuard < 20) {
                visited.add(currentUrl)
                pageGuard++
                val (body, resolvedPageUrl) = fetchUrlSpecWithUrl(source, currentUrl)
                val items = extractNodes(body, rule.chapterList)
                for (node in items) {
                    val chName = evaluateNodeString(node, rule.chapterName, resolvedPageUrl, source).trim()
                    val chUrlRaw = evaluateNodeString(node, rule.chapterUrl, resolvedPageUrl, source).trim()
                    if (chName.isNotBlank() && chUrlRaw.isNotBlank()) {
                        chapters.add(LegadoChapter(name = chName, url = resolveUrl(resolvedPageUrl, chUrlRaw)))
                    }
                }
                val nextRaw = evaluateString(body, rule.nextTocUrl, resolvedPageUrl, source).trim()
                currentUrl = nextRaw.takeIf { it.isNotBlank() }?.let { resolveUrl(resolvedPageUrl, it) }
            }
            chapters
        }

    suspend fun getChapterText(source: LegadoBookSource, chapterUrl: String): List<String> =
        withContext(Dispatchers.IO) {
            val rule = source.ruleContent ?: return@withContext emptyList()
            val fullText = StringBuilder()
            val visited = mutableSetOf<String>()
            var currentUrl: String? = resolveUrl(source.bookSourceUrl, chapterUrl)
            var pageGuard = 0

            while (!currentUrl.isNullOrBlank() && currentUrl !in visited && pageGuard < 10) {
                visited.add(currentUrl)
                pageGuard++
                val (body, resolvedPageUrl) = fetchUrlSpecWithUrl(source, currentUrl)
                var chunk = evaluateString(body, rule.content, resolvedPageUrl, source)
                if (!rule.replaceRegex.isNullOrBlank()) {
                    chunk = applyLegadoRegex(chunk, rule.replaceRegex)
                }
                if (chunk.isNotBlank()) {
                    if (fullText.isNotEmpty()) fullText.append("\n\n")
                    fullText.append(chunk)
                }
                val nextRaw = evaluateString(body, rule.nextContentUrl, resolvedPageUrl, source).trim()
                currentUrl = nextRaw.takeIf { it.isNotBlank() }?.let { resolveUrl(resolvedPageUrl, it) }
            }

            val cleaned = Jsoup.parse(fullText.toString().replace("<br>", "\n", ignoreCase = true))
                .wholeText()
            cleaned.split(Regex("""\r?\n+"""))
                .map { it.trim() }
                .filter { it.isNotBlank() }
        }

    /**
     * Extracts image URLs for Legado image/manga book sources (`bookSourceType == 2`).
     */
    suspend fun getChapterImages(source: LegadoBookSource, chapterUrl: String): List<String> =
        withContext(Dispatchers.IO) {
            val rule = source.ruleContent
            val resolvedChapterUrl = resolveUrl(source.bookSourceUrl, chapterUrl)
            val (body, finalPageUrl) = fetchUrlSpecWithUrl(source, resolvedChapterUrl)
            val evaluated = evaluateString(body, rule?.content, finalPageUrl, source)

            val out = LinkedHashSet<String>()
            if (evaluated.isNotBlank()) {
                // Could be raw HTML with <img> tags or newline-separated URLs
                if (evaluated.contains("<img", ignoreCase = true)) {
                    val frag = Jsoup.parseBodyFragment(evaluated, finalPageUrl)
                    frag.select("img").forEach { img ->
                        extractBestImageUrl(img)?.let { out.add(resolveUrl(finalPageUrl, it)) }
                    }
                } else {
                    evaluated.split(Regex("""[\r\n]+""")).forEach { line ->
                        val clean = line.trim().trim('"', '\'')
                        if (clean.isNotBlank() && !isPlaceholderImage(clean)) {
                            out.add(resolveUrl(finalPageUrl, clean))
                        }
                    }
                }
            }

            if (out.isEmpty()) {
                // Fallback scan for manga reader containers
                val doc = Jsoup.parse(body, finalPageUrl)
                doc.select(
                    ".reading-content img, #readerarea img, .container-chapter-reader img, .chapter-images img, #chapter-content img, .chapter-content img"
                ).forEach { img ->
                    extractBestImageUrl(img)?.let { out.add(resolveUrl(finalPageUrl, it)) }
                }
            }
            out.toList()
        }

    private fun extractBookList(
        source: LegadoBookSource,
        body: String,
        pageUrl: String,
        rule: LegadoRuleSearch
    ): List<LegadoSearchBook> {
        val nodes = extractNodes(body, rule.bookList)
        return nodes.mapNotNull { node ->
            val name = evaluateNodeString(node, rule.name, pageUrl, source).trim()
            val urlRaw = evaluateNodeString(node, rule.bookUrl, pageUrl, source).trim()
            if (name.isBlank() || urlRaw.isBlank() || urlRaw.contains("gotoPage(")) return@mapNotNull null
            var rawCover = evaluateNodeString(node, rule.coverUrl, pageUrl, source).trim()
            if (rawCover.isBlank() && node is RuleNode.Html) {
                rawCover = node.element.selectFirst("img")?.let { extractBestImageUrl(it) }.orEmpty()
            }
            val cover = cleanCoverCandidate(rawCover)?.let { resolveUrl(pageUrl, it) }
            LegadoSearchBook(
                name = name,
                bookUrl = resolveUrl(pageUrl, urlRaw),
                author = evaluateNodeString(node, rule.author, pageUrl, source).trim().ifBlank { null },
                intro = evaluateNodeString(node, rule.intro, pageUrl, source).trim().ifBlank { null },
                coverUrl = cover
            )
        }
    }

    private suspend fun fetchUrlSpecWithUrl(
        source: LegadoBookSource,
        rawSpec: String
    ): Pair<String, String> {
        val (urlPart, optJson) = splitUrlAndOptions(rawSpec)
        val fullUrl = resolveUrl(source.bookSourceUrl, urlPart.trim())
        val headers = parseHeadersJson(source.header).toMutableMap()
        val solvedUa = KestrelCookieJar.getUserAgentForHost(fullUrl)
            ?: KestrelCookieJar.getUserAgentForHost(source.bookSourceUrl)
        val existingUaKey = headers.keys.firstOrNull { it.equals("User-Agent", ignoreCase = true) }
        if (solvedUa != null) {
            if (existingUaKey != null) headers.remove(existingUaKey)
            headers["User-Agent"] = solvedUa
        } else if (existingUaKey == null) {
            headers["User-Agent"] = KestrelCookieJar.getEffectiveUserAgent(fullUrl)
        }
        if (!headers.keys.any { it.equals("Referer", ignoreCase = true) } &&
            source.bookSourceUrl.startsWith("http", ignoreCase = true)
        ) {
            headers["Referer"] = "${source.bookSourceUrl.trimEnd('/')}/"
        }
        var method = "GET"
        var bodyStr: String? = null
        var explicitCharset: String? = null
        var forceWebView = false
        if (!optJson.isNullOrBlank()) {
            runCatching {
                val obj = json.parseToJsonElement(optJson) as? JsonObject
                (obj?.get("method") as? JsonPrimitive)?.contentOrNull?.let { method = it.uppercase() }
                (obj?.get("body") as? JsonPrimitive)?.contentOrNull?.let { bodyStr = it }
                (obj?.get("charset") as? JsonPrimitive)?.contentOrNull?.let { explicitCharset = it }
                (obj?.get("webView") as? JsonPrimitive)?.contentOrNull?.let {
                    if (it.equals("true", ignoreCase = true)) forceWebView = true
                }
                (obj?.get("headers") as? JsonObject)?.forEach { (k, v) ->
                    (v as? JsonPrimitive)?.contentOrNull?.let { headers[k] = it }
                }
            }
        }

        val hostKey = runCatching { URI(fullUrl).host?.lowercase() }.getOrNull().orEmpty()
        val hostInWafCooldown = hostKey.isNotBlank() &&
            (wafCooldownUntil[hostKey] ?: 0L) > System.currentTimeMillis()

        if (forceWebView && method == "GET" && !hostInWafCooldown) {
            val rendered = Http.renderPageForWaf(url = fullUrl, headers = headers, timeoutMs = 10_000L)
            val resolvedFinal = rendered.finalUrl.ifBlank { fullUrl }
            KestrelCookieJar.syncFromWebView(resolvedFinal, rendered.userAgent, rendered.cookies)
            if (resolvedFinal != fullUrl) {
                KestrelCookieJar.syncFromWebView(fullUrl, rendered.userAgent, rendered.cookies)
            }
            if (rendered.html.isNotBlank() && !isLegadoWafPage(rendered.html)) {
                wafCooldownUntil.remove(hostKey)
                return rendered.html to resolvedFinal
            }
            if (hostKey.isNotBlank()) wafCooldownUntil[hostKey] = System.currentTimeMillis() + WAF_COOLDOWN_MS
        }

        val reqBuilder = Request.Builder().url(fullUrl).headers(headers.toHeaders())
        if (method == "POST") {
            val charsetName = normalizeCharsetName(explicitCharset) ?: "utf-8"
            val contentType = headers.entries.firstOrNull { it.key.equals("Content-Type", true) }?.value
                ?: if (bodyStr?.trimStart()?.startsWith("{") == true) "application/json; charset=$charsetName"
                else "application/x-www-form-urlencoded; charset=$charsetName"
            val payloadBytes = (bodyStr ?: "").toByteArray(resolveCharsetOrUtf8(explicitCharset))
            reqBuilder.post(payloadBytes.toRequestBody(contentType.toMediaTypeOrNull()))
        } else {
            reqBuilder.get()
        }

        val initialFetch: Result<Triple<Int, String, String>> = runCatching {
            executeWithHttp1Retry(reqBuilder.build(), explicitCharset)
        }
        val (statusCode, finalUrl, decodedBody) = initialFetch.getOrElse { err ->
            // On EOF / unexpected end of stream / TLS glitches on flaky novel hosts, try a short WebView fallback.
            if (method == "GET" && !hostInWafCooldown && !isFatalTransportFailure(err) &&
                (isStreamResetOrEof(err) || err is IOException)
            ) {
                val rendered = Http.renderPageForWaf(url = fullUrl, headers = headers, timeoutMs = 10_000L)
                val resolvedFinal = rendered.finalUrl.ifBlank { fullUrl }
                KestrelCookieJar.syncFromWebView(resolvedFinal, rendered.userAgent, rendered.cookies)
                if (rendered.html.isNotBlank() && !isLegadoWafPage(rendered.html)) {
                    wafCooldownUntil.remove(hostKey)
                    return rendered.html to resolvedFinal
                }
                if (hostKey.isNotBlank()) wafCooldownUntil[hostKey] = System.currentTimeMillis() + WAF_COOLDOWN_MS
            }
            throw err
        }

        val gatekeeperUrl = extractGatekeeperChallengeUrl(decodedBody, finalUrl)
        val needsWafFallback = !gatekeeperUrl.isNullOrBlank() ||
            (statusCode == 403 || statusCode == 503 || statusCode == 429) ||
            isLegadoWafPage(decodedBody)
        if (needsWafFallback) {
            if (hostInWafCooldown) {
                throw IllegalStateException("Site blocked request (HTTP $statusCode) — Cloudflare/WAF verification required")
            }
            val wafTarget = when {
                !gatekeeperUrl.isNullOrBlank() -> gatekeeperUrl
                method == "GET" -> fullUrl
                else -> source.bookSourceUrl
            }
            val rendered = Http.renderPageForWaf(
                url = wafTarget,
                headers = headers,
                timeoutMs = 12_000L
            )
            val resolvedFinal = rendered.finalUrl.ifBlank { fullUrl }
            KestrelCookieJar.syncFromWebView(resolvedFinal, rendered.userAgent, rendered.cookies)
            if (resolvedFinal != fullUrl) {
                KestrelCookieJar.syncFromWebView(fullUrl, rendered.userAgent, rendered.cookies)
            }
            if (method == "GET" && rendered.html.isNotBlank() && !isLegadoWafPage(rendered.html)) {
                if (!gatekeeperUrl.isNullOrBlank() && resolvedFinal.contains("gatekeeper", ignoreCase = true)) {
                    // Gatekeeper resolved cookies; retry original URL once via OkHttp.
                    val retryReq = reqBuilder
                        .header("User-Agent", rendered.userAgent.ifBlank { KestrelCookieJar.getEffectiveUserAgent(fullUrl) })
                        .build()
                    val retryRes = runCatching { executeWithHttp1Retry(retryReq, explicitCharset) }.getOrNull()
                    if (retryRes != null && retryRes.first in 200..299 && !isLegadoWafPage(retryRes.third)) {
                        return retryRes.third to retryRes.second
                    }
                }
                return rendered.html to resolvedFinal
            }
            if (rendered.cookies.isNotBlank() && !isLegadoWafPage(rendered.html)) {
                val retryReq = reqBuilder
                    .header("User-Agent", rendered.userAgent.ifBlank { KestrelCookieJar.getEffectiveUserAgent(fullUrl) })
                    .build()
                val retryRes = runCatching { executeWithHttp1Retry(retryReq, explicitCharset) }.getOrNull()
                if (retryRes != null && retryRes.first in 200..299 && !isLegadoWafPage(retryRes.third)) {
                    return retryRes.third to retryRes.second
                }
            }
            if (isLegadoWafPage(rendered.html) || isLegadoWafPage(decodedBody) || statusCode in listOf(403, 503)) {
                if (hostKey.isNotBlank()) wafCooldownUntil[hostKey] = System.currentTimeMillis() + WAF_COOLDOWN_MS
                throw IllegalStateException("Site blocked request (HTTP $statusCode) — Cloudflare/WAF verification required")
            }
        }

        return decodedBody to finalUrl
    }

    private fun executeWithHttp1Retry(request: Request, explicitCharset: String?): Triple<Int, String, String> {
        fun doCall(client: OkHttpClient, req: Request): Triple<Int, String, String> {
            return client.newCall(req).execute().use { resp ->
                val resolved = resp.request.url.toString()
                val bytes = resp.body?.bytes() ?: ByteArray(0)
                val headerCharset = resp.body?.contentType()?.charset()?.name()
                val decoded = decodeHtmlBytes(bytes, explicitCharset ?: headerCharset)
                Triple(resp.code, resolved, decoded)
            }
        }
        return try {
            doCall(legadoClient, request)
        } catch (io: IOException) {
            if (!isStreamResetOrEof(io)) throw io
            val fallbackReq = request.newBuilder()
                .header("Connection", "close")
                .header("Accept-Encoding", "identity")
                .build()
            doCall(legadoHttp1Client, fallbackReq)
        }
    }

    private fun extractGatekeeperChallengeUrl(body: String, baseUrl: String): String? {
        if (!body.contains("challenge_url") || !body.contains("challenge_required")) return null
        return runCatching {
            val obj = JSONObject(body.trim())
            val raw = obj.optString("challenge_url").trim()
            if (raw.isBlank()) return@runCatching null
            resolveUrl(baseUrl, raw)
        }.getOrNull()
    }

    private fun isLegadoWafPage(html: String): Boolean =
        KestrelCookieJar.isCloudflareOrWafHtml(html)

    private fun normalizeCharsetName(raw: String?): String? {
        val clean = raw?.trim()?.lowercase()?.replace("_", "-") ?: return null
        if (clean.isBlank()) return null
        return when (clean) {
            "gb2312", "gbk", "gb-2312", "gb18030", "cp936", "ms936" -> "GB18030"
            "big5", "big5-hkscs" -> "Big5"
            else -> raw.trim()
        }
    }

    private fun resolveCharsetOrUtf8(raw: String?): Charset {
        val normalized = normalizeCharsetName(raw) ?: return Charsets.UTF_8
        return runCatching { Charset.forName(normalized) }.getOrDefault(Charsets.UTF_8)
    }

    private fun decodeHtmlBytes(bytes: ByteArray, preferredCharset: String?): String {
        if (bytes.isEmpty()) return ""
        val chosen = preferredCharset?.takeIf { it.isNotBlank() } ?: detectHtmlMetaCharset(bytes)
        return String(bytes, resolveCharsetOrUtf8(chosen))
    }

    private fun detectHtmlMetaCharset(bytes: ByteArray): String? {
        val headAscii = String(bytes, 0, minOf(bytes.size, 4096), Charsets.ISO_8859_1)
        val m1 = Regex("""<meta[^>]+charset\s*=\s*["']?([a-zA-Z0-9_\-]+)""", RegexOption.IGNORE_CASE).find(headAscii)
        if (m1 != null) return m1.groupValues[1]
        val m2 = Regex("""content\s*=\s*["'][^"']*charset\s*=\s*([a-zA-Z0-9_\-]+)""", RegexOption.IGNORE_CASE).find(headAscii)
        return m2?.groupValues?.getOrNull(1)
    }

    private sealed interface RuleNode {
        data class Html(val element: Element) : RuleNode
        data class JsonNode(val element: JsonElement) : RuleNode
    }

    private fun extractNodes(body: String, ruleRaw: String?): List<RuleNode> {
        val rule = ruleRaw?.trim().orEmpty()
        if (rule.isBlank()) return emptyList()
        if (rule.startsWith("$.") || rule.startsWith("$[") || body.trimStart().startsWith("{") || body.trimStart().startsWith("[")) {
            val parsed = runCatching { json.parseToJsonElement(body) }.getOrNull()
            if (parsed != null) {
                val resolved = resolveJsonPathList(parsed, rule.removePrefix("$."))
                if (resolved.isNotEmpty()) return resolved.map { RuleNode.JsonNode(it) }
            }
        }
        val doc = Jsoup.parse(body)
        if (isXPathRule(rule)) {
            return evalXPathElements(doc, rule).map { RuleNode.Html(it) }
        }
        val matched = selectElementsChain(doc, rule).first
        return matched.map { RuleNode.Html(it) }
    }

    private fun evaluateString(
        body: String,
        ruleRaw: String?,
        baseUrl: String,
        source: LegadoBookSource? = null
    ): String {
        val trimmed = body.trimStart()
        if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
            val el = runCatching { json.parseToJsonElement(body) }.getOrNull()
            if (el != null) {
                return evaluateNodeString(RuleNode.JsonNode(el), ruleRaw, baseUrl, source)
            }
        }
        val doc = Jsoup.parse(body, baseUrl)
        return evaluateNodeString(RuleNode.Html(doc), ruleRaw, baseUrl, source)
    }

    private fun evaluateNodeString(
        node: RuleNode,
        ruleRaw: String?,
        baseUrl: String,
        source: LegadoBookSource? = null
    ): String {
        if (ruleRaw.isNullOrBlank()) return ""
        val (baseRule, jsSnippet) = extractInlineJs(ruleRaw)
        var result = ""
        if (baseRule.isNotBlank()) {
            val alternatives = baseRule.split("||")
            for (alt in alternatives) {
                val combinedParts = alt.split("&&").map { part ->
                    evalSingleRule(node, part.trim())
                }.filter { it.isNotBlank() }
                if (combinedParts.isNotEmpty()) {
                    result = combinedParts.joinToString("\n")
                    break
                }
            }
        }
        if (!jsSnippet.isNullOrBlank()) {
            result = evalInlineJs(jsSnippet, result, baseUrl, source)
        }
        return result
    }

    private fun evalSingleRule(node: RuleNode, singleRule: String): String {
        if (singleRule.isBlank()) return ""
        val regexParts = singleRule.split("##")
        val selectorPart = regexParts[0].trim()
        val rawValue = when (node) {
            is RuleNode.JsonNode -> {
                val cleanPath = selectorPart.removePrefix("$.")
                val matches = resolveJsonPathList(node.element, cleanPath)
                matches.joinToString("\n") { el ->
                    when (el) {
                        is JsonPrimitive -> el.contentOrNull.orEmpty()
                        else -> el.toString()
                    }
                }
            }
            is RuleNode.Html -> {
                if (isXPathRule(selectorPart)) {
                    evalXPathString(node.element, selectorPart)
                } else {
                    val (targetElements, extractor) = selectElementsChain(node.element, selectorPart)
                    if (targetElements.isEmpty()) {
                        ""
                    } else {
                        extractFromElements(targetElements, extractor)
                    }
                }
            }
        }
        return if (regexParts.size >= 2) {
            val pattern = regexParts[1]
            val replacement = regexParts.getOrNull(2).orEmpty()
            runCatching { rawValue.replace(Regex(pattern), replacement) }.getOrDefault(rawValue)
        } else {
            rawValue
        }
    }

    /**
     * Evaluates a Legado rule chain step by step so element index selectors like
     * `class.book-img.0`, `tag.img.-1`, `div!0`, `[0]`, `[-1]`, and plain CSS selectors
     * (`.cover img@src`, `#bookinfo img@data-src`, `a@href`) all work accurately without losing
     * leading `.` or `#` characters.
     */
    private fun selectElementsChain(root: Element, rawRule: String): Pair<List<Element>, String> {
        val rule = rawRule.trim().removePrefix("@css:").trim()
        if (rule.isBlank()) return listOf(root) to "text"

        val tokens = rule.split("@").map { it.trim() }.filter { it.isNotBlank() }
        if (tokens.isEmpty()) return listOf(root) to "text"

        var extractor = "text"
        val lastToken = tokens.last()
        val lastLower = lastToken.lowercase()
        val isAttributeExtractor = lastLower in EXTRACTOR_TOKENS ||
            lastLower.startsWith("data-") ||
            (rule.startsWith("@") && tokens.size == 1 && !lastToken.startsWith("class.") && !lastToken.startsWith("id.") && !lastToken.startsWith("tag.") && !lastToken.startsWith("text."))
        val stepTokens = if (isAttributeExtractor) {
            extractor = lastToken
            tokens.dropLast(1)
        } else {
            tokens
        }

        if (stepTokens.isEmpty()) {
            return listOf(root) to extractor
        }

        var current = listOf(root)
        for (token in stepTokens) {
            val (cssQuery, indexSpec) = parseLegadoToken(token)
            val next = LinkedHashSet<Element>()
            for (el in current) {
                val matched = if (cssQuery.isBlank()) {
                    listOf(el)
                } else {
                    runCatching { el.select(cssQuery) }.getOrDefault(emptyList())
                }
                if (indexSpec != null) {
                    applyIndexSpec(matched, indexSpec).forEach { next.add(it) }
                } else {
                    matched.forEach { next.add(it) }
                }
            }
            current = next.toList()
            if (current.isEmpty()) break
        }
        return current to extractor
    }

    private fun parseLegadoToken(rawToken: String): Pair<String, String?> {
        var token = rawToken.trim()
        var indexSpec: String? = null

        // Check trailing `[0]` / `[-1]` / `[0:3]` (only if not CSS attribute selector `[attr=val]`)
        val bracketMatch = Regex("""^(.*)\[(-?\d+(?::\d+)?)\]\s*$""").matchEntire(token)
        if (bracketMatch != null) {
            token = bracketMatch.groupValues[1].trim()
            indexSpec = bracketMatch.groupValues[2]
        } else {
            // Check trailing `!0` / `!-1` / `!0:2`
            val bangMatch = Regex("""^(.*)!(-?\d+(?::\d+)?)\s*$""").matchEntire(token)
            if (bangMatch != null) {
                token = bangMatch.groupValues[1].trim()
                indexSpec = bangMatch.groupValues[2]
            } else {
                // Check trailing `.0` or `.-1` ONLY when numeric
                val dotIdxMatch = Regex("""^(.*)\.(-?\d+)\s*$""").matchEntire(token)
                if (dotIdxMatch != null) {
                    token = dotIdxMatch.groupValues[1].trim()
                    indexSpec = dotIdxMatch.groupValues[2]
                }
            }
        }

        val css = when {
            token.isBlank() -> ""
            token.startsWith("class.") -> {
                val cls = token.removePrefix("class.").trim()
                    .split(Regex("""\s+"""))
                    .filter { it.isNotBlank() }
                    .joinToString(".")
                if (cls.isNotBlank()) ".$cls" else ""
            }
            token.startsWith("id.") -> {
                val id = token.removePrefix("id.").trim().substringBefore(' ')
                if (id.isNotBlank()) "#$id" else ""
            }
            token.startsWith("tag.") -> {
                token.removePrefix("tag.").trim()
            }
            token.startsWith("text.") -> {
                val needle = token.removePrefix("text.").trim()
                ":contains($needle)"
            }
            token.startsWith("children") -> "> *"
            // Standard CSS selector (`.cover`, `#poster img`, `div.item > a`, `[data-src]`, etc.)
            else -> token
        }

        return css to indexSpec
    }

    private fun applyIndexSpec(elements: List<Element>, spec: String): List<Element> {
        if (elements.isEmpty()) return emptyList()
        if (':' in spec) {
            val parts = spec.split(':')
            val startRaw = parts.getOrNull(0)?.toIntOrNull() ?: 0
            val endRaw = parts.getOrNull(1)?.toIntOrNull() ?: (elements.size - 1)
            val start = if (startRaw < 0) (elements.size + startRaw).coerceIn(0, elements.lastIndex) else startRaw.coerceIn(0, elements.lastIndex)
            val end = if (endRaw < 0) (elements.size + endRaw).coerceIn(0, elements.lastIndex) else endRaw.coerceIn(0, elements.lastIndex)
            return if (start <= end) elements.subList(start, end + 1) else emptyList()
        }
        val idx = spec.toIntOrNull() ?: return elements
        val resolvedIdx = if (idx < 0) elements.size + idx else idx
        return elements.getOrNull(resolvedIdx)?.let { listOf(it) } ?: emptyList()
    }

    private fun extractFromElements(targetElements: List<Element>, extractor: String): String {
        val extLower = extractor.lowercase()
        return when (extLower) {
            "text", "" -> targetElements.joinToString("\n") { it.text() }
            "own", "owntext" -> targetElements.joinToString("\n") { it.ownText() }
            "textnodes" -> targetElements.joinToString("\n") { el ->
                el.textNodes().joinToString("\n") { it.text().trim() }
            }
            "html", "outerhtml", "all" -> targetElements.joinToString("\n") { it.html() }
            "src", "data-src", "data-original", "data-lazy-src", "data-echo", "data-cfsrc", "data-url", "srcset" -> {
                val first = targetElements.first()
                val explicit = first.attr(extractor).trim()
                if (explicit.isNotBlank() && !isPlaceholderImage(explicit)) {
                    cleanSrcsetValue(explicit)
                } else {
                    extractBestImageUrl(first).orEmpty()
                }
            }
            "href" -> {
                val first = targetElements.first()
                first.attr("href").trim().ifBlank { first.absUrl("href") }
            }
            else -> {
                val first = targetElements.first()
                first.attr(extractor).trim()
            }
        }
    }

    private fun extractBestImageUrl(el: Element): String? {
        val imgEl = if (el.tagName().equals("img", ignoreCase = true) ||
            el.tagName().equals("amp-img", ignoreCase = true) ||
            el.tagName().equals("source", ignoreCase = true) ||
            el.tagName().equals("meta", ignoreCase = true)
        ) {
            el
        } else {
            el.selectFirst("img, amp-img") ?: el
        }
        if (imgEl.tagName().equals("meta", ignoreCase = true)) {
            return imgEl.attr("content").trim().takeIf { it.isNotBlank() && !isPlaceholderImage(it) }
        }
        val candidateAttrs = listOf(
            "data-src",
            "data-original",
            "data-lazy-src",
            "data-lazy",
            "data-echo",
            "data-cfsrc",
            "data-url",
            "data-cover",
            "data-img",
            "src",
            "srcset",
            "data-srcset"
        )
        for (attr in candidateAttrs) {
            val raw = imgEl.attr(attr).trim()
            if (raw.isNotBlank()) {
                val value = cleanSrcsetValue(raw)
                if (value.isNotBlank() && !isPlaceholderImage(value)) {
                    return value
                }
            }
        }
        // Fallback: style="background-image:url(...)"
        val style = el.attr("style")
        if (style.isNotBlank()) {
            val bg = Regex("""url\(['"]?([^'")]+)['"]?\)""").find(style)?.groupValues?.getOrNull(1)?.trim()
            if (!bg.isNullOrBlank() && !isPlaceholderImage(bg)) return bg
        }
        return null
    }

    private fun cleanSrcsetValue(raw: String): String {
        val trimmed = raw.trim()
        if (!trimmed.contains(",")) {
            return trimmed.substringBefore(" ").trim()
        }
        return trimmed.split(',')
            .map { it.trim().substringBefore(" ").trim() }
            .firstOrNull { it.isNotBlank() && !isPlaceholderImage(it) }
            ?: trimmed.substringBefore(",").substringBefore(" ").trim()
    }

    private fun extractFallbackMetaImage(html: String): String {
        return runCatching {
            val doc = Jsoup.parse(html)
            doc.selectFirst("meta[property=og:image], meta[name=twitter:image]")
                ?.attr("content")
                ?.trim()
                .orEmpty()
        }.getOrDefault("")
    }

    private fun cleanCoverCandidate(raw: String): String? {
        val cleaned = raw.trim().trim('"', '\'')
        if (cleaned.isBlank() || isPlaceholderImage(cleaned)) return null
        return cleaned
    }

    private fun isPlaceholderImage(url: String): Boolean {
        val lower = url.trim().lowercase()
        return lower.isBlank() ||
            lower.startsWith("data:image/svg+xml") ||
            lower.startsWith("data:image/gif;base64") ||
            lower == "about:blank" ||
            lower.endsWith("blank.gif") ||
            lower.endsWith("placeholder.png") ||
            lower.endsWith("placeholder.jpg") ||
            lower.endsWith("loading.gif")
    }

    private fun isXPathRule(rule: String): Boolean {
        val t = rule.trim()
        return t.startsWith("@XPath:", ignoreCase = true) ||
            t.startsWith("//") ||
            t.startsWith("./") ||
            t.startsWith(".//")
    }

    private fun evalXPathElements(root: Element, rawXPath: String): List<Element> {
        val css = convertSimpleXPathToCss(rawXPath)
        if (css.isBlank()) return emptyList()
        return runCatching { root.select(css) }.getOrDefault(emptyList())
    }

    private fun evalXPathString(root: Element, rawXPath: String): String {
        val xp = rawXPath.trim().removePrefix("@XPath:").removePrefix("@xpath:").trim()
        val lastSlash = xp.lastIndexOf('/')
        val attrPart = if (lastSlash >= 0) xp.substring(lastSlash + 1).trim() else xp
        val nodePath = if (attrPart.startsWith("@") || attrPart == "text()" || attrPart == "string()") {
            if (lastSlash > 0) xp.substring(0, lastSlash) else ""
        } else {
            xp
        }
        val elements = if (nodePath.isBlank() || nodePath == ".") {
            listOf(root)
        } else {
            evalXPathElements(root, nodePath)
        }
        if (elements.isEmpty()) return ""
        return when {
            attrPart.startsWith("@") -> extractFromElements(elements, attrPart.removePrefix("@"))
            attrPart == "text()" || attrPart == "string()" || !attrPart.startsWith("@") ->
                extractFromElements(elements, "text")
            else -> extractFromElements(elements, "text")
        }
    }

    private fun convertSimpleXPathToCss(rawXPath: String): String {
        var xp = rawXPath.trim().removePrefix("@XPath:").removePrefix("@xpath:").trim()
        xp = xp.replace(Regex("""/text\(\)\s*$"""), "")
            .replace(Regex("""/@[A-Za-z0-9_-]+\s*$"""), "")
        if (xp.isBlank()) return ""
        val segments = xp.split(Regex("""/+""")).filter { it.isNotBlank() && it != "." }
        val cssParts = segments.mapNotNull { seg ->
            var tag = seg
            var attrs = ""
            val predMatch = Regex("""^([A-Za-z0-9_*-]+)?((?:\[[^\]]+\])+)$""").matchEntire(seg)
            if (predMatch != null) {
                tag = predMatch.groupValues[1].ifBlank { "*" }
                val preds = predMatch.groupValues[2]
                val attrBuilder = StringBuilder()
                Regex("""\[([^\]]+)\]""").findAll(preds).forEach { m ->
                    val p = m.groupValues[1].trim()
                    when {
                        p.toIntOrNull() != null -> {
                            val n = p.toInt()
                            attrBuilder.append(":nth-of-type($n)")
                        }
                        p.startsWith("contains(@class,") -> {
                            val cls = Regex("""['"]([^'"]+)['"]""").find(p)?.groupValues?.getOrNull(1)?.trim()
                            if (!cls.isNullOrBlank()) attrBuilder.append(".$cls")
                        }
                        p.startsWith("contains(@") -> {
                            val am = Regex("""contains\(@([A-Za-z0-9_-]+)\s*,\s*['"]([^'"]+)['"]\)""").find(p)
                            if (am != null) attrBuilder.append("[${am.groupValues[1]}*=\"${am.groupValues[2]}\"]")
                        }
                        p.startsWith("@") && '=' in p -> {
                            val kv = p.removePrefix("@").split('=', limit = 2)
                            val k = kv[0].trim()
                            val v = kv[1].trim().trim('"', '\'')
                            if (k == "class") attrBuilder.append(".${v.replace(" ", ".")}")
                            else if (k == "id") attrBuilder.append("#$v")
                            else attrBuilder.append("[$k=\"$v\"]")
                        }
                        p.startsWith("@") -> {
                            attrBuilder.append("[${p.removePrefix("@").trim()}]")
                        }
                    }
                }
                attrs = attrBuilder.toString()
            }
            if (tag == "*") {
                attrs.ifBlank { "*" }
            } else {
                "$tag$attrs"
            }
        }
        return cssParts.joinToString(" ")
    }

    private fun resolveJsonPathList(root: JsonElement, path: String): List<JsonElement> {
        if (path.isBlank() || path == "$") return listOf(root)
        var current = listOf(root)
        val segments = path.split('.').filter { it.isNotBlank() }
        for (seg in segments) {
            val clean = seg.removeSuffix("[*]").removeSuffix("[]")
            val next = mutableListOf<JsonElement>()
            for (item in current) {
                when (item) {
                    is JsonObject -> {
                        val child = item[clean] ?: continue
                        if (child is JsonArray) {
                            next.addAll(child)
                        } else {
                            next.add(child)
                        }
                    }
                    is JsonArray -> {
                        item.forEach { arrItem ->
                            if (arrItem is JsonObject) {
                                arrItem[clean]?.let { next.add(it) }
                            }
                        }
                    }
                    else -> Unit
                }
            }
            current = next
        }
        return current
    }

    private fun extractInlineJs(rule: String): Pair<String, String?> {
        val jsTagRegex = Regex("""<js>([\s\S]*?)</js>""", RegexOption.IGNORE_CASE)
        jsTagRegex.find(rule)?.let { m ->
            return rule.replace(m.value, "").trim() to m.groupValues[1].trim()
        }
        val atJsIndex = rule.indexOf("@js:")
        if (atJsIndex >= 0) {
            return rule.substring(0, atJsIndex).trim() to rule.substring(atJsIndex + 4).trim()
        }
        return rule to null
    }

    private fun evalInlineJs(
        jsCode: String,
        resultInput: String,
        baseUrl: String,
        source: LegadoBookSource? = null
    ): String {
        val cx = Context.enter()
        return try {
            cx.optimizationLevel = -1
            cx.languageVersion = Context.VERSION_ES6
            val scope = cx.initStandardObjects()
            ScriptableObject.putProperty(scope, "result", resultInput)
            ScriptableObject.putProperty(scope, "baseUrl", baseUrl)
            ScriptableObject.putProperty(scope, "_bookSourceUrl", source?.bookSourceUrl.orEmpty())
            ScriptableObject.putProperty(scope, "_javaBridge", LegadoRhinoJavaBridge(legadoClient))
            val prelude = """
                var source = {
                  getKey: function() { return _bookSourceUrl || baseUrl || ''; },
                  getBookSourceUrl: function() { return _bookSourceUrl || baseUrl || ''; },
                  getVariable: function() { return ''; },
                  setVariable: function() {}
                };
                var cookie = {
                  getCookie: function() { return ''; },
                  setCookie: function() {}
                };
                var java = {
                  ajax: function(u) { return _javaBridge.ajax(String(u)); },
                  get: function(u, h) { return _javaBridge.ajax(String(u)); },
                  put: function(k, v) { return v; },
                  post: function(u, b, h) { return _javaBridge.post(String(u), b ? String(b) : ''); },
                  base64Encode: function(s) { return _javaBridge.base64Encode(String(s)); },
                  base64Decode: function(s) { return _javaBridge.base64Decode(String(s)); },
                  md5Encode: function(s) { return _javaBridge.md5Encode(String(s)); },
                  encodeURI: function(s) { return encodeURIComponent(String(s || '')); },
                  toURL: function(u) { return String(u || ''); },
                  getString: function(r) { return result || ''; }
                };
            """.trimIndent()
            val out = cx.evaluateString(scope, "$prelude\n$jsCode", "legado_inline.js", 1, null)
            if (out == null || out == Context.getUndefinedValue()) resultInput else out.toString()
        } catch (_: Throwable) {
            resultInput
        } finally {
            Context.exit()
        }
    }

    private class LegadoRhinoJavaBridge(private val client: OkHttpClient) {
        fun ajax(url: String): String = runCatching {
            val req = Request.Builder().url(url).header("User-Agent", KestrelCookieJar.getEffectiveUserAgent(url)).get().build()
            client.newCall(req).execute().use { it.body?.string().orEmpty() }
        }.getOrDefault("")

        fun post(url: String, body: String): String = runCatching {
            val ct = if (body.trimStart().startsWith("{")) "application/json; charset=utf-8" else "application/x-www-form-urlencoded; charset=utf-8"
            val req = Request.Builder()
                .url(url)
                .header("User-Agent", KestrelCookieJar.getEffectiveUserAgent(url))
                .post(body.toRequestBody(ct.toMediaTypeOrNull()))
                .build()
            client.newCall(req).execute().use { it.body?.string().orEmpty() }
        }.getOrDefault("")

        fun base64Encode(s: String): String =
            android.util.Base64.encodeToString(s.toByteArray(Charsets.UTF_8), android.util.Base64.NO_WRAP)

        fun base64Decode(s: String): String = runCatching {
            String(android.util.Base64.decode(s, android.util.Base64.DEFAULT), Charsets.UTF_8)
        }.getOrDefault(s)

        fun md5Encode(s: String): String =
            MessageDigest.getInstance("MD5").digest(s.toByteArray()).joinToString("") { "%02x".format(it) }
    }

    private fun applyLegadoRegex(text: String, replaceRegex: String): String {
        var out = text
        replaceRegex.lines().map { it.trim() }.filter { it.isNotBlank() }.forEach { line ->
            val parts = line.split("##")
            val pattern = parts[0]
            val replacement = parts.getOrNull(1).orEmpty()
            runCatching { out = out.replace(Regex(pattern), replacement) }
        }
        return out
    }

    private fun parseExploreCandidateUrls(source: LegadoBookSource, rawExplore: String): List<String> {
        val trimmed = rawExplore.trim()
        if (trimmed.isBlank()) return emptyList()

        // Evaluate Legado dynamic exploreUrl scripts (<js>...</js> or @js:...)
        val resolvedText = when {
            trimmed.startsWith("@js:", ignoreCase = true) -> {
                runCatching {
                    evalInlineJs(trimmed.substring(4), "", source.bookSourceUrl, source)
                }.getOrDefault("")
            }
            trimmed.contains("<js>", ignoreCase = true) -> {
                val jsCode = trimmed.substringAfter("<js>").substringBefore("</js>")
                runCatching {
                    evalInlineJs(jsCode, "", source.bookSourceUrl, source)
                }.getOrDefault("")
            }
            else -> trimmed
        }.trim()

        if (resolvedText.isBlank()) return emptyList()

        val out = LinkedHashSet<String>()
        if (resolvedText.startsWith("[")) {
            val arr = runCatching { json.parseToJsonElement(resolvedText) as? JsonArray }.getOrNull()
            arr?.forEach { el ->
                val obj = el as? JsonObject ?: return@forEach
                val u = (obj["url"] as? JsonPrimitive)?.contentOrNull?.trim().orEmpty()
                if (u.isNotBlank() && u != "#") out.add(u)
            }
        } else {
            resolvedText.lines().forEach { line ->
                val clean = line.trim()
                if (clean.isBlank()) return@forEach
                val urlPart = if ("::" in clean) clean.substringAfter("::").trim() else clean
                if (urlPart.isNotBlank() && urlPart != "#") {
                    out.add(urlPart)
                }
            }
        }
        return out.toList()
    }

    private fun expandTemplateUrl(
        rawSpec: String,
        key: String,
        page: Int,
        source: LegadoBookSource
    ): String {
        val (_, optJson) = splitUrlAndOptions(rawSpec)
        val charsetOpt = optJson?.let { rawOpt ->
            runCatching {
                ((json.parseToJsonElement(rawOpt) as? JsonObject)?.get("charset") as? JsonPrimitive)?.contentOrNull
            }.getOrNull()
        }
        val encodeCharset = normalizeCharsetName(charsetOpt) ?: "UTF-8"
        val encodedKey = runCatching { URLEncoder.encode(key, encodeCharset) }
            .getOrElse { URLEncoder.encode(key, "UTF-8") }

        // Legado conditional page syntax: <page1Part,pageNPart> (e.g. <,?page={{page}}>)
        val condPageRegex = Regex("""<([^,<>]*),([^<>]*)>""")
        var expanded = condPageRegex.replace(rawSpec) { match ->
            if (page <= 1) match.groupValues[1] else match.groupValues[2]
        }
        expanded = expanded
            .replace("{{key}}", encodedKey)
            .replace("{{page}}", page.toString())

        // Evaluate simple Legado {{...}} inline expressions (e.g. {{page - 1}}, {{(page-1)*20}})
        val exprRegex = Regex("""\{\{([^}]+)\}\}""")
        expanded = exprRegex.replace(expanded) { match ->
            val expr = match.groupValues[1].trim()
            val replacedExpr = expr
                .replace("page", page.toString())
                .replace("key", JSONObject.quote(key))
            runCatching {
                evalInlineJs(replacedExpr, "", source.bookSourceUrl, source).trim()
            }.getOrDefault(page.toString())
        }
        return expanded
    }

    private fun looksChineseSource(source: LegadoBookSource): Boolean {
        val sample = "${source.bookSourceName} ${source.bookSourceGroup.orEmpty()} ${source.exploreUrl.orEmpty()}"
        return sample.any { ch -> ch.code in 0x4E00..0x9FFF }
    }

    private fun splitUrlAndOptions(rawSpec: String): Pair<String, String?> {
        val idx = rawSpec.indexOf(",{")
        return if (idx > 0) {
            rawSpec.substring(0, idx) to rawSpec.substring(idx + 1)
        } else {
            rawSpec to null
        }
    }

    private fun parseHeadersJson(headerRaw: String?): Map<String, String> {
        if (headerRaw.isNullOrBlank()) return emptyMap()
        return runCatching {
            val obj = json.parseToJsonElement(headerRaw) as? JsonObject ?: return emptyMap()
            obj.entries.mapNotNull { (k, v) -> (v as? JsonPrimitive)?.contentOrNull?.let { k to it } }.toMap()
        }.getOrDefault(emptyMap())
    }

    private fun resolveUrl(baseUrl: String, target: String): String {
        val clean = target.trim()
        if (clean.startsWith("http://", true) || clean.startsWith("https://", true)) return clean
        if (clean.startsWith("//")) return "https:$clean"
        return runCatching { URI(baseUrl).resolve(clean).toString() }.getOrDefault(clean)
    }

    private fun cacheExplore(key: String, items: List<LegadoSearchBook>) {
        if (items.isNotEmpty()) {
            if (exploreCache.size > 60) exploreCache.clear()
            exploreCache[key] = System.currentTimeMillis() to items
        }
    }

    private companion object {
        private const val EXPLORE_CACHE_TTL_MS = 5 * 60_000L
        private const val EXPLORE_BUDGET_MS = 16_000L
        private const val EXPLORE_HARD_TIMEOUT_MS = 19_000L
        private const val MIN_STEP_BUDGET_MS = 2_000L
        private const val MAX_EXPLORE_CANDIDATES = 2
        private const val WAF_COOLDOWN_MS = 45_000L

        private val exploreCache = ConcurrentHashMap<String, Pair<Long, List<LegadoSearchBook>>>()
        private val workingExploreUrlBySource = ConcurrentHashMap<String, String>()
        private val wafCooldownUntil = ConcurrentHashMap<String, Long>()

        val DEFAULT_UA: String
            get() = KestrelCookieJar.getEffectiveUserAgent()

        val EXTRACTOR_TOKENS = setOf(
            "text",
            "own",
            "owntext",
            "html",
            "outerhtml",
            "all",
            "textnodes",
            "href",
            "src",
            "onclick",
            "value",
            "rel",
            "name",
            "style",
            "aria-label",
            "placeholder",
            "data-src",
            "data-original",
            "data-lazy-src",
            "data-lazy",
            "data-echo",
            "data-cfsrc",
            "data-url",
            "data-href",
            "data-id",
            "data-book-url",
            "data-bookid",
            "data-cover",
            "data-img",
            "data-srcset",
            "data-thumb",
            "srcset",
            "content",
            "title",
            "alt"
        )
    }
}
