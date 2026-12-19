// SPDX-License-Identifier: GPL-3.0-or-later
package com.kestrel.pluginhost.aniyomi

import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.util.Log
import com.hikari.app.HikariApp
import com.kestrel.core.di.IoDispatcher
import com.kestrel.core.network.KestrelCookieJar
import eu.kanade.tachiyomi.network.interceptor.CloudflareInterceptor
import com.kestrel.domain.model.MangaCatalogPage
import com.kestrel.domain.model.MangaChapter
import com.kestrel.domain.model.MangaDetails
import com.kestrel.domain.model.MangaExtensionMetadata
import com.kestrel.domain.model.MangaPage
import com.kestrel.domain.model.MangaSummary
import com.kestrel.domain.model.NovelChapterContent
import com.kestrel.domain.provider.MangaSourceProvider
import com.kestrel.pluginhost.mangafire.MangaFireV2Provider
import com.kestrel.pluginhost.nuvio.JsExecutionLane
import com.kestrel.pluginhost.nuvio.NuvioJsEngine
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.json.JSONArray
import org.json.JSONObject
import org.jsoup.Jsoup
import org.jsoup.nodes.Document
import org.koitharu.kotatsu.parsers.MangaLoaderContext
import org.koitharu.kotatsu.parsers.MangaParser
import org.koitharu.kotatsu.parsers.bitmap.Bitmap as KtBitmap
import org.koitharu.kotatsu.parsers.bitmap.Rect as KtRect
import org.koitharu.kotatsu.parsers.config.ConfigKey
import org.koitharu.kotatsu.parsers.config.MangaSourceConfig
import org.koitharu.kotatsu.parsers.model.ContentRating
import org.koitharu.kotatsu.parsers.model.ContentType
import org.koitharu.kotatsu.parsers.model.Manga as KtManga
import org.koitharu.kotatsu.parsers.model.MangaChapter as KtChapter
import org.koitharu.kotatsu.parsers.model.MangaListFilter
import org.koitharu.kotatsu.parsers.model.MangaPage as KtPage
import org.koitharu.kotatsu.parsers.model.MangaParserSource
import org.koitharu.kotatsu.parsers.model.MangaSource
import org.koitharu.kotatsu.parsers.model.SortOrder
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.URI
import java.net.URLEncoder
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import javax.inject.Inject
import javax.inject.Singleton

/**
 * Lightweight descriptor of a bundled official Kotatsu parser compiled inside `kotatsu-parsers`.
 */
data class BundledKotatsuSourceInfo(
    val enumName: String,
    val title: String,
    val lang: String,
    val contentType: String,
    val isNsfw: Boolean,
    val domain: String = ""
)

/**
 * Unified native runtime for:
 * 1. **LNReader v3 Novel Plugins** (`.js` CommonJS bundles from `lnreader-plugins`):
 *    Executes the real compiled LNReader v3 JavaScript plugin inside QuickJS via [NuvioJsEngine]
 *    with full `@libs/fetch` (including Cloudflare WebView retry), `htmlparser2`, Jsoup-backed
 *    `cheerio`, `@libs/novelStatus`, `@libs/filterInputs`, `@libs/isAbsoluteUrl`, `@libs/storage`,
 *    `dayjs`, `FormData`, `qs`, `url`, and `crypto-js` shims — matching LNReader's native execution.
 * 2. **Official Kotatsu Manga Parsers** (`org.koitharu.kotatsu:kotatsu-parsers` bundled library):
 *    Exposes ALL ~880+ non-broken [MangaParserSource] entries and executes each source's real
 *    [MangaParser] (`getList`, `getDetails`, `getPages`, `getPageUrl`, headers, cookies, JS eval,
 *    and Android Bitmap image descrambling) via [KestrelKotatsuLoaderContext].
 */
@Singleton
class LnReaderAndKotatsuRuntime @Inject constructor(
    private val okHttpClient: OkHttpClient,
    private val nuvioJsEngine: NuvioJsEngine,
    @IoDispatcher private val ioDispatcher: CoroutineDispatcher
) {
    private val novelPlugins = ConcurrentHashMap<String, LoadedNovelSource>()
    private val kotatsuProviders = ConcurrentHashMap<String, MangaSourceProvider>()

    private val kotatsuLoaderContext: KestrelKotatsuLoaderContext by lazy {
        KestrelKotatsuLoaderContext(
            baseClient = okHttpClient,
            nuvioJsEngine = nuvioJsEngine
        )
    }

    /**
     * Returns all official non-broken Kotatsu parsers bundled in `kotatsu-parsers` (~882+ sources).
     */
    fun listBundledKotatsuSources(): List<BundledKotatsuSourceInfo> {
        return MangaParserSource.entries
            .asSequence()
            .filterNot { it.isBroken }
            .sortedBy { it.title.lowercase(Locale.US) }
            .map { src ->
                val rawLocale = src.locale.trim()
                val lang = if (rawLocale.isBlank()) "ALL" else rawLocale.uppercase(Locale.US)
                BundledKotatsuSourceInfo(
                    enumName = src.name,
                    title = src.title,
                    lang = lang,
                    contentType = src.contentType.name.lowercase(Locale.US),
                    isNsfw = src.contentType == ContentType.HENTAI ||
                        src.contentType == ContentType.DOUJINSHI
                )
            }
            .toList()
    }

    fun registerNovelPlugin(metadata: MangaExtensionMetadata, jsFile: File): LoadedNovelSource {
        val baseUrl = metadata.sources.firstOrNull()?.baseUrl?.trimEnd('/').orEmpty()
            .ifBlank { extractSiteFromJs(jsFile) }
        val source = LoadedNovelSource(
            extensionId = metadata.id,
            sourceId = metadata.sources.firstOrNull()?.id ?: metadata.packageName,
            name = metadata.name,
            lang = metadata.lang,
            baseUrl = baseUrl,
            iconUrl = metadata.iconUrl,
            jsFile = jsFile,
            nuvioJsEngine = nuvioJsEngine,
            okHttpClient = okHttpClient,
            ioDispatcher = ioDispatcher
        )
        novelPlugins[metadata.id] = source
        return source
    }

    fun registerKotatsuParser(metadata: MangaExtensionMetadata, parserFile: File?): MangaSourceProvider {
        val parserSource = resolveKotatsuParserSource(metadata, parserFile)
        val sourceId = metadata.sources.firstOrNull()?.id ?: metadata.packageName
        val provider: MangaSourceProvider = if (parserSource != null) {
            RealKotatsuMangaSourceProvider(
                extensionId = metadata.id,
                sourceId = sourceId,
                parserSource = parserSource,
                loaderContext = kotatsuLoaderContext,
                ioDispatcher = ioDispatcher
            )
        } else {
            val extractedDomain = parserFile?.let { extractDomainFromKt(it) }
            val baseUrl = when {
                !extractedDomain.isNullOrBlank() -> "https://$extractedDomain"
                metadata.sources.firstOrNull()?.baseUrl?.isNotBlank() == true ->
                    metadata.sources.first().baseUrl.trimEnd('/')
                else -> "https://${metadata.name.lowercase(Locale.US).replace(" ", "")}.com"
            }
            FallbackKotatsuMangaSourceProvider(
                extensionId = metadata.id,
                sourceId = sourceId,
                name = metadata.name,
                lang = metadata.lang,
                baseUrl = baseUrl,
                okHttpClient = okHttpClient,
                ioDispatcher = ioDispatcher
            )
        }
        val effectiveProvider = if (MangaFireV2Provider.isMangaFireProvider(provider)) {
            MangaFireV2Provider(
                delegate = provider,
                baseClient = okHttpClient
            )
        } else {
            provider
        }
        kotatsuProviders[metadata.id] = effectiveProvider
        return effectiveProvider
    }

    fun unload(extensionId: String) {
        novelPlugins.remove(extensionId)
        kotatsuProviders.remove(extensionId)
    }

    fun isLoaded(extensionId: String): Boolean =
        novelPlugins.containsKey(extensionId) || kotatsuProviders.containsKey(extensionId)

    fun getAllNovelSources(): List<LoadedNovelSource> = novelPlugins.values.toList()

    fun findNovelSource(extensionId: String, sourceId: String): LoadedNovelSource? =
        novelPlugins[extensionId]
            ?: novelPlugins.values.firstOrNull { it.sourceId == sourceId }

    fun getAllKotatsuProviders(): List<MangaSourceProvider> = kotatsuProviders.values.toList()

    fun findKotatsuProvider(extensionId: String, sourceId: String): MangaSourceProvider? =
        kotatsuProviders[extensionId]
            ?: kotatsuProviders.values.firstOrNull { it.sourceId == sourceId }

    private fun resolveKotatsuParserSource(
        metadata: MangaExtensionMetadata,
        parserFile: File?
    ): MangaParserSource? {
        val candidates = buildList {
            if (metadata.apkUrl.startsWith("kotatsu://", ignoreCase = true)) {
                add(metadata.apkUrl.removePrefix("kotatsu://").trim())
            }
            if (parserFile != null && parserFile.exists()) {
                runCatching {
                    val txt = parserFile.readText().trim()
                    if (txt.length in 2..80 && !txt.contains('\n')) {
                        add(txt)
                    } else {
                        Regex("""KOTATSU_ENUM=([A-Z0-9_]+)""").find(txt)?.groupValues?.getOrNull(1)?.let { add(it) }
                    }
                }
            }
            val pkgParts = metadata.packageName.split(".")
            if (pkgParts.size >= 3 && pkgParts.first().equals("kotatsu", ignoreCase = true)) {
                add(pkgParts.last())
            } else if (pkgParts.size == 2 && pkgParts.first().equals("kotatsu", ignoreCase = true)) {
                add(pkgParts.last())
            }
            add(metadata.name)
        }

        val entries = MangaParserSource.entries
        for (raw in candidates) {
            val upper = raw.trim().uppercase(Locale.US)
            entries.firstOrNull { it.name == upper }?.let { return it }
        }
        val normName = normalizeKey(metadata.name)
        entries.firstOrNull { normalizeKey(it.title) == normName }?.let { return it }
        entries.firstOrNull { normalizeKey(it.name) == normName }?.let { return it }

        val pkgSlug = normalizeKey(metadata.packageName.substringAfterLast('.'))
        if (pkgSlug.isNotBlank()) {
            entries.firstOrNull { normalizeKey(it.name) == pkgSlug || normalizeKey(it.title) == pkgSlug }
                ?.let { return it }
        }
        return null
    }

    private fun normalizeKey(value: String): String =
        value.lowercase(Locale.US).replace(Regex("[^a-z0-9]"), "")

    private fun extractSiteFromJs(file: File): String {
        val text = runCatching { file.readText() }.getOrDefault("")
        val patterns = listOf(
            Regex("""sourceSite\s*:\s*["'](https?://[^"']+)["']"""),
            Regex("""site\s*[:=]\s*["'](https?://[^"']+)["']""")
        )
        for (p in patterns) {
            val found = p.find(text)?.groupValues?.getOrNull(1)?.trimEnd('/')
            if (!found.isNullOrBlank()) return found
        }
        return ""
    }

    private fun extractDomainFromKt(file: File): String? {
        val text = runCatching { file.readText() }.getOrDefault("")
        val patterns = listOf(
            Regex("""domain\s*=\s*"([^"]+)""""),
            Regex("""ConfigKey\.Domain\("([^"]+)""""),
            Regex("""baseUrl\s*=\s*"https?://([^/"']+)""")
        )
        for (p in patterns) {
            val found = p.find(text)?.groupValues?.getOrNull(1)?.trim()
            if (!found.isNullOrBlank() && "." in found) return found
        }
        return null
    }
}

// =====================================================================================
// 1. REAL LNREADER V3 JAVASCRIPT PLUGIN SOURCE (QuickJS + NuvioJsEngine)
// =====================================================================================

class LoadedNovelSource(
    val extensionId: String,
    val sourceId: String,
    val name: String,
    val lang: String,
    val baseUrl: String,
    val iconUrl: String?,
    private val jsFile: File,
    private val nuvioJsEngine: NuvioJsEngine,
    private val okHttpClient: OkHttpClient,
    private val ioDispatcher: CoroutineDispatcher
) {
    private val headers: Map<String, String> = mapOf(
        "User-Agent" to DEFAULT_UA,
        "Referer" to "${baseUrl.trimEnd('/')}/"
    )

    @Volatile
    private var cachedScriptCode: String? = null

    private val coverCache = ConcurrentHashMap<String, String>()

    // Fast bounded HTTP client for fallback HTML scraping so unreachable/blocked sites fail
    // quickly instead of hanging for 25-35s per candidate URL.
    private val fallbackClient: OkHttpClient by lazy {
        okHttpClient.newBuilder()
            .connectTimeout(6, TimeUnit.SECONDS)
            .readTimeout(8, TimeUnit.SECONDS)
            .writeTimeout(8, TimeUnit.SECONDS)
            .callTimeout(10, TimeUnit.SECONDS)
            .followRedirects(true)
            .followSslRedirects(true)
            .build()
    }

    private fun isFatalNetworkOrWafError(msg: String): Boolean {
        val low = msg.lowercase(Locale.US)
        return "cloudflare" in low ||
            "captcha" in low ||
            "just a moment" in low ||
            "timed out" in low ||
            "timeout" in low ||
            "unable to resolve host" in low ||
            "failed to connect" in low ||
            "connection refused" in low ||
            "reset by peer" in low ||
            "403" in low ||
            "503" in low
    }

    private fun readPluginScript(): String {
        cachedScriptCode?.let { return it }
        val text = runCatching { jsFile.readText() }.getOrDefault("")
        if (text.isNotBlank()) cachedScriptCode = text
        return text
    }

    suspend fun getPopular(page: Int, genreFilter: String? = null): Result<MangaCatalogPage> =
        fetchListing(page = page, showLatestNovels = false, genreFilter = genreFilter)

    suspend fun getLatest(page: Int): Result<MangaCatalogPage> =
        fetchListing(page = page, showLatestNovels = true, genreFilter = null)

    private suspend fun fetchListing(
        page: Int,
        showLatestNovels: Boolean,
        genreFilter: String?
    ): Result<MangaCatalogPage> =
        withContext(ioDispatcher) {
            runCatching {
                val script = readPluginScript()
                if (script.isNotBlank()) {
                    val genreJson = JSONObject.quote(genreFilter.orEmpty())
                    val latestLiteral = if (showLatestNovels) "true" else "false"
                    val callScript = """
                        (async function() {
                          try {
                            var plugin = __resolveLnPlugin();
                            if (!plugin || typeof plugin.popularNovels !== 'function') {
                              __nuvioResult({ error: 'Plugin exports no popularNovels()' });
                              return;
                            }
                            var siteBase = plugin.site || ${JSONObject.quote(baseUrl)};
                            globalThis.__lnSiteBase = siteBase;
                            var filters = __buildLnFilters(plugin.filters, $genreJson);
                            var list = await plugin.popularNovels($page, {
                              showLatestNovels: $latestLiteral,
                              filters: filters
                            });
                            if (!Array.isArray(list) || list.length === 0) {
                              if ($genreJson && typeof plugin.searchNovels === 'function') {
                                list = await plugin.searchNovels($genreJson, $page);
                              } else if (!$latestLiteral) {
                                list = await plugin.popularNovels($page, {
                                  showLatestNovels: true,
                                  filters: filters
                                });
                              }
                            }
                            var normalized = __normalizeNovelItems(list, siteBase);
                            __nuvioResult({
                              site: siteBase,
                              items: normalized
                            });
                          } catch (e) {
                            __nuvioResult({ error: String((e && e.message) || e || 'popularNovels failed') });
                          }
                        })();
                    """.trimIndent()

                    val res = nuvioJsEngine.evaluateCustomScript(
                        pluginId = extensionId,
                        scraperId = "ln_$sourceId",
                        setupScript = buildLnReaderSetupScript(baseUrl),
                        scriptCode = script,
                        callScript = callScript,
                        timeoutMs = 26_000L,
                        lane = JsExecutionLane.INTERACTIVE
                    )
                    val items = applyCachedCoversOnly(parseNovelItemsJson(res))
                    if (items.isNotEmpty()) {
                        return@runCatching MangaCatalogPage(items = items, hasNextPage = items.size >= 8)
                    }
                    val errMsg = res.optString("error").trim()
                    if (errMsg.isNotBlank()) {
                        Log.w(TAG, "LNReader JS popularNovels($name) error: $errMsg")
                        if (!isFatalNetworkOrWafError(errMsg)) {
                            val fb = runCatching { fallbackPopular(page) }.getOrNull()
                            if (fb != null && fb.items.isNotEmpty()) return@runCatching fb
                        }
                        error(errMsg)
                    }
                }
                fallbackPopular(page)
            }
        }

    /**
     * Applies any previously cached covers immediately in O(N) without firing blocking
     * per-item HTTP detail-page requests before catalog rendering.
     */
    private fun applyCachedCoversOnly(items: List<MangaSummary>): List<MangaSummary> {
        if (items.isEmpty()) return items
        return items.map { item ->
            val current = item.coverUrl?.takeIf { it.isNotBlank() }
            if (current != null) {
                coverCache[item.url] = current
                item
            } else {
                val cached = coverCache[item.url]
                if (!cached.isNullOrBlank()) item.copy(coverUrl = cached) else item
            }
        }
    }

    private fun fetchCoverFromDetailPage(siteBase: String, rawPath: String): String? {
        val fullUrl = resolveUrl(siteBase, rawPath)
        if (!fullUrl.startsWith("http://", ignoreCase = true) && !fullUrl.startsWith("https://", ignoreCase = true)) {
            return null
        }
        val doc = fetchDocument(fullUrl) ?: return null
        val og = doc.selectFirst("meta[property=og:image], meta[name=twitter:image]")
            ?.attr("content")?.trim()?.takeIf { it.isNotBlank() }
        if (og != null && !og.startsWith("data:", ignoreCase = true)) {
            return normalizeCoverUrl(siteBase, og)
        }
        val img = doc.selectFirst(
            "article img[src], .summary_image img, .novel-cover img, .book-cover img, .thumb img, .entry-content img"
        )
        val raw = listOf("data-src", "data-lazy-src", "data-original", "data-cfsrc", "src")
            .firstNotNullOfOrNull { attr ->
                img?.attr(attr)?.trim()?.takeIf {
                    it.isNotBlank() &&
                        !it.startsWith("data:", ignoreCase = true) &&
                        !it.contains("gravatar", ignoreCase = true) &&
                        !it.contains("avatar", ignoreCase = true)
                }
            } ?: return null
        return normalizeCoverUrl(siteBase, raw)
    }

    private fun isPlaceholderCover(url: String): Boolean {
        val low = url.lowercase()
        return low.contains("defaultcover") ||
            low.contains("covernotavailable") ||
            low.contains("no-cover") ||
            low.contains("nocover") ||
            low.startsWith("data:")
    }

    private fun normalizeCoverUrl(siteBase: String, raw: String): String? {
        val trimmed = raw.trim()
        if (trimmed.isBlank() || isPlaceholderCover(trimmed)) return null
        val resolved = resolveUrl(siteBase, trimmed)
        if (isPlaceholderCover(resolved)) return null
        return if (resolved.startsWith("http://", ignoreCase = true)) {
            "https://${resolved.removePrefix("http://")}"
        } else {
            resolved
        }
    }

    suspend fun search(query: String, page: Int): Result<MangaCatalogPage> =
        withContext(ioDispatcher) {
            val trimmed = query.trim()
            if (trimmed.startsWith("genre:", ignoreCase = true)) {
                val genreName = trimmed.substringAfter(":").trim()
                return@withContext getPopular(page = page, genreFilter = genreName)
            }
            runCatching {
                val script = readPluginScript()
                if (script.isNotBlank()) {
                    val qJson = JSONObject.quote(trimmed)
                    val callScript = """
                        (async function() {
                          try {
                            var plugin = __resolveLnPlugin();
                            if (!plugin || typeof plugin.searchNovels !== 'function') {
                              __nuvioResult({ error: 'Plugin exports no searchNovels()' });
                              return;
                            }
                            var siteBase = plugin.site || ${JSONObject.quote(baseUrl)};
                            globalThis.__lnSiteBase = siteBase;
                            var list = await plugin.searchNovels($qJson, $page);
                            __nuvioResult({
                              site: siteBase,
                              items: __normalizeNovelItems(list, siteBase)
                            });
                          } catch (e) {
                            __nuvioResult({ error: String((e && e.message) || e || 'searchNovels failed') });
                          }
                        })();
                    """.trimIndent()

                    val res = nuvioJsEngine.evaluateCustomScript(
                        pluginId = extensionId,
                        scraperId = "ln_$sourceId",
                        setupScript = buildLnReaderSetupScript(baseUrl),
                        scriptCode = script,
                        callScript = callScript,
                        timeoutMs = 26_000L,
                        lane = JsExecutionLane.INTERACTIVE
                    )
                    val items = applyCachedCoversOnly(parseNovelItemsJson(res))
                    if (items.isNotEmpty()) {
                        return@runCatching MangaCatalogPage(items = items, hasNextPage = items.size >= 8)
                    }
                    val errMsg = res.optString("error").trim()
                    if (errMsg.isNotBlank()) {
                        Log.w(TAG, "LNReader JS searchNovels($name) error: $errMsg")
                        if (isFatalNetworkOrWafError(errMsg)) {
                            error(errMsg)
                        }
                    }
                }
                fallbackSearch(trimmed, page)
            }
        }

    suspend fun loadDetails(novelUrl: String): Result<MangaDetails> = withContext(ioDispatcher) {
        runCatching {
            val script = readPluginScript()
            if (script.isNotBlank()) {
                val pathArg = JSONObject.quote(novelUrl)
                val callScript = """
                    (async function() {
                      try {
                        var plugin = __resolveLnPlugin();
                        if (!plugin) {
                          __nuvioResult({ error: 'LNReader plugin failed to load' });
                          return;
                        }
                        var fn = plugin.parseNovel || plugin.parseNovelAndChapters;
                        if (typeof fn !== 'function') {
                          __nuvioResult({ error: 'Plugin exports no parseNovel()' });
                          return;
                        }
                        var siteBase = plugin.site || ${JSONObject.quote(baseUrl)};
                        globalThis.__lnSiteBase = siteBase;
                        var novelPath = __toPluginPath($pathArg, siteBase);
                        var detail = await fn.call(plugin, novelPath);
                        if (!detail) {
                          __nuvioResult({ error: 'Plugin returned empty novel details' });
                          return;
                        }
                        var rawChapters = Array.isArray(detail.chapters) ? detail.chapters : [];
                        var outChapters = [];
                        for (var i = 0; i < rawChapters.length; i++) {
                          var ch = rawChapters[i];
                          if (!ch) continue;
                          var chPath = String(ch.path || ch.url || '').trim();
                          var chName = String(ch.name || ('Chapter ' + (i + 1))).trim();
                          if (!chPath) continue;
                          outChapters.push({
                            name: chName,
                            path: chPath,
                            chapterNumber: typeof ch.chapterNumber === 'number' ? ch.chapterNumber : (i + 1),
                            releaseTime: ch.releaseTime ? String(ch.releaseTime) : ''
                          });
                        }
                        var genresList = [];
                        if (Array.isArray(detail.genres)) {
                          genresList = detail.genres.map(function(g){ return String(g || '').trim(); });
                        } else if (typeof detail.genres === 'string') {
                          genresList = detail.genres.split(/[,;|]/).map(function(g){ return g.trim(); });
                        }
                        genresList = genresList.filter(function(g){ return g.length > 0 && g !== ','; });
                        __nuvioResult({
                          site: siteBase,
                          path: String(detail.path || novelPath),
                          name: String(detail.name || '').trim(),
                          cover: detail.cover ? __absUrl(siteBase, String(detail.cover)) : '',
                          summary: String(detail.summary || '').trim(),
                          author: String(detail.author || '').replace(/\s+/g, ' ').trim(),
                          artist: String(detail.artist || '').replace(/\s+/g, ' ').trim(),
                          status: String(detail.status || '').trim(),
                          genres: genresList,
                          chapters: outChapters
                        });
                      } catch (e) {
                        __nuvioResult({ error: String((e && e.message) || e || 'parseNovel failed') });
                      }
                    })();
                """.trimIndent()

                val res = nuvioJsEngine.evaluateCustomScript(
                    pluginId = extensionId,
                    scraperId = "ln_$sourceId",
                    setupScript = buildLnReaderSetupScript(baseUrl),
                    scriptCode = script,
                    callScript = callScript,
                    timeoutMs = 35_000L,
                    lane = JsExecutionLane.INTERACTIVE
                )

                val errMsg = res.optString("error").trim()
                val title = res.optString("name").trim()
                val chArr = res.optJSONArray("chapters")
                if (errMsg.isBlank() && (title.isNotBlank() || (chArr != null && chArr.length() > 0))) {
                    val effectiveSite = res.optString("site").trim().ifBlank { baseUrl }
                    val effectiveHeaders = buildHeaders(effectiveSite)
                    val resolvedPath = res.optString("path").trim().ifBlank { novelUrl }
                    val cover = res.optString("cover").trim().takeIf { it.isNotBlank() }
                        ?.let { resolveUrl(effectiveSite, it) }
                    val author = res.optString("author").trim().takeIf { it.isNotBlank() }
                    val artist = res.optString("artist").trim().takeIf { it.isNotBlank() }
                    val status = res.optString("status").trim().takeIf { it.isNotBlank() }
                    val description = res.optString("summary").trim()
                    val genres = buildList {
                        val gArr = res.optJSONArray("genres")
                        if (gArr != null) {
                            for (i in 0 until gArr.length()) {
                                val g = gArr.optString(i).trim()
                                if (g.isNotBlank() && g != ",") add(g)
                            }
                        }
                    }.distinct().take(12)

                    val chapters = buildList {
                        if (chArr != null) {
                            for (i in 0 until chArr.length()) {
                                val obj = chArr.optJSONObject(i) ?: continue
                                val chPath = obj.optString("path").trim()
                                val chName = obj.optString("name").trim().ifBlank { "Chapter ${i + 1}" }
                                if (chPath.isBlank()) continue
                                val num = obj.optDouble("chapterNumber", (i + 1).toDouble()).toFloat()
                                add(
                                    MangaChapter(
                                        id = stableHash("$sourceId:$chPath"),
                                        name = chName,
                                        url = chPath,
                                        chapterNumber = num
                                    )
                                )
                            }
                        }
                    }.distinctBy { it.url }

                    val summary = MangaSummary(
                        id = stableHash("$sourceId:$resolvedPath"),
                        extensionId = extensionId,
                        sourceId = sourceId,
                        sourceName = name,
                        title = title.ifBlank { "Untitled Novel" },
                        url = resolvedPath,
                        coverUrl = cover,
                        coverHeaders = effectiveHeaders,
                        author = author,
                        status = status,
                        description = description,
                        rating = 4.7
                    )
                    return@runCatching MangaDetails(
                        summary = summary,
                        description = description,
                        artist = artist,
                        genres = genres,
                        chapters = chapters
                    )
                }
                if (errMsg.isNotBlank()) {
                    Log.w(TAG, "LNReader JS parseNovel($name) error: $errMsg")
                }
            }
            fallbackLoadDetails(novelUrl)
        }
    }

    suspend fun loadChapterContent(chapter: MangaChapter): Result<NovelChapterContent> =
        withContext(ioDispatcher) {
            runCatching {
                val script = readPluginScript()
                if (script.isNotBlank()) {
                    val pathArg = JSONObject.quote(chapter.url)
                    val callScript = """
                        (async function() {
                          try {
                            var plugin = __resolveLnPlugin();
                            if (!plugin || typeof plugin.parseChapter !== 'function') {
                              __nuvioResult({ error: 'Plugin exports no parseChapter()' });
                              return;
                            }
                            var siteBase = plugin.site || ${JSONObject.quote(baseUrl)};
                            globalThis.__lnSiteBase = siteBase;
                            var chPath = __toPluginPath($pathArg, siteBase);
                            var html = await plugin.parseChapter(chPath);
                            __nuvioResult({
                              site: siteBase,
                              html: typeof html === 'string' ? html : ''
                            });
                          } catch (e) {
                            __nuvioResult({ error: String((e && e.message) || e || 'parseChapter failed') });
                          }
                        })();
                    """.trimIndent()

                    val res = nuvioJsEngine.evaluateCustomScript(
                        pluginId = extensionId,
                        scraperId = "ln_$sourceId",
                        setupScript = buildLnReaderSetupScript(baseUrl),
                        scriptCode = script,
                        callScript = callScript,
                        timeoutMs = 30_000L,
                        lane = JsExecutionLane.INTERACTIVE
                    )
                    val rawHtml = res.optString("html")
                    if (rawHtml.isNotBlank()) {
                        val paragraphs = extractReadableParagraphsFromHtml(rawHtml)
                        if (paragraphs.isNotEmpty()) {
                            return@runCatching buildNovelChapterContent(chapter, paragraphs)
                        }
                    }
                    val errMsg = res.optString("error").trim()
                    if (errMsg.isNotBlank()) {
                        Log.w(TAG, "LNReader JS parseChapter($name) error: $errMsg")
                    }
                }
                fallbackLoadChapterContent(chapter)
            }
        }

    private fun parseNovelItemsJson(res: JSONObject): List<MangaSummary> {
        val effectiveSite = res.optString("site").trim().ifBlank { baseUrl }
        val effectiveHeaders = buildHeaders(effectiveSite)
        val arr = res.optJSONArray("items") ?: return emptyList()
        val out = ArrayList<MangaSummary>(arr.length())
        for (i in 0 until arr.length()) {
            val obj = arr.optJSONObject(i) ?: continue
            val itemName = obj.optString("name").trim()
            val itemPath = obj.optString("path").trim()
            if (itemName.isBlank() || itemPath.isBlank()) continue
            val cover = normalizeCoverUrl(effectiveSite, obj.optString("cover"))
            out.add(
                MangaSummary(
                    id = stableHash("$sourceId:$itemPath"),
                    extensionId = extensionId,
                    sourceId = sourceId,
                    sourceName = name,
                    title = itemName,
                    url = itemPath,
                    coverUrl = cover,
                    coverHeaders = effectiveHeaders,
                    rating = 4.6
                )
            )
        }
        return out.distinctBy { it.url }
    }

    private fun buildHeaders(site: String): Map<String, String> {
        val clean = site.trimEnd('/')
        val ua = KestrelCookieJar.getEffectiveUserAgent(clean.ifBlank { baseUrl })
        return if (clean.startsWith("http://", ignoreCase = true) || clean.startsWith("https://", ignoreCase = true)) {
            mapOf(
                "User-Agent" to ua,
                "Referer" to "$clean/"
            )
        } else {
            mapOf("User-Agent" to ua)
        }
    }

    private fun extractReadableParagraphsFromHtml(rawHtml: String): List<String> {
        val doc = Jsoup.parseBodyFragment(rawHtml)
        doc.select("script, style, iframe, noscript, .ads, .advertisement, .unlock-buttons").remove()
        // Convert <br> tags into explicit newline tokens so single-block novels keep paragraph breaks
        doc.select("br").after("\n")
        val pNodes = doc.select("p")
        val fromP = pNodes.flatMap { p ->
            p.wholeText().split(Regex("\\r?\\n+")).map { it.trim() }
        }.filter { it.length > 1 }
        if (fromP.size >= 2) return fromP

        val fromBlocks = doc.select("div, li, h1, h2, h3, h4")
            .filter { el -> el.select("p, div").size <= 1 }
            .flatMap { el -> el.wholeText().split(Regex("\\r?\\n+")).map { it.trim() } }
            .filter { it.length > 1 }
        if (fromBlocks.size >= 2) return fromBlocks

        return doc.body().wholeText()
            .split(Regex("\\r?\\n+"))
            .map { it.trim() }
            .filter { it.length > 1 }
    }

    private fun buildNovelChapterContent(
        chapter: MangaChapter,
        paragraphs: List<String>
    ): NovelChapterContent {
        val heading = chapter.name.trim().ifBlank { "Chapter" }
        val numberMatch = Regex("""Chapter\s+\d+(?:\.\d+)?""", RegexOption.IGNORE_CASE).find(heading)
        val numberLabel = numberMatch?.value ?: if (chapter.chapterNumber > 0f) {
            "Chapter ${chapter.chapterNumber.toInt()}"
        } else {
            "Chapter"
        }
        val cleanTitle = heading
            .replace(Regex("""^Chapter\s+\d+(?:\.\d+)?\s*[:\-–—]?\s*""", RegexOption.IGNORE_CASE), "")
            .trim()
            .ifBlank { heading }
        return NovelChapterContent(
            chapterId = chapter.id,
            chapterTitle = cleanTitle,
            chapterNumberLabel = numberLabel,
            paragraphs = paragraphs.ifEmpty {
                listOf("No readable text paragraphs were returned by this source for this chapter.")
            }
        )
    }

    // ---- Fallback direct Jsoup scraping (used only if a plugin JS file is missing/broken) ----

    private fun fallbackPopular(page: Int): MangaCatalogPage {
        require(baseUrl.isNotBlank()) { "$name has no configured site URL" }
        val candidates = listOf(
            "$baseUrl/novel/?m_orderby=views&page=$page",
            "$baseUrl/novels/?page=$page",
            "$baseUrl/page/$page/",
            baseUrl
        )
        var items: List<MangaSummary> = emptyList()
        for (url in candidates) {
            val doc = fetchDocument(url) ?: continue
            items = extractNovelCards(doc)
            if (items.isNotEmpty()) break
        }
        return MangaCatalogPage(items = items, hasNextPage = items.size >= 8)
    }

    private fun fallbackSearch(query: String, page: Int): MangaCatalogPage {
        require(baseUrl.isNotBlank()) { "$name has no configured site URL" }
        val q = URLEncoder.encode(query.trim(), "UTF-8")
        val candidates = listOf(
            "$baseUrl/?s=$q&post_type=wp-manga&paged=$page",
            "$baseUrl/?s=$q&paged=$page",
            "$baseUrl/search?keyword=$q&page=$page"
        )
        var items: List<MangaSummary> = emptyList()
        for (url in candidates) {
            val doc = fetchDocument(url) ?: continue
            items = extractNovelCards(doc)
            if (items.isNotEmpty()) break
        }
        return MangaCatalogPage(items = items, hasNextPage = items.size >= 8)
    }

    private fun fallbackLoadDetails(novelUrl: String): MangaDetails {
        val fullUrl = resolveUrl(baseUrl, novelUrl)
        val doc = fetchDocument(fullUrl) ?: error("Unable to reach $fullUrl")
        val title = doc.selectFirst("h1, .post-title h1, .novel-title, .entry-title")?.text()?.trim()
            .orEmpty().ifBlank { doc.title().substringBefore(" - ").trim() }
        val cover = doc.selectFirst(
            ".summary_image img, .novel-cover img, .thumb img, .book-cover img, meta[property=og:image]"
        )?.let { el ->
            if (el.tagName() == "meta") el.attr("content")
            else el.attr("data-src").ifBlank { el.attr("src") }
        }?.takeIf { it.isNotBlank() }?.let { resolveUrl(baseUrl, it) }

        val description = doc.select(
            ".summary__content p, .description-summary p, .entry-content p, .synopsis p, #editdescription p"
        ).joinToString("\n\n") { it.text().trim() }.ifBlank {
            doc.selectFirst("meta[name=description]")?.attr("content").orEmpty()
        }
        val genres = doc.select(".genres-content a, .genxed a, .categories a, .tags a")
            .map { it.text().trim() }
            .filter { it.isNotBlank() }
            .distinct()
            .take(8)
        val author = doc.selectFirst(".author-content a, .author a, [itemprop=author]")?.text()?.trim()
        val chapters = doc.select(
            "li.wp-manga-chapter a, .eplister li a, .chapter-list a, ul.list-chapter li a, .chapters a"
        ).mapIndexedNotNull { idx, a ->
            val href = a.attr("href").trim()
            val chTitle = a.text().trim()
            if (href.isBlank() || chTitle.isBlank()) return@mapIndexedNotNull null
            val resolved = resolveUrl(baseUrl, href)
            MangaChapter(
                id = stableHash("$sourceId:$resolved"),
                name = chTitle,
                url = resolved,
                chapterNumber = (idx + 1).toFloat()
            )
        }.distinctBy { it.url }

        val summary = MangaSummary(
            id = stableHash("$sourceId:$fullUrl"),
            extensionId = extensionId,
            sourceId = sourceId,
            sourceName = name,
            title = title,
            url = fullUrl,
            coverUrl = cover,
            coverHeaders = headers,
            author = author,
            description = description,
            rating = 4.7
        )
        return MangaDetails(summary = summary, description = description, genres = genres, chapters = chapters)
    }

    private fun fallbackLoadChapterContent(chapter: MangaChapter): NovelChapterContent {
        val fullUrl = resolveUrl(baseUrl, chapter.url)
        val doc = fetchDocument(fullUrl) ?: error("Unable to fetch chapter from $fullUrl")
        doc.select("script, style, nav, header, footer, aside, .ads, .advertisement, .share, .comments").remove()
        val contentRoot = doc.selectFirst(
            ".reading-content, .text-left, #chapter-content, .chapter-content, .epcontent, .entry-content, article"
        ) ?: doc.body()
        val paragraphs = extractReadableParagraphsFromHtml(contentRoot.html())
        return buildNovelChapterContent(chapter, paragraphs)
    }

    private fun extractNovelCards(doc: Document): List<MangaSummary> {
        val selectors = listOf(
            ".list-novel .row",
            ".col-novel-main .list-novel .row",
            ".page-item-detail",
            ".c-tabs-item__content",
            ".bsx",
            ".novel-item",
            ".book-item",
            ".book-list li",
            "article"
        )
        val elements = selectors.asSequence()
            .map { doc.select(it) }
            .firstOrNull { it.isNotEmpty() }
            ?: return emptyList()

        return elements.mapNotNull { card ->
            val link = card.selectFirst(".novel-title a, h3.novel-title a, h3 a, h4 a, .post-title a, a[title], a[href]") ?: return@mapNotNull null
            val href = link.attr("href").trim().takeIf { it.isNotBlank() } ?: return@mapNotNull null
            val title = link.attr("title").ifBlank { link.text() }.trim().takeIf { it.isNotBlank() }
                ?: return@mapNotNull null
            val img = card.selectFirst("img.cover, .cover img, img")
            val rawCover = listOf(
                "data-src",
                "data-original",
                "data-lazy-src",
                "data-cfsrc",
                "data-echo",
                "src"
            ).firstNotNullOfOrNull { attr ->
                img?.attr(attr)?.trim()?.takeIf {
                    it.isNotBlank() && !it.startsWith("data:image/svg+xml", ignoreCase = true)
                }
            }
            val cover = rawCover?.let { resolveUrl(baseUrl, it) }
            val fullUrl = resolveUrl(baseUrl, href)
            MangaSummary(
                id = stableHash("$sourceId:$fullUrl"),
                extensionId = extensionId,
                sourceId = sourceId,
                sourceName = name,
                title = title,
                url = fullUrl,
                coverUrl = cover,
                coverHeaders = headers,
                rating = 4.6
            )
        }.distinctBy { it.url }.take(30)
    }

    private fun fetchDocument(url: String): Document? {
        val req = Request.Builder()
            .url(url)
            .header("User-Agent", DEFAULT_UA)
            .header("Referer", "$baseUrl/")
            .build()
        return runCatching {
            fallbackClient.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) return null
                val html = resp.body?.string().orEmpty()
                if (html.isBlank()) null else Jsoup.parse(html, url)
            }
        }.getOrNull()
    }
}

// =====================================================================================
// 2. REAL KOTATSU PARSERS RUNTIME (org.koitharu.kotatsu.parsers)
// =====================================================================================

private class InMemoryKotatsuCookieJar : CookieJar {
    private val store = ConcurrentHashMap<String, MutableList<Cookie>>()

    override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {
        if (cookies.isEmpty()) return
        val key = url.host.lowercase(Locale.US)
        val bucket = store.getOrPut(key) { mutableListOf() }
        synchronized(bucket) {
            cookies.forEach { incoming ->
                bucket.removeAll { it.name == incoming.name && it.path == incoming.path }
                if (incoming.expiresAt > System.currentTimeMillis()) {
                    bucket.add(incoming)
                }
            }
        }
    }

    override fun loadForRequest(url: HttpUrl): List<Cookie> {
        val now = System.currentTimeMillis()
        val result = ArrayList<Cookie>()
        store.forEach { (_, bucket) ->
            synchronized(bucket) {
                bucket.removeAll { it.expiresAt <= now }
                bucket.forEach { cookie ->
                    if (cookie.matches(url)) result.add(cookie)
                }
            }
        }
        return result
    }
}

private class AndroidKotatsuBitmap(
    val bitmap: android.graphics.Bitmap
) : KtBitmap {
    override val width: Int get() = bitmap.width
    override val height: Int get() = bitmap.height

    override fun drawBitmap(sourceBitmap: KtBitmap, src: KtRect, dst: KtRect) {
        val srcAndroid = (sourceBitmap as? AndroidKotatsuBitmap)?.bitmap ?: return
        val canvas = Canvas(bitmap)
        val srcRect = android.graphics.Rect(src.left, src.top, src.right, src.bottom)
        val dstRect = android.graphics.Rect(dst.left, dst.top, dst.right, dst.bottom)
        canvas.drawBitmap(srcAndroid, srcRect, dstRect, null)
    }
}

private class DefaultKotatsuSourceConfig : MangaSourceConfig {
    override fun <T> get(key: ConfigKey<T>): T = key.defaultValue
}

private class KestrelKotatsuLoaderContext(
    baseClient: OkHttpClient,
    private val nuvioJsEngine: NuvioJsEngine
) : MangaLoaderContext() {

    override val cookieJar: CookieJar = KestrelCookieJar

    override val httpClient: OkHttpClient = baseClient.newBuilder()
        .cookieJar(KestrelCookieJar)
        .retryOnConnectionFailure(true)
        .followRedirects(true)
        .followSslRedirects(true)
        .apply {
            val ctx = HikariApp.mainActivity ?: HikariApp.instance
            if (ctx != null && interceptors().none { it is CloudflareInterceptor }) {
                addInterceptor(
                    CloudflareInterceptor(ctx) { KestrelCookieJar.getEffectiveUserAgent() }
                )
            }
        }
        .build()

    private val configs = ConcurrentHashMap<String, MangaSourceConfig>()

    override fun getConfig(source: MangaSource): MangaSourceConfig =
        configs.getOrPut(source.name) { DefaultKotatsuSourceConfig() }

    override fun getDefaultUserAgent(): String = KestrelCookieJar.getEffectiveUserAgent()

    @Deprecated("Provide a base url")
    override suspend fun evaluateJs(script: String): String? = evaluateJs("", script, 12_000L)

    override suspend fun evaluateJs(baseUrl: String, script: String, timeout: Long): String? {
        val callScript = """
            (async function() {
              try {
                var val = await (async function() { return ($script); })();
                __nuvioResult({ value: val === undefined || val === null ? null : String(val) });
              } catch (e) {
                try {
                  var res = eval(${JSONObject.quote(script)});
                  __nuvioResult({ value: res === undefined || res === null ? null : String(res) });
                } catch (e2) {
                  __nuvioResult({ error: String(e2) });
                }
              }
            })();
        """.trimIndent()
        val out = runCatching {
            nuvioJsEngine.evaluateCustomScript(
                pluginId = "kotatsu_eval",
                scraperId = "kotatsu_js",
                setupScript = "",
                scriptCode = "",
                callScript = callScript,
                timeoutMs = timeout.coerceIn(2_000L, 30_000L),
                lane = JsExecutionLane.INTERACTIVE
            )
        }.getOrNull() ?: return null
        return if (out.isNull("value")) null else out.optString("value")
    }

    override fun createBitmap(width: Int, height: Int): KtBitmap {
        val bmp = android.graphics.Bitmap.createBitmap(
            width.coerceAtLeast(1),
            height.coerceAtLeast(1),
            android.graphics.Bitmap.Config.ARGB_8888
        )
        return AndroidKotatsuBitmap(bmp)
    }

    override fun redrawImageResponse(
        response: Response,
        redraw: (image: KtBitmap) -> KtBitmap
    ): Response {
        val body = response.body ?: return response
        val rawBytes = runCatching { body.bytes() }.getOrNull() ?: return response
        val decoded = BitmapFactory.decodeByteArray(rawBytes, 0, rawBytes.size)
            ?: return response.newBuilder()
                .body(rawBytes.toResponseBody(body.contentType()))
                .build()
        return try {
            val wrapped = AndroidKotatsuBitmap(decoded)
            val resultBmp = redraw(wrapped)
            val androidOut = (resultBmp as? AndroidKotatsuBitmap)?.bitmap ?: decoded
            val baos = ByteArrayOutputStream()
            androidOut.compress(android.graphics.Bitmap.CompressFormat.JPEG, 92, baos)
            if (androidOut !== decoded) androidOut.recycle()
            decoded.recycle()
            response.newBuilder()
                .body(baos.toByteArray().toResponseBody("image/jpeg".toMediaTypeOrNull()))
                .build()
        } catch (_: Throwable) {
            decoded.recycle()
            response.newBuilder()
                .body(rawBytes.toResponseBody(body.contentType()))
                .build()
        }
    }
}

/**
 * Real Kotatsu [MangaSourceProvider] backed directly by `org.koitharu.kotatsu.parsers.MangaParser`.
 */
class RealKotatsuMangaSourceProvider(
    override val extensionId: String,
    override val sourceId: String,
    private val parserSource: MangaParserSource,
    private val loaderContext: MangaLoaderContext,
    private val ioDispatcher: CoroutineDispatcher
) : MangaSourceProvider {

    private val parser: MangaParser by lazy {
        loaderContext.newParserInstance(parserSource)
    }

    private val mangaCache = ConcurrentHashMap<String, KtManga>()
    private val chapterCache = ConcurrentHashMap<String, KtChapter>()

    override val name: String = parserSource.title
    override val lang: String = parserSource.locale.ifBlank { "all" }
    override val baseUrl: String
        get() = runCatching { "https://${parser.domain}" }
            .getOrDefault("https://${parserSource.name.lowercase(Locale.US)}.com")

    override val supportsLatest: Boolean
        get() = runCatching {
            val orders = parser.availableSortOrders
            SortOrder.UPDATED in orders || SortOrder.NEWEST in orders || SortOrder.ADDED in orders
        }.getOrDefault(true)

    private fun buildHeadersMap(): Map<String, String> {
        val out = LinkedHashMap<String, String>()
        out["User-Agent"] = KestrelCookieJar.getEffectiveUserAgent(baseUrl)
        runCatching {
            val h = parser.getRequestHeaders()
            for (i in 0 until h.size) {
                out[h.name(i)] = h.value(i)
            }
        }
        if (out.keys.none { it.equals("Referer", ignoreCase = true) }) {
            out["Referer"] = "${baseUrl.trimEnd('/')}/"
        }
        return out
    }

    private fun pickPopularSortOrder(): SortOrder {
        val orders = parser.availableSortOrders
        return listOf(
            SortOrder.POPULARITY,
            SortOrder.POPULARITY_WEEK,
            SortOrder.POPULARITY_MONTH,
            SortOrder.RATING,
            SortOrder.UPDATED,
            SortOrder.NEWEST,
            SortOrder.ALPHABETICAL
        ).firstOrNull { it in orders } ?: orders.firstOrNull() ?: SortOrder.POPULARITY
    }

    private fun pickLatestSortOrder(): SortOrder {
        val orders = parser.availableSortOrders
        return listOf(
            SortOrder.UPDATED,
            SortOrder.NEWEST,
            SortOrder.ADDED,
            SortOrder.POPULARITY
        ).firstOrNull { it in orders } ?: orders.firstOrNull() ?: SortOrder.UPDATED
    }

    private fun pickSearchSortOrder(): SortOrder {
        val orders = parser.availableSortOrders
        return listOf(
            SortOrder.RELEVANCE,
            SortOrder.POPULARITY,
            SortOrder.UPDATED,
            SortOrder.ALPHABETICAL
        ).firstOrNull { it in orders } ?: orders.firstOrNull() ?: SortOrder.POPULARITY
    }

    private fun mapKtManga(m: KtManga, hdrs: Map<String, String>): MangaSummary {
        mangaCache[m.url] = m
        if (m.publicUrl.isNotBlank()) mangaCache[m.publicUrl] = m
        val cover = (m.largeCoverUrl ?: m.coverUrl)?.takeIf { it.isNotBlank() }
        val ratingOut = if (m.rating in 0.01f..1.0f) (m.rating * 5.0) else null
        return MangaSummary(
            id = stableHash("$sourceId:${m.url}"),
            extensionId = extensionId,
            sourceId = sourceId,
            sourceName = name,
            title = m.title.trim().ifBlank { "Untitled" },
            url = m.url,
            coverUrl = cover,
            coverHeaders = hdrs,
            author = m.authors.firstOrNull(),
            status = m.state?.name?.lowercase(Locale.US)?.replaceFirstChar { it.uppercase() },
            description = m.description?.let { Jsoup.parse(it).text().trim() },
            rating = ratingOut
        )
    }

    override suspend fun getPopular(page: Int): Result<MangaCatalogPage> = withContext(ioDispatcher) {
        runCatching {
            val offset = ((page - 1).coerceAtLeast(0)) * 20
            val list = parser.getList(offset, pickPopularSortOrder(), MangaListFilter.EMPTY)
            val hdrs = buildHeadersMap()
            val items = list.map { mapKtManga(it, hdrs) }.distinctBy { it.url }
            MangaCatalogPage(items = items, hasNextPage = items.size >= 10)
        }
    }

    override suspend fun getLatest(page: Int): Result<MangaCatalogPage> = withContext(ioDispatcher) {
        runCatching {
            val offset = ((page - 1).coerceAtLeast(0)) * 20
            val list = parser.getList(offset, pickLatestSortOrder(), MangaListFilter.EMPTY)
            val hdrs = buildHeadersMap()
            val items = list.map { mapKtManga(it, hdrs) }.distinctBy { it.url }
            MangaCatalogPage(items = items, hasNextPage = items.size >= 10)
        }
    }

    override suspend fun search(query: String, page: Int): Result<MangaCatalogPage> = withContext(ioDispatcher) {
        runCatching {
            val offset = ((page - 1).coerceAtLeast(0)) * 20
            val list = parser.getList(offset, pickSearchSortOrder(), MangaListFilter(query = query.trim()))
            val hdrs = buildHeadersMap()
            val items = list.map { mapKtManga(it, hdrs) }.distinctBy { it.url }
            MangaCatalogPage(items = items, hasNextPage = items.size >= 10)
        }
    }

    override suspend fun getDetails(manga: MangaSummary): Result<MangaDetails> = withContext(ioDispatcher) {
        runCatching {
            val seed = mangaCache[manga.url] ?: reconstructKtManga(manga)
            val detailed = parser.getDetails(seed)
            mangaCache[detailed.url] = detailed
            if (detailed.publicUrl.isNotBlank()) mangaCache[detailed.publicUrl] = detailed
            val hdrs = buildHeadersMap()

            val chapters = detailed.chapters.orEmpty().mapIndexed { idx, ch ->
                val chId = stableHash("$sourceId:${ch.id}:${ch.url}")
                chapterCache[ch.url] = ch
                chapterCache[chId] = ch
                val displayName = ch.title?.trim()?.takeIf { it.isNotBlank() } ?: buildString {
                    if (ch.volume > 0) append("Vol. ${ch.volume} ")
                    if (ch.number > 0f) {
                        val numStr = if (ch.number % 1f == 0f) ch.number.toInt().toString() else ch.number.toString()
                        append("Chapter $numStr")
                    } else {
                        append("Chapter ${idx + 1}")
                    }
                }
                MangaChapter(
                    id = chId,
                    name = displayName,
                    url = ch.url,
                    chapterNumber = if (ch.number > 0f) ch.number else (idx + 1).toFloat(),
                    scanlator = ch.scanlator,
                    dateUploadEpochMs = ch.uploadDate
                )
            }

            val cleanDesc = detailed.description
                ?.let { Jsoup.parse(it).wholeText().replace(Regex("\\n{3,}"), "\n\n").trim() }
                .orEmpty()

            val ktAuthor = detailed.authors.joinToString(", ").takeIf { it.isNotBlank() }
            val ktStatus = detailed.state?.name?.lowercase(Locale.US)?.replaceFirstChar { it.uppercase() }
            val baseSummary = mapKtManga(detailed, hdrs)
            val summary = baseSummary.copy(
                description = cleanDesc,
                author = ktAuthor ?: baseSummary.author,
                status = ktStatus ?: baseSummary.status
            )
            MangaDetails(
                summary = summary,
                description = cleanDesc,
                genres = detailed.tags.map { it.title }.distinct(),
                chapters = chapters
            )
        }
    }

    override suspend fun getChapters(manga: MangaSummary): Result<List<MangaChapter>> =
        getDetails(manga).map { it.chapters }

    override suspend fun getPages(chapter: MangaChapter): Result<List<MangaPage>> = withContext(ioDispatcher) {
        runCatching {
            val ktChapter = chapterCache[chapter.id]
                ?: chapterCache[chapter.url]
                ?: KtChapter(
                    id = chapter.url.hashCode().toLong(),
                    title = chapter.name,
                    number = chapter.chapterNumber,
                    volume = 0,
                    url = chapter.url,
                    scanlator = chapter.scanlator,
                    uploadDate = chapter.dateUploadEpochMs,
                    branch = null,
                    source = parserSource
                )
            val ktPages = parser.getPages(ktChapter)
            val hdrs = buildHeadersMap()
            val sem = Semaphore(6)
            coroutineScope {
                ktPages.mapIndexed { idx, ktPage ->
                    async {
                        sem.withPermit {
                            val resolved = runCatching { parser.getPageUrl(ktPage) }
                                .getOrNull()
                                ?.takeIf { it.isNotBlank() }
                                ?: ktPage.url
                            val fullUrl = resolveUrl(baseUrl, resolved)
                            MangaPage(
                                index = idx,
                                imageUrl = fullUrl,
                                headers = hdrs
                            )
                        }
                    }
                }.awaitAll()
            }.filter { it.imageUrl.isNotBlank() }
        }
    }

    private fun reconstructKtManga(manga: MangaSummary): KtManga {
        val publicUrl = resolveUrl(baseUrl, manga.url)
        return KtManga(
            id = manga.url.hashCode().toLong(),
            title = manga.title.ifBlank { "Manga" },
            altTitles = emptySet(),
            url = manga.url,
            publicUrl = publicUrl,
            rating = -1f,
            contentRating = if (parserSource.contentType == ContentType.HENTAI) ContentRating.ADULT else null,
            coverUrl = manga.coverUrl,
            tags = emptySet(),
            state = null,
            authors = setOfNotNull(manga.author),
            largeCoverUrl = manga.coverUrl,
            description = manga.description,
            chapters = null,
            source = parserSource
        )
    }
}

/**
 * Fallback generic scraper used only if a custom non-bundled Kotatsu `.kt` entry cannot be matched.
 */
class FallbackKotatsuMangaSourceProvider(
    override val extensionId: String,
    override val sourceId: String,
    override val name: String,
    override val lang: String,
    override val baseUrl: String,
    private val okHttpClient: OkHttpClient,
    private val ioDispatcher: CoroutineDispatcher
) : MangaSourceProvider {

    override val supportsLatest: Boolean = true

    private val headers: Map<String, String> = mapOf(
        "User-Agent" to DEFAULT_UA,
        "Referer" to "$baseUrl/"
    )

    override suspend fun getPopular(page: Int): Result<MangaCatalogPage> = withContext(ioDispatcher) {
        runCatching {
            val urls = listOf(
                "$baseUrl/manga/?m_orderby=views&page=$page",
                "$baseUrl/manga/page/$page/?order=popular",
                "$baseUrl/popular?page=$page",
                baseUrl
            )
            var items = emptyList<MangaSummary>()
            for (u in urls) {
                val doc = fetchDoc(u) ?: continue
                items = extractMangaCards(doc)
                if (items.isNotEmpty()) break
            }
            MangaCatalogPage(items = items, hasNextPage = items.size >= 8)
        }
    }

    override suspend fun getLatest(page: Int): Result<MangaCatalogPage> = withContext(ioDispatcher) {
        runCatching {
            val urls = listOf(
                "$baseUrl/manga/?m_orderby=latest&page=$page",
                "$baseUrl/latest?page=$page",
                baseUrl
            )
            var items = emptyList<MangaSummary>()
            for (u in urls) {
                val doc = fetchDoc(u) ?: continue
                items = extractMangaCards(doc)
                if (items.isNotEmpty()) break
            }
            MangaCatalogPage(items = items, hasNextPage = items.size >= 8)
        }
    }

    override suspend fun search(query: String, page: Int): Result<MangaCatalogPage> = withContext(ioDispatcher) {
        runCatching {
            val q = URLEncoder.encode(query.trim(), "UTF-8")
            val urls = listOf(
                "$baseUrl/?s=$q&post_type=wp-manga&paged=$page",
                "$baseUrl/search?q=$q&page=$page",
                "$baseUrl/?s=$q"
            )
            var items = emptyList<MangaSummary>()
            for (u in urls) {
                val doc = fetchDoc(u) ?: continue
                items = extractMangaCards(doc)
                if (items.isNotEmpty()) break
            }
            MangaCatalogPage(items = items, hasNextPage = items.size >= 8)
        }
    }

    override suspend fun getDetails(manga: MangaSummary): Result<MangaDetails> = withContext(ioDispatcher) {
        runCatching {
            val fullUrl = resolveUrl(baseUrl, manga.url)
            val doc = fetchDoc(fullUrl) ?: error("Failed to load $fullUrl")
            val title = doc.selectFirst("h1, .post-title h1, .entry-title")?.text()?.trim()
                .orEmpty().ifBlank { doc.title() }
            val cover = doc.selectFirst(".summary_image img, .thumb img, meta[property=og:image]")?.let { el ->
                if (el.tagName() == "meta") el.attr("content")
                else el.attr("data-src").ifBlank { el.attr("src") }
            }?.takeIf { it.isNotBlank() }?.let { resolveUrl(baseUrl, it) }
            val description = doc.select(".summary__content p, .entry-content p, .description p")
                .joinToString("\n\n") { it.text().trim() }
            val genres = doc.select(".genres-content a, .mgen a, .genres a").map { it.text().trim() }.distinct()
            val chapters = doc.select("li.wp-manga-chapter a, #chapterlist li a, .chapter-list a")
                .mapIndexedNotNull { idx, a ->
                    val href = a.attr("href").trim().takeIf { it.isNotBlank() } ?: return@mapIndexedNotNull null
                    val resolved = resolveUrl(baseUrl, href)
                    MangaChapter(
                        id = stableHash("$sourceId:$resolved"),
                        name = a.text().trim().ifBlank { "Chapter ${idx + 1}" },
                        url = resolved,
                        chapterNumber = (idx + 1).toFloat()
                    )
                }.distinctBy { it.url }

            MangaDetails(
                summary = MangaSummary(
                    id = stableHash("$sourceId:$fullUrl"),
                    extensionId = extensionId,
                    sourceId = sourceId,
                    sourceName = name,
                    title = title,
                    url = fullUrl,
                    coverUrl = cover,
                    coverHeaders = headers,
                    description = description
                ),
                description = description,
                genres = genres,
                chapters = chapters
            )
        }
    }

    override suspend fun getChapters(manga: MangaSummary): Result<List<MangaChapter>> =
        getDetails(manga).map { it.chapters }

    override suspend fun getPages(chapter: MangaChapter): Result<List<MangaPage>> = withContext(ioDispatcher) {
        runCatching {
            val fullUrl = resolveUrl(baseUrl, chapter.url)
            val doc = fetchDoc(fullUrl) ?: error("Failed to load chapter $fullUrl")
            val imgs = doc.select(
                ".reading-content img, #readerarea img, .container-chapter-reader img, .chapter-images img"
            )
            imgs.mapIndexedNotNull { idx, img ->
                val raw = img.attr("data-src").ifBlank { img.attr("data-lazy-src") }
                    .ifBlank { img.attr("src") }.trim()
                if (raw.isBlank() || raw.startsWith("data:")) return@mapIndexedNotNull null
                MangaPage(
                    index = idx,
                    imageUrl = resolveUrl(baseUrl, raw),
                    headers = headers
                )
            }
        }
    }

    private fun extractMangaCards(doc: Document): List<MangaSummary> {
        val nodes = listOf(".page-item-detail", ".bsx", ".list-story-item", ".content-genres-item", "article")
            .asSequence()
            .map { doc.select(it) }
            .firstOrNull { it.isNotEmpty() }
            ?: return emptyList()

        return nodes.mapNotNull { el ->
            val a = el.selectFirst("h3 a, .post-title a, a[title], a[href]") ?: return@mapNotNull null
            val href = a.attr("href").trim().takeIf { it.isNotBlank() } ?: return@mapNotNull null
            val title = a.attr("title").ifBlank { a.text() }.trim().takeIf { it.isNotBlank() }
                ?: return@mapNotNull null
            val img = el.selectFirst("img")
            val cover = img?.attr("data-src")?.ifBlank { img.attr("src") }
                ?.takeIf { it.isNotBlank() }?.let { resolveUrl(baseUrl, it) }
            val fullUrl = resolveUrl(baseUrl, href)
            MangaSummary(
                id = stableHash("$sourceId:$fullUrl"),
                extensionId = extensionId,
                sourceId = sourceId,
                sourceName = name,
                title = title,
                url = fullUrl,
                coverUrl = cover,
                coverHeaders = headers
            )
        }.distinctBy { it.url }.take(30)
    }

    private fun fetchDoc(url: String): Document? {
        val req = Request.Builder()
            .url(url)
            .header("User-Agent", DEFAULT_UA)
            .header("Referer", "$baseUrl/")
            .build()
        return runCatching {
            okHttpClient.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) return null
                val html = resp.body?.string().orEmpty()
                if (html.isBlank()) null else Jsoup.parse(html, url)
            }
        }.getOrNull()
    }
}

// =====================================================================================
// LNREADER V3 COMMONJS RUNTIME SHIM (Injected before evaluating LNReader .js plugin)
// =====================================================================================

private fun buildLnReaderSetupScript(defaultSite: String): String = """
(function(global) {
  global.__lnSiteBase = ${JSONObject.quote(defaultSite)};
  global.module = { exports: {} };
  global.exports = global.module.exports;

  var __lnStorageMap = {};

  if (typeof global.console === 'undefined') {
    global.console = {
      log: function() {}, warn: function() {}, error: function() {},
      info: function() {}, debug: function() {}
    };
  }
  var __b64Chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=';
  if (typeof global.btoa === 'undefined') {
    global.btoa = function(input) {
      var str = String(input);
      var out = '';
      for (var block = 0, cc, i = 0, map = __b64Chars;
           str.charAt(i | 0) || (map = '=', i % 1);
           out += map.charAt(63 & block >> 8 - i % 1 * 8)) {
        cc = str.charCodeAt(i += 3 / 4);
        if (cc > 0xFF) throw new Error('btoa failed');
        block = block << 8 | cc;
      }
      return out;
    };
  }
  if (typeof global.atob === 'undefined') {
    global.atob = function(input) {
      var str = String(input).replace(/=+$/, '');
      var out = '';
      for (var bc = 0, bs = 0, buf, i = 0;
           (buf = str.charAt(i++));
           ~buf && (bs = bc % 4 ? bs * 64 + buf : buf, bc++ % 4)
             ? out += String.fromCharCode(255 & bs >> (-2 * bc & 6))
             : 0) {
        buf = __b64Chars.indexOf(buf);
      }
      return out;
    };
  }
  if (typeof global.URLSearchParams === 'undefined') {
    global.URLSearchParams = function URLSearchParams(init) {
      this._entries = [];
      if (typeof init === 'string') {
        init.replace(/^\?/, '').split('&').forEach(function(pair) {
          if (!pair) return;
          var idx = pair.indexOf('=');
          var k = idx >= 0 ? decodeURIComponent(pair.slice(0, idx).replace(/\+/g, ' ')) : decodeURIComponent(pair.replace(/\+/g, ' '));
          var v = idx >= 0 ? decodeURIComponent(pair.slice(idx + 1).replace(/\+/g, ' ')) : '';
          this._entries.push([k, v]);
        }, this);
      } else if (init && typeof init === 'object') {
        Object.keys(init).forEach(function(k) {
          if (init[k] !== undefined && init[k] !== null) this._entries.push([k, String(init[k])]);
        }, this);
      }
    };
    global.URLSearchParams.prototype.append = function(k, v) { this._entries.push([String(k), String(v)]); };
    global.URLSearchParams.prototype.set = function(k, v) {
      var key = String(k);
      this._entries = this._entries.filter(function(e) { return e[0] !== key; });
      this._entries.push([key, String(v)]);
    };
    global.URLSearchParams.prototype.get = function(k) {
      for (var i = 0; i < this._entries.length; i++) {
        if (this._entries[i][0] === String(k)) return this._entries[i][1];
      }
      return null;
    };
    global.URLSearchParams.prototype.has = function(k) { return this.get(k) !== null; };
    global.URLSearchParams.prototype.delete = function(k) {
      var key = String(k);
      this._entries = this._entries.filter(function(e) { return e[0] !== key; });
    };
    global.URLSearchParams.prototype.forEach = function(cb) {
      this._entries.forEach(function(e) { cb(e[1], e[0], this); }, this);
    };
    global.URLSearchParams.prototype.toString = function() {
      return this._entries.map(function(e) {
        return encodeURIComponent(e[0]) + '=' + encodeURIComponent(e[1]);
      }).join('&');
    };
  }
  if (typeof global.URL === 'undefined') {
    global.URL = function URL(input, base) {
      var raw = String(input || '').trim();
      if (base && !/^https?:\/\//i.test(raw)) {
        var b = String(base).replace(/\/+$/, '');
        raw = raw.charAt(0) === '/' ? (b.match(/^https?:\/\/[^\/]+/i) || [b])[0] + raw : b + '/' + raw;
      }
      var m = raw.match(/^(https?:)\/\/([^\/?#]+)([^?#]*)(\?[^#]*)?(#.*)?$/i);
      this.protocol = m ? m[1].toLowerCase() : 'https:';
      this.host = m ? m[2] : '';
      this.hostname = this.host.split(':')[0];
      this.port = this.host.indexOf(':') >= 0 ? this.host.split(':')[1] : '';
      this.origin = this.protocol + '//' + this.host;
      this.pathname = m && m[3] ? m[3] : '/';
      this.search = m && m[4] ? m[4] : '';
      this.hash = m && m[5] ? m[5] : '';
      this.href = this.origin + this.pathname + this.search + this.hash;
      this.searchParams = new global.URLSearchParams(this.search);
    };
    global.URL.prototype.toString = function() {
      var qs = this.searchParams ? this.searchParams.toString() : '';
      this.search = qs ? '?' + qs : '';
      return this.origin + this.pathname + this.search + this.hash;
    };
  }

  if (typeof global.FormData === 'undefined') {
    global.FormData = function FormData() { this._entries = []; };
    global.FormData.prototype.append = function(k, v) {
      this._entries.push([String(k), v === undefined || v === null ? '' : String(v)]);
    };
    global.FormData.prototype.set = function(k, v) {
      var key = String(k);
      this._entries = this._entries.filter(function(e) { return e[0] !== key; });
      this._entries.push([key, v === undefined || v === null ? '' : String(v)]);
    };
    global.FormData.prototype.get = function(k) {
      for (var i = 0; i < this._entries.length; i++) {
        if (this._entries[i][0] === String(k)) return this._entries[i][1];
      }
      return null;
    };
    global.FormData.prototype.toString = function() {
      return this._entries.map(function(e) {
        return encodeURIComponent(e[0]) + '=' + encodeURIComponent(e[1]);
      }).join('&');
    };
  }

  function __decodeEntities(str) {
    if (!str || str.indexOf('&') === -1) return str || '';
    var named = {
      amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
      ndash: '\u2013', mdash: '\u2014', lsquo: '\u2018', rsquo: '\u2019',
      ldquo: '\u201C', rdquo: '\u201D', hellip: '\u2026', copy: '\u00A9',
      reg: '\u00AE', trade: '\u2122', bull: '\u2022', middot: '\u00B7',
      laquo: '\u00AB', raquo: '\u00BB'
    };
    return String(str).replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]+);/g, function(m, code) {
      if (code.charAt(0) === '#') {
        var num = (code.charAt(1) === 'x' || code.charAt(1) === 'X')
          ? parseInt(code.slice(2), 16)
          : parseInt(code.slice(1), 10);
        if (!isNaN(num) && num > 0 && num <= 0x10FFFF) {
          try { return String.fromCodePoint(num); } catch (e) { return String.fromCharCode(num); }
        }
        return m;
      }
      return Object.prototype.hasOwnProperty.call(named, code) ? named[code] : m;
    });
  }

  var __VOID_TAGS = {
    area:1, base:1, basefont:1, br:1, col:1, command:1, embed:1, frame:1,
    hr:1, img:1, input:1, isindex:1, keygen:1, link:1, meta:1, param:1,
    source:1, track:1, wbr:1
  };

  function __HtmlParser2(handlers, options) {
    this._h = handlers || {};
    this._opts = options || {};
    this._lowerTags = this._opts.lowerCaseTags !== false;
    this._lowerAttrs = this._opts.lowerCaseAttributeNames !== false;
    this._decode = this._opts.decodeEntities !== false;
    this._buf = '';
  }
  __HtmlParser2.prototype.isVoidElement = function(name) {
    return !!__VOID_TAGS[String(name || '').toLowerCase()];
  };
  __HtmlParser2.prototype.pause = function() {};
  __HtmlParser2.prototype.resume = function() {};
  __HtmlParser2.prototype.reset = function() { this._buf = ''; };
  __HtmlParser2.prototype.write = function(chunk) { if (chunk) this._buf += String(chunk); };
  __HtmlParser2.prototype.parseComplete = function(html) {
    this.reset();
    this.write(html);
    this.end();
  };
  __HtmlParser2.prototype.end = function(chunk) {
    if (chunk) this.write(chunk);
    var s = this._buf;
    this._buf = '';
    var h = this._h;
    var len = s.length;
    var i = 0;
    var textStart = 0;
    var rawTag = null;
    var self = this;
    var sLower = s.toLowerCase();

    function flushText(endIdx) {
      if (endIdx > textStart) {
        var raw = s.slice(textStart, endIdx);
        var out = (self._decode && !rawTag) ? __decodeEntities(raw) : raw;
        if (out && typeof h.ontext === 'function') h.ontext(out);
      }
    }

    while (i < len) {
      if (rawTag) {
        var closeNeedle = '</' + rawTag;
        var closePos = sLower.indexOf(closeNeedle, i);
        if (closePos === -1) { flushText(len); break; }
        flushText(closePos);
        var gtPos = s.indexOf('>', closePos + closeNeedle.length);
        if (typeof h.onclosetag === 'function') h.onclosetag(rawTag);
        rawTag = null;
        i = gtPos === -1 ? len : gtPos + 1;
        textStart = i;
        continue;
      }

      var lt = s.indexOf('<', i);
      if (lt === -1) { flushText(len); break; }
      if (lt > textStart) flushText(lt);

      if (s.charCodeAt(lt + 1) === 33 && s.slice(lt, lt + 4) === '<!--') {
        var cEnd = s.indexOf('-->', lt + 4);
        var cData = cEnd === -1 ? s.slice(lt + 4) : s.slice(lt + 4, cEnd);
        if (typeof h.oncomment === 'function') h.oncomment(cData);
        if (typeof h.oncommentend === 'function') h.oncommentend();
        i = cEnd === -1 ? len : cEnd + 3;
        textStart = i;
        continue;
      }

      var nextCh = s.charCodeAt(lt + 1);
      if (nextCh === 33 || nextCh === 63) {
        var dEnd = s.indexOf('>', lt + 2);
        i = dEnd === -1 ? len : dEnd + 1;
        textStart = i;
        continue;
      }

      if (nextCh === 47) {
        var closeGt = s.indexOf('>', lt + 2);
        if (closeGt === -1) break;
        var cName = s.slice(lt + 2, closeGt).trim().split(/\s/)[0] || '';
        if (self._lowerTags) cName = cName.toLowerCase();
        if (cName && typeof h.onclosetag === 'function') h.onclosetag(cName);
        i = closeGt + 1;
        textStart = i;
        continue;
      }

      if (!((nextCh >= 65 && nextCh <= 90) || (nextCh >= 97 && nextCh <= 122))) {
        textStart = lt;
        i = lt + 1;
        continue;
      }

      var p = lt + 1;
      while (p < len) {
        var cc = s.charCodeAt(p);
        if (cc <= 32 || cc === 47 || cc === 62) break;
        p++;
      }
      var tagName = s.slice(lt + 1, p);
      if (self._lowerTags) tagName = tagName.toLowerCase();
      var attribs = {};
      var selfClosing = false;

      while (p < len) {
        while (p < len && s.charCodeAt(p) <= 32) p++;
        if (p >= len) break;
        var c = s.charCodeAt(p);
        if (c === 62) { p++; break; }
        if (c === 47) {
          if (s.charCodeAt(p + 1) === 62) { selfClosing = true; p += 2; break; }
          p++;
          continue;
        }
        var aStart = p;
        while (p < len) {
          var ac = s.charCodeAt(p);
          if (ac <= 32 || ac === 61 || ac === 62 || ac === 47) break;
          p++;
        }
        var aName = s.slice(aStart, p);
        if (self._lowerAttrs) aName = aName.toLowerCase();
        while (p < len && s.charCodeAt(p) <= 32) p++;
        var aVal = '';
        if (p < len && s.charCodeAt(p) === 61) {
          p++;
          while (p < len && s.charCodeAt(p) <= 32) p++;
          if (p < len) {
            var q = s.charCodeAt(p);
            if (q === 34 || q === 39) {
              p++;
              var vStart = p;
              var vEnd = s.indexOf(q === 34 ? '"' : "'", p);
              if (vEnd === -1) { aVal = s.slice(vStart); p = len; }
              else { aVal = s.slice(vStart, vEnd); p = vEnd + 1; }
            } else {
              var uStart = p;
              while (p < len) {
                var uc = s.charCodeAt(p);
                if (uc <= 32 || uc === 62) break;
                p++;
              }
              aVal = s.slice(uStart, p);
            }
          }
        }
        if (aName) attribs[aName] = self._decode ? __decodeEntities(aVal) : aVal;
      }

      if (typeof h.onopentagname === 'function') h.onopentagname(tagName);
      if (typeof h.onattribute === 'function') {
        for (var k in attribs) {
          if (Object.prototype.hasOwnProperty.call(attribs, k)) h.onattribute(k, attribs[k]);
        }
      }
      if (typeof h.onopentag === 'function') h.onopentag(tagName, attribs);
      if (selfClosing || __VOID_TAGS[tagName]) {
        if (typeof h.onclosetag === 'function') h.onclosetag(tagName);
      } else if (tagName === 'script' || tagName === 'style') {
        rawTag = tagName;
      }
      i = p;
      textStart = i;
    }
    if (typeof h.onend === 'function') h.onend();
  };

  function __isLnWafHtml(txt) {
    if (!txt || typeof txt !== 'string') return false;
    var head = txt.slice(0, 12288).toLowerCase();
    var titleMatch = head.match(/<title[^>]*>([^<]*)<\/title>/i);
    var title = titleMatch ? titleMatch[1].trim() : '';
    if (title.indexOf('just a moment') === 0 ||
        title.indexOf('one moment') === 0 ||
        title.indexOf('un instant') === 0 ||
        title.indexOf('attention required! | cloudflare') !== -1 ||
        title.indexOf('bot verification') !== -1 ||
        title.indexOf('checking your browser') !== -1 ||
        title.indexOf('ddos-guard') !== -1 ||
        title.indexOf('you are being redirected') !== -1 ||
        title === 'access denied') {
      return true;
    }
    if (head.indexOf('id="challenge-form"') !== -1 ||
        head.indexOf("id='challenge-form'") !== -1 ||
        head.indexOf('cf-browser-verification') !== -1 ||
        head.indexOf('__cf_chl_opt') !== -1 ||
        head.indexOf('id="cf-wrapper"') !== -1 ||
        head.indexOf('checking if the site connection is secure') !== -1 ||
        head.indexOf('enable javascript and cookies to continue') !== -1 ||
        head.indexOf('checking your browser before accessing') !== -1 ||
        head.indexOf('ddos-guard') !== -1) {
      return true;
    }
    if (txt.length < 16384 &&
        head.indexOf('verify you are human') !== -1 &&
        (head.indexOf('cloudflare') !== -1 || head.indexOf('ray id') !== -1)) {
      return true;
    }
    return false;
  }

  function __extractLnHeaders(raw) {
    var out = {};
    if (!raw) return out;
    if (typeof raw.forEach === 'function') {
      try { raw.forEach(function(v, k) { if (k && v != null) out[String(k)] = String(v); }); } catch (_) {}
      return out;
    }
    if (Array.isArray(raw)) {
      for (var i = 0; i < raw.length; i++) {
        var pair = raw[i];
        if (pair && pair.length >= 2 && pair[0] != null && pair[1] != null) {
          out[String(pair[0])] = String(pair[1]);
        }
      }
      return out;
    }
    if (typeof raw === 'object') {
      for (var k in raw) {
        if (Object.prototype.hasOwnProperty.call(raw, k) && raw[k] != null) {
          out[String(k)] = String(raw[k]);
        }
      }
    }
    return out;
  }

  async function __lnFetchApi(url, init) {
    var opts = Object.assign({}, init || {});
    var headers = __extractLnHeaders(opts.headers);
    var hasUa = false, hasRef = false, hasCt = false;
    for (var hk in headers) {
      var low = hk.toLowerCase();
      if (low === 'user-agent') hasUa = true;
      if (low === 'referer') hasRef = true;
      if (low === 'content-type') hasCt = true;
    }
    if (!hasUa) headers['User-Agent'] = ${JSONObject.quote(KestrelCookieJar.getEffectiveUserAgent(defaultSite))};
    if (!hasRef && global.__lnSiteBase) headers['Referer'] = global.__lnSiteBase.replace(/\/+$/, '') + '/';
    if (opts.body && typeof global.FormData !== 'undefined' && opts.body instanceof global.FormData) {
      opts.body = opts.body.toString();
      if (!hasCt) headers['Content-Type'] = 'application/x-www-form-urlencoded';
    } else if (opts.body && typeof global.URLSearchParams !== 'undefined' && opts.body instanceof global.URLSearchParams) {
      opts.body = opts.body.toString();
      if (!hasCt) headers['Content-Type'] = 'application/x-www-form-urlencoded';
    }
    opts.headers = headers;

    var method = String(opts.method || 'GET').toUpperCase();
    var resp = await global.fetch(String(url), opts);
    var status = resp ? Number(resp.status || 0) : 0;
    var textCache = null;
    if ((status === 403 || status === 503 || status === 429) && !opts.browser) {
      try {
        var wvTarget = method === 'GET' ? String(url) : (global.__lnSiteBase || String(url));
        var wvResp = await global.fetch(wvTarget, { method: 'GET', headers: headers, browser: true, timeoutMs: 18000 });
        var wvStatus = wvResp ? Number(wvResp.status || 0) : 0;
        var wvBody = wvResp ? await wvResp.text() : '';
        if (method === 'GET' && wvStatus >= 200 && wvStatus < 400 && wvBody && !__isLnWafHtml(wvBody)) {
          resp = wvResp;
          textCache = wvBody;
        } else if (wvBody && !__isLnWafHtml(wvBody)) {
          // Cookies + User-Agent solved in WebView are now synced into KestrelCookieJar — retry original request.
          var retried = await global.fetch(String(url), opts);
          if (retried && Number(retried.status || 0) > 0) {
            resp = retried;
          }
        } else if (wvBody) {
          resp = wvResp;
          textCache = wvBody;
        }
      } catch (e) {}
    } else if (resp && resp.ok && !opts.browser && method === 'GET') {
      textCache = await resp.text();
      if (__isLnWafHtml(textCache)) {
        try {
          var cfResp = await global.fetch(String(url), Object.assign({}, opts, { browser: true, timeoutMs: 18000 }));
          if (cfResp) {
            var cfBody = await cfResp.text();
            if (cfResp.ok && cfBody && !__isLnWafHtml(cfBody)) {
              resp = cfResp;
              textCache = cfBody;
            }
          }
        } catch (e) {}
      }
    }

    var rawHeaders = (resp && resp.headers) || {};
    var headersFacade = {
      get: function(key) {
        if (!key) return null;
        if (typeof rawHeaders.get === 'function') {
          var direct = rawHeaders.get(key);
          if (direct !== null && direct !== undefined) return direct;
          var lowDirect = rawHeaders.get(String(key).toLowerCase());
          if (lowDirect !== null && lowDirect !== undefined) return lowDirect;
        }
        var target = String(key).toLowerCase();
        for (var k in rawHeaders) {
          if (String(k).toLowerCase() === target) return rawHeaders[k];
        }
        return null;
      },
      has: function(key) { return this.get(key) !== null; },
      forEach: function(cb) {
        if (typeof rawHeaders.forEach === 'function') return rawHeaders.forEach(cb);
        for (var k in rawHeaders) {
          if (Object.prototype.hasOwnProperty.call(rawHeaders, k)) cb(rawHeaders[k], k, headersFacade);
        }
      }
    };

    return {
      ok: Boolean(resp && resp.ok),
      redirected: Boolean(resp && resp.redirected),
      status: Number((resp && resp.status) || 0),
      statusText: String((resp && resp.statusText) || ''),
      url: String((resp && resp.url) || url),
      headers: headersFacade,
      text: async function() {
        if (textCache !== null) return textCache;
        textCache = resp ? await resp.text() : '';
        return textCache;
      },
      json: async function() {
        var t = await this.text();
        return JSON.parse(t || '{}');
      }
    };
  }

  function __makeDayjs(input) {
    var d = input ? new Date(input) : new Date();
    if (isNaN(d.getTime())) d = new Date();
    var inst = {
      format: function(fmt) {
        var y = d.getFullYear();
        var m = String(d.getMonth() + 1).padStart(2, '0');
        var day = String(d.getDate()).padStart(2, '0');
        if (!fmt) return d.toISOString();
        return String(fmt).replace(/YYYY/g, String(y)).replace(/MM/g, m).replace(/DD/g, day);
      },
      subtract: function(n, unit) {
        var ms = d.getTime();
        var u = String(unit || '').toLowerCase();
        var num = Number(n) || 0;
        if (u.startsWith('min')) ms -= num * 60000;
        else if (u.startsWith('hour') || u === 'h') ms -= num * 3600000;
        else if (u.startsWith('day') || u === 'd') ms -= num * 86400000;
        else if (u.startsWith('week') || u === 'w') ms -= num * 604800000;
        else if (u.startsWith('month') || u === 'M') ms -= num * 2592000000;
        else if (u.startsWith('year') || u === 'y') ms -= num * 31536000000;
        return __makeDayjs(ms);
      },
      add: function(n, unit) { return inst.subtract(-Number(n || 0), unit); },
      toISOString: function() { return d.toISOString(); },
      valueOf: function() { return d.getTime(); },
      unix: function() { return Math.floor(d.getTime() / 1000); },
      isValid: function() { return !isNaN(d.getTime()); },
      toDate: function() { return d; }
    };
    return inst;
  }
  __makeDayjs.extend = function() {};
  __makeDayjs.unix = function(sec) { return __makeDayjs(Number(sec || 0) * 1000); };

  var __storageFacade = {
    get: function(k) { return __lnStorageMap[k]; },
    getString: function(k) { var v = __lnStorageMap[k]; return v === undefined || v === null ? undefined : String(v); },
    getNumber: function(k) { var v = __lnStorageMap[k]; return v === undefined || v === null ? undefined : Number(v); },
    getBoolean: function(k) { var v = __lnStorageMap[k]; return v === undefined || v === null ? undefined : Boolean(v); },
    contains: function(k) { return Object.prototype.hasOwnProperty.call(__lnStorageMap, k); },
    set: function(k, v) { __lnStorageMap[k] = v; },
    delete: function(k) { delete __lnStorageMap[k]; },
    clearAll: function() { __lnStorageMap = {}; },
    getAllKeys: function() { return Object.keys(__lnStorageMap); }
  };

  var __lnNovelStatus = {
    Unknown: 'Unknown',
    Ongoing: 'Ongoing',
    Completed: 'Completed',
    Licensed: 'Licensed',
    PublishingFinished: 'Publishing Finished',
    Cancelled: 'Cancelled',
    OnHiatus: 'On Hiatus',
    STUB: 'STUB',
    Inactive: 'Inactive'
  };

  var __lnPluginErrorEnum = {
    Captcha: 'Captcha error, please open in webview',
    Cloudflare: 'Cloudflare is blocking requests. Try again later.',
    RateLimited: 'Too many requests (429). Please try again later.',
    NotFound: 'Content not found (404), it may have been removed from this source.',
    NovelNotFound: 'Novel not found (404), it may have been removed from this source.',
    ChapterNotFound: 'Chapter not found (404), it may have been removed from this source.',
    AuthRequired: 'Authentication required. Please log in via WebView.',
    EmptyContent: 'No readable content was found.',
    InvalidResponse: 'Invalid response from source.',
    NetworkError: 'Could not reach site, please try to open in webview.'
  };
  var __lnPluginErrorValues = Object.keys(__lnPluginErrorEnum).map(function(k) { return __lnPluginErrorEnum[k]; });
  var __lnStatusMap = {
    401: __lnPluginErrorEnum.AuthRequired,
    403: __lnPluginErrorEnum.Cloudflare,
    404: __lnPluginErrorEnum.NotFound,
    429: __lnPluginErrorEnum.RateLimited,
    503: __lnPluginErrorEnum.Cloudflare
  };
  var __lnChallengeTitles = [
    'bot verification',
    'you are being redirected...',
    'un instant...',
    'one moment...',
    'just a moment...',
    'redirecting...',
    'attention required! | cloudflare'
  ];
  var __lnAppStoreRe = /^https?:\/\/(?:play\.google\.com|apps\.apple\.com)(?:[\/?#]|$)/i;

  function __createPluginError(code, opts) {
    var msg = (opts && opts.message) || code || 'Plugin error';
    var err = new Error(msg);
    err.name = 'PluginError';
    err.code = code;
    if (opts && opts.status !== undefined) err.status = opts.status;
    if (opts && opts.url) err.url = opts.url;
    return err;
  }

  function __httpError(status, message, url) {
    var code = __lnStatusMap[status] || (status >= 500 ? __lnPluginErrorEnum.NetworkError : __lnPluginErrorEnum.InvalidResponse);
    return __createPluginError(code, {
      status: status,
      message: message || (code + (status ? ' (HTTP ' + status + ')' : '')),
      url: url
    });
  }

  function __isChallengeHtml(html, expectedUrl, actualUrl) {
    var body = String(html || '');
    if (!body) return false;
    var titleMatch = body.match(/<title[^>]*>([^<]*)<\/title>/i);
    var title = titleMatch ? titleMatch[1].trim().toLowerCase() : '';
    for (var i = 0; i < __lnChallengeTitles.length; i++) {
      if (title.indexOf(__lnChallengeTitles[i]) !== -1) return true;
    }
    var head = body.slice(0, 12288).toLowerCase();
    if (head.indexOf('id="challenge-form"') !== -1 ||
        head.indexOf("id='challenge-form'") !== -1 ||
        head.indexOf('cf-browser-verification') !== -1 ||
        head.indexOf('__cf_chl_opt') !== -1 ||
        head.indexOf('id="cf-wrapper"') !== -1 ||
        head.indexOf('checking if the site connection is secure') !== -1 ||
        head.indexOf('enable javascript and cookies to continue') !== -1) {
      return true;
    }
    return false;
  }

  var __lnPluginErrorMod = {
    __esModule: true,
    PluginError: __lnPluginErrorEnum,
    NovelStatus: __lnNovelStatus,
    createPluginError: __createPluginError,
    httpError: __httpError,
    checkResponse: function(resp, opts) {
      if (!resp) throw __createPluginError(__lnPluginErrorEnum.NetworkError);
      if (resp.ok || (opts && opts.search && resp.status === 404)) return resp;
      if (resp.status === 404 && opts && opts.notFoundCode) {
        throw __createPluginError(opts.notFoundCode, { status: resp.status, message: opts.message, url: resp.url });
      }
      throw __httpError(resp.status, opts && opts.message, resp.url);
    },
    isChallengeHtml: __isChallengeHtml,
    assertNoChallenge: function(html, expectedUrl, actualUrl, message) {
      if (actualUrl && __lnAppStoreRe.test(String(actualUrl))) {
        throw __createPluginError(__lnPluginErrorEnum.InvalidResponse, {
          message: message || 'Site redirected to an app store; content is unavailable on the web.',
          url: actualUrl
        });
      }
      if (__isChallengeHtml(html, expectedUrl, actualUrl)) {
        throw __createPluginError(__lnPluginErrorEnum.Captcha, {
          status: 403,
          message: message,
          url: actualUrl || expectedUrl
        });
      }
    },
    isPluginError: function(err) {
      return Boolean(err instanceof Error && typeof err.code === 'string' && __lnPluginErrorValues.indexOf(err.code) !== -1);
    }
  };

  var __mods = {
    '@libs/fetch': {
      fetchApi: __lnFetchApi,
      fetchText: async function(url, init) { var r = await __lnFetchApi(url, init); return r.text(); },
      fetchFile: async function(url, init) { var r = await __lnFetchApi(url, init); return global.btoa(await r.text()); },
      fetchProto: async function(protoInit, url, init) { return __lnFetchApi(url, init); },
      fetchProtoInit: {}
    },
    '@libs/novelStatus': {
      NovelStatus: __lnNovelStatus
    },
    '@libs/pluginError': __lnPluginErrorMod,
    '@libs/filterInputs': {
      FilterTypes: {
        TextInput: 'Text',
        Picker: 'Picker',
        CheckboxGroup: 'Checkbox',
        Switch: 'Switch',
        ExcludableCheckboxGroup: 'XCheckbox'
      }
    },
    '@libs/isAbsoluteUrl': {
      isUrlAbsolute: function(u) { return /^https?:\/\//i.test(String(u || '')); }
    },
    '@libs/storage': {
      storage: __storageFacade,
      localStorage: __storageFacade,
      sessionStorage: __storageFacade
    },
    '@libs/defaultCover': {
      defaultCover: ''
    },
    'htmlparser2': {
      Parser: __HtmlParser2
    },
    'cheerio': (function() {
      function wrapCheerioLoad(html, opts) {
        var ${"$"} = global.cheerio.load(html, opts);
        if (typeof ${"$"} === 'function') {
          var origText = ${"$"}.text;
          ${"$"}.text = function(el) {
            if (el !== undefined && el !== null) {
              if (typeof el.text === 'function') return el.text();
              if (typeof origText === 'function') return origText(el);
              return '';
            }
            try {
              var bodyText = ${"$"}('body').text();
              if (bodyText) return bodyText;
              var htmlText = ${"$"}('html').text();
              if (htmlText) return htmlText;
            } catch (_) {}
            return String(html || '').replace(/<[^>]*>/g, '');
          };
          if (typeof ${"$"}.root !== 'function') {
            ${"$"}.root = function() { return ${"$"}('html'); };
          }
        }
        return ${"$"};
      }
      var mod = { load: wrapCheerioLoad };
      mod.default = mod;
      return mod;
    })(),
    'dayjs': __makeDayjs,
    'dayjs/plugin/customParseFormat': function() {},
    'dayjs/plugin/relativeTime': function() {},
    'dayjs/plugin/utc': function() {},
    'dayjs/plugin/localizedFormat': function() {},
    'qs': {
      stringify: function(obj) {
        if (!obj || typeof obj !== 'object') return '';
        var parts = [];
        for (var k in obj) {
          if (Object.prototype.hasOwnProperty.call(obj, k) && obj[k] !== undefined && obj[k] !== null) {
            parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(obj[k])));
          }
        }
        return parts.join('&');
      },
      parse: function(str) {
        var out = {};
        String(str || '').replace(/^\?/, '').split('&').forEach(function(pair) {
          if (!pair) return;
          var idx = pair.indexOf('=');
          var k = idx >= 0 ? decodeURIComponent(pair.slice(0, idx)) : decodeURIComponent(pair);
          var v = idx >= 0 ? decodeURIComponent(pair.slice(idx + 1)) : '';
          out[k] = v;
        });
        return out;
      }
    },
    'url': {
      URL: global.URL,
      URLSearchParams: global.URLSearchParams,
      resolve: function(from, to) { return global.__absUrl(from, to); }
    },
    'crypto-js': global.CryptoJS || {},
    'entities': {
      decodeHTML: __decodeEntities,
      decodeXML: __decodeEntities,
      decode: __decodeEntities
    },
    'he': {
      decode: __decodeEntities
    },
    'buffer': {
      Buffer: global.Buffer
    }
  };

  var __prevRequire = (typeof global.require === 'function') ? global.require : null;
  global.require = function(name) {
    var key = String(name || '');
    if (Object.prototype.hasOwnProperty.call(__mods, key)) return __mods[key];
    if (key.indexOf('dayjs/') === 0) return function() {};
    if (key.indexOf('@libs/') === 0) return undefined;
    if (__prevRequire) {
      try {
        var prevMod = __prevRequire(key);
        if (prevMod && (typeof prevMod === 'function' || Object.keys(prevMod).length > 0)) {
          return prevMod;
        }
      } catch (e) {}
    }
    return {};
  };

  global.__absUrl = function(base, rel) {
    var clean = String(rel || '').trim();
    if (!clean) return '';
    if (/^https?:\/\//i.test(clean)) return clean;
    if (clean.indexOf('//') === 0) return 'https:' + clean;
    var b = String(base || '').trim().replace(/\/+$/, '');
    if (!b) return clean;
    return b + '/' + clean.replace(/^\/+/, '');
  };

  global.__toPluginPath = function(rawPath, siteBase) {
    var p = String(rawPath || '').trim();
    var site = String(siteBase || '').trim().replace(/\/+$/, '');
    if (site && p.toLowerCase().indexOf(site.toLowerCase() + '/') === 0) {
      return p.slice(site.length + 1);
    }
    if (/^https?:\/\//i.test(p)) {
      try {
        var parsed = new global.URL(p);
        return (parsed.pathname + (parsed.search || '')).replace(/^\/+/, '');
      } catch (e) {}
    }
    return p;
  };

  global.__resolveLnPlugin = function() {
    var exp = (global.module && global.module.exports) ? global.module.exports : global.exports;
    if (!exp) return null;
    if (exp.default && (typeof exp.default.popularNovels === 'function' || typeof exp.default.parseNovel === 'function')) {
      return exp.default;
    }
    if (typeof exp.popularNovels === 'function' || typeof exp.parseNovel === 'function') {
      return exp;
    }
    for (var k in exp) {
      var cand = exp[k];
      if (cand && typeof cand === 'object' && (typeof cand.popularNovels === 'function' || typeof cand.parseNovel === 'function')) {
        return cand;
      }
    }
    return exp.default || exp;
  };

  global.__buildLnFilters = function(rawFilters, genreQuery) {
    var cloned = {};
    if (!rawFilters || typeof rawFilters !== 'object') return cloned;
    var gLow = String(genreQuery || '').trim().toLowerCase();
    for (var key in rawFilters) {
      if (!Object.prototype.hasOwnProperty.call(rawFilters, key)) continue;
      var def = rawFilters[key];
      if (!def || typeof def !== 'object') continue;
      var entry = Object.assign({}, def);
      if (gLow && (key.toLowerCase().indexOf('genre') !== -1 || key.toLowerCase().indexOf('cat') !== -1 || key.toLowerCase().indexOf('tag') !== -1)) {
        var opts = Array.isArray(def.options) ? def.options : [];
        for (var i = 0; i < opts.length; i++) {
          var o = opts[i];
          var lbl = String((o && o.label) || '').toLowerCase();
          var val = String((o && o.value) || '');
          if (lbl === gLow || lbl.indexOf(gLow) !== -1 || gLow.indexOf(lbl) !== -1) {
            if (def.type === 'Checkbox' || def.type === 'CheckboxGroup') {
              entry.value = [val];
            } else if (def.type === 'XCheckbox' || def.type === 'ExcludableCheckboxGroup') {
              entry.value = { include: [val], exclude: [] };
            } else {
              entry.value = val;
            }
            break;
          }
        }
      }
      cloned[key] = entry;
    }
    return cloned;
  };

  global.__normalizeNovelItems = function(list, siteBase) {
    if (!Array.isArray(list)) return [];
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var it = list[i];
      if (!it) continue;
      var n = String(it.name || it.title || '').trim();
      var p = String(it.path || it.url || '').trim();
      if (!n || !p) continue;
      var rawC = String(it.cover || it.coverUrl || it.image || it.img || it.poster || it.thumbnail || '').trim();
      if (/^data:image\/svg\+xml/i.test(rawC)) rawC = '';
      var c = rawC ? global.__absUrl(siteBase, rawC) : '';
      out.push({ name: n, path: p, cover: c });
    }
    return out;
  };
})(globalThis);
""".trimIndent()

private const val TAG = "LnReaderKotatsu"

private const val DEFAULT_UA =
    "Mozilla/5.0 (Linux; Android 14; Pixel 8 Pro) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36"

private fun resolveUrl(baseUrl: String, relativeOrAbsolute: String): String {
    val clean = relativeOrAbsolute.trim()
    if (clean.startsWith("http://", true) || clean.startsWith("https://", true)) return clean
    if (clean.startsWith("//")) return "https:$clean"
    return runCatching { URI(baseUrl.trimEnd('/') + "/").resolve(clean).toString() }
        .getOrDefault("${baseUrl.trimEnd('/')}/${clean.trimStart('/')}")
}

private fun stableHash(seed: String): String =
    MessageDigest.getInstance("SHA-256").digest(seed.toByteArray())
        .take(12).joinToString("") { "%02x".format(it) }
