// SPDX-License-Identifier: GPL-3.0-or-later
package com.kestrel.pluginhost.aniyomi

import android.content.Context
import android.content.pm.PackageManager
import com.kestrel.core.di.IoDispatcher
import com.kestrel.domain.model.MangaCatalogPage
import com.kestrel.domain.model.MangaChapter
import com.kestrel.domain.model.MangaDetails
import com.kestrel.domain.model.MangaExtensionMetadata
import com.kestrel.domain.model.MangaPage
import com.kestrel.domain.model.MangaPluginKind
import com.kestrel.domain.model.MangaSourceDescriptor
import com.kestrel.domain.model.MangaSummary
import com.kestrel.domain.model.NovelChapterContent
import com.kestrel.domain.provider.MangaSourceProvider
import com.kestrel.domain.provider.SourceProvider
import com.kestrel.pluginhost.AdapterRegistry
import com.kestrel.pluginhost.PluginSandbox
import com.kestrel.pluginhost.mangafire.MangaFireV2Provider
import dagger.hilt.android.qualifiers.ApplicationContext
import dalvik.system.PathClassLoader
import eu.kanade.tachiyomi.animesource.AnimeCatalogueSource
import eu.kanade.tachiyomi.animesource.AnimeSource
import eu.kanade.tachiyomi.animesource.AnimeSourceFactory
import eu.kanade.tachiyomi.source.CatalogueSource
import eu.kanade.tachiyomi.source.NovelSource
import eu.kanade.tachiyomi.source.Source
import eu.kanade.tachiyomi.source.SourceFactory
import eu.kanade.tachiyomi.source.isNovelSource
import eu.kanade.tachiyomi.source.model.FilterList
import eu.kanade.tachiyomi.source.model.MangasPage
import eu.kanade.tachiyomi.source.model.Page
import eu.kanade.tachiyomi.source.model.SChapter
import eu.kanade.tachiyomi.source.model.SManga
import eu.kanade.tachiyomi.source.online.HttpSource
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import org.jsoup.Jsoup
import uy.kohesive.injekt.InjektRegistry
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import javax.inject.Inject
import javax.inject.Singleton

data class LoadedAniyomiExtension(
    val mangaProviders: List<MangaSourceProvider> = emptyList(),
    val novelProviders: List<TsundokuNovelSourceProvider> = emptyList(),
    val animeProviders: List<SourceProvider> = emptyList(),
    val descriptors: List<MangaSourceDescriptor> = emptyList()
)

/**
 * Novel-capable wrapper around Tsundoku / NovelSourcery Tachiyomi-based novel sources.
 * Implements [MangaSourceProvider] for catalog/details/chapters plus [loadNovelChapterContent]
 * using `Source.fetchPageText(Page)` and `Page.text`.
 */
interface TsundokuNovelSourceProvider : MangaSourceProvider {
    suspend fun loadNovelChapterContent(chapter: MangaChapter): Result<NovelChapterContent>
}

/**
 * Loads installed Aniyomi / Keiyoushi / Tachiyomi / Tsundoku (NovelSourcery) extension APKs via
 * isolated PathClassLoader backed by Kestrel's Tachiyomi/Aniyomi/Tsundoku runtime shims + Injekt.
 * Supports:
 * - Manga extensions (`tachiyomi.extension.class`)
 * - Tsundoku / NovelSourcery novel extensions (`tachiyomi.novelextension.class` or `isNovelSource`)
 * - Anime/Video extensions (`tachiyomi.animeextension.class`)
 */
@Singleton
class AniyomiExtensionLoader @Inject constructor(
    @ApplicationContext private val context: Context,
    private val okHttpClient: OkHttpClient,
    private val adapterRegistry: AdapterRegistry,
    private val pluginSandbox: PluginSandbox,
    @IoDispatcher private val ioDispatcher: CoroutineDispatcher
) {
    private val loadedMangaProviders = ConcurrentHashMap<String, List<MangaSourceProvider>>()
    private val loadedNovelProviders = ConcurrentHashMap<String, List<TsundokuNovelSourceProvider>>()
    private val loadedAnimeProviders = ConcurrentHashMap<String, List<SourceProvider>>()

    fun getProvidersForExtension(extensionId: String): List<MangaSourceProvider> =
        loadedMangaProviders[extensionId].orEmpty()

    fun getAllProviders(): List<MangaSourceProvider> =
        loadedMangaProviders.values.flatten()

    fun getAllNovelProviders(): List<TsundokuNovelSourceProvider> =
        loadedNovelProviders.values.flatten()

    fun findNovelProvider(extensionId: String, sourceId: String): TsundokuNovelSourceProvider? =
        loadedNovelProviders[extensionId]?.firstOrNull { it.sourceId == sourceId }
            ?: loadedNovelProviders.values.flatten().firstOrNull {
                it.sourceId == sourceId || it.extensionId == extensionId
            }
            ?: loadedNovelProviders[extensionId]?.firstOrNull()

    fun isExtensionLoaded(extensionId: String): Boolean =
        loadedMangaProviders.containsKey(extensionId) ||
            loadedNovelProviders.containsKey(extensionId) ||
            loadedAnimeProviders.containsKey(extensionId)

    fun findProvider(extensionId: String, sourceId: String): MangaSourceProvider? =
        loadedMangaProviders[extensionId]?.firstOrNull { it.sourceId == sourceId }
            ?: loadedMangaProviders.values.flatten().firstOrNull { it.sourceId == sourceId }
            ?: loadedMangaProviders[extensionId]?.firstOrNull()

    suspend fun loadExtension(metadata: MangaExtensionMetadata): Result<LoadedAniyomiExtension> =
        withContext(ioDispatcher) {
            runCatching {
                InjektRegistry.ensureInitialized(context, okHttpClient)
                val apkPath = metadata.localApkPath
                    ?: error("Extension ${metadata.name} has no downloaded APK. Reinstall it from Settings -> Novels & Manga.")
                val apkFile = File(apkPath).takeIf { it.exists() && it.length() > 0L }
                    ?: error("Extension APK missing on disk for ${metadata.name}. Please reinstall.")
                val loaded = loadSourcesFromApk(metadata, apkFile)
                if (loaded.mangaProviders.isEmpty() &&
                    loaded.novelProviders.isEmpty() &&
                    loaded.animeProviders.isEmpty()
                ) {
                    error("No sources found inside ${metadata.name} APK.")
                }
                if (loaded.mangaProviders.isNotEmpty()) {
                    loadedMangaProviders[metadata.id] = loaded.mangaProviders
                } else {
                    loadedMangaProviders.remove(metadata.id)
                }
                if (loaded.novelProviders.isNotEmpty()) {
                    loadedNovelProviders[metadata.id] = loaded.novelProviders
                } else {
                    loadedNovelProviders.remove(metadata.id)
                }
                if (loaded.animeProviders.isNotEmpty()) {
                    adapterRegistry.unregisterByPlugin(metadata.id)
                    loaded.animeProviders.forEach { adapterRegistry.register(it) }
                    loadedAnimeProviders[metadata.id] = loaded.animeProviders
                } else {
                    loadedAnimeProviders.remove(metadata.id)
                }
                loaded
            }
        }

    fun unloadExtension(extensionId: String) {
        loadedMangaProviders.remove(extensionId)
        loadedNovelProviders.remove(extensionId)
        loadedAnimeProviders.remove(extensionId)
        adapterRegistry.unregisterByPlugin(extensionId)
    }

    private fun loadSourcesFromApk(
        metadata: MangaExtensionMetadata,
        apkFile: File
    ): LoadedAniyomiExtension {
        // Android 14+ requires dynamically loaded DEX/APK files to be non-writable
        apkFile.setWritable(false, false)
        apkFile.setReadOnly()

        val pm = context.packageManager
        @Suppress("DEPRECATION")
        val pkgInfo = pm.getPackageArchiveInfo(
            apkFile.absolutePath,
            PackageManager.GET_META_DATA or PackageManager.GET_ACTIVITIES
        ) ?: error("Unable to read AndroidManifest from ${apkFile.name}")

        val metaData = pkgInfo.applicationInfo?.metaData
        val animeClassAttr = metaData?.getString("tachiyomi.animeextension.class")
        val novelClassAttr = metaData?.getString("tachiyomi.novelextension.class")
        val mangaClassAttr = metaData?.getString("tachiyomi.extension.class")
        val sourceClassAttr = novelClassAttr?.takeIf { it.isNotBlank() }
            ?: mangaClassAttr?.takeIf { it.isNotBlank() }

        val manifestDeclaresNovel = !novelClassAttr.isNullOrBlank() ||
            metaData?.getInt("tachiyomi.novelextension.novel", 0) == 1 ||
            metaData?.getInt("tachiyomi.extension.novel", 0) == 1 ||
            (pkgInfo.packageName?.contains(".novelextension.", ignoreCase = true) == true) ||
            metadata.pluginKind == MangaPluginKind.TSUNDOKU

        if (sourceClassAttr.isNullOrBlank() && animeClassAttr.isNullOrBlank()) {
            error("${metadata.name} APK is missing tachiyomi.extension.class / tachiyomi.novelextension.class metadata.")
        }

        val basePackage = pkgInfo.packageName ?: metadata.packageName
        val classLoader = PathClassLoader(apkFile.absolutePath, context.classLoader)
        val mangaProviders = mutableListOf<MangaSourceProvider>()
        val novelProviders = mutableListOf<TsundokuNovelSourceProvider>()
        val animeProviders = mutableListOf<SourceProvider>()
        val descriptors = mutableListOf<MangaSourceDescriptor>()

        if (!sourceClassAttr.isNullOrBlank()) {
            val classNames = parseClassNames(sourceClassAttr, basePackage)
            val loadedSources = mutableListOf<Any>()
            for (className in classNames) {
                val clazz = loadClassWithNamespaceFallback(classLoader, className)
                val instance = clazz.getDeclaredConstructor().apply { isAccessible = true }.newInstance()
                when (instance) {
                    is SourceFactory -> loadedSources.addAll(instance.createSources())
                    is Source -> loadedSources.add(instance)
                    else -> {
                        val fromCreate = runCatching {
                            @Suppress("UNCHECKED_CAST")
                            clazz.getMethod("createSources").invoke(instance) as? List<Any>
                        }.getOrNull()
                        val fromLegacy = runCatching {
                            @Suppress("UNCHECKED_CAST")
                            clazz.getMethod("getSources").invoke(instance) as? List<Any>
                        }.getOrNull()
                        when {
                            !fromCreate.isNullOrEmpty() -> loadedSources.addAll(fromCreate)
                            !fromLegacy.isNullOrEmpty() -> loadedSources.addAll(fromLegacy)
                            else -> loadedSources.add(instance)
                        }
                    }
                }
            }
            loadedSources.forEachIndexed { idx, src ->
                val isNovel = manifestDeclaresNovel || detectNovelSource(src)
                if (isNovel) {
                    val novelProvider = DirectTsundokuNovelProvider(
                        sourceObj = src,
                        directSource = src as? Source,
                        extensionId = metadata.id,
                        fallbackId = "${metadata.id}_$idx",
                        fallbackName = metadata.name,
                        fallbackLang = metadata.lang,
                        ioDispatcher = ioDispatcher
                    )
                    novelProviders.add(novelProvider)
                    descriptors.add(
                        MangaSourceDescriptor(
                            id = novelProvider.sourceId,
                            name = novelProvider.name,
                            lang = novelProvider.lang,
                            baseUrl = novelProvider.baseUrl,
                            isVideo = false
                        )
                    )
                } else {
                    val rawProvider = if (src is Source) {
                        DirectTachiyomiSourceProvider(
                            source = src,
                            extensionId = metadata.id,
                            fallbackName = metadata.name,
                            fallbackLang = metadata.lang
                        )
                    } else {
                        ReflectiveLegacySourceProvider(
                            sourceObj = src,
                            extensionId = metadata.id,
                            fallbackId = "${metadata.id}_$idx",
                            fallbackName = metadata.name,
                            fallbackLang = metadata.lang,
                            ioDispatcher = ioDispatcher
                        )
                    }
                    val provider = if (MangaFireV2Provider.isMangaFireProvider(rawProvider)) {
                        MangaFireV2Provider(
                            delegate = rawProvider,
                            baseClient = okHttpClient,
                            appContext = context
                        )
                    } else {
                        rawProvider
                    }
                    mangaProviders.add(provider)
                    descriptors.add(
                        MangaSourceDescriptor(
                            id = provider.sourceId,
                            name = provider.name,
                            lang = provider.lang,
                            baseUrl = provider.baseUrl,
                            isVideo = false
                        )
                    )
                }
            }
        }

        if (!animeClassAttr.isNullOrBlank()) {
            val classNames = parseClassNames(animeClassAttr, basePackage)
            val loadedAnimeSources = mutableListOf<AnimeSource>()
            for (className in classNames) {
                val clazz = classLoader.loadClass(className)
                val instance = clazz.getDeclaredConstructor().apply { isAccessible = true }.newInstance()
                when (instance) {
                    is AnimeSourceFactory -> loadedAnimeSources.addAll(instance.createSources())
                    is AnimeSource -> loadedAnimeSources.add(instance)
                    else -> {
                        val fromCreate = runCatching {
                            @Suppress("UNCHECKED_CAST")
                            clazz.getMethod("createSources").invoke(instance) as? List<AnimeSource>
                        }.getOrNull()
                        if (!fromCreate.isNullOrEmpty()) {
                            loadedAnimeSources.addAll(fromCreate)
                        }
                    }
                }
            }
            loadedAnimeSources.forEach { animeSrc ->
                val adapter = AniyomiAnimeSourceAdapter(
                    pluginId = metadata.id,
                    source = animeSrc,
                    fallbackName = metadata.name,
                    fallbackLang = metadata.lang,
                    sandbox = pluginSandbox
                )
                animeProviders.add(adapter)
                val catLang = (animeSrc as? AnimeCatalogueSource)?.lang?.ifBlank { metadata.lang } ?: metadata.lang
                descriptors.add(
                    MangaSourceDescriptor(
                        id = animeSrc.id.toString(),
                        name = adapter.name,
                        lang = catLang,
                        baseUrl = (animeSrc as? eu.kanade.tachiyomi.animesource.online.AnimeHttpSource)?.baseUrl.orEmpty(),
                        isVideo = true
                    )
                )
            }
        }

        return LoadedAniyomiExtension(
            mangaProviders = mangaProviders,
            novelProviders = novelProviders,
            animeProviders = animeProviders,
            descriptors = descriptors
        )
    }

    private fun detectNovelSource(src: Any): Boolean {
        if (src is NovelSource) return true
        if (src is Source && runCatching { src.isNovelSource() }.getOrDefault(false)) return true
        return runCatching {
            src.javaClass.getMethod("isNovelSource").invoke(src) as? Boolean == true
        }.getOrDefault(false)
    }

    private fun loadClassWithNamespaceFallback(loader: ClassLoader, className: String): Class<*> {
        val candidates = buildList {
            add(className)
            if (className.startsWith("app.tsundoku.novelextension.")) {
                add(className.replace("app.tsundoku.novelextension.", "eu.kanade.tachiyomi.novelextension."))
            }
            if (className.startsWith("app.tsundoku.extension.")) {
                add(className.replace("app.tsundoku.extension.", "eu.kanade.tachiyomi.extension."))
            }
            if (className.startsWith("eu.kanade.tachiyomi.novelextension.")) {
                add(className.replace("eu.kanade.tachiyomi.novelextension.", "app.tsundoku.novelextension."))
            }
            if (className.startsWith("eu.kanade.tachiyomi.extension.")) {
                add(className.replace("eu.kanade.tachiyomi.extension.", "app.tsundoku.extension."))
            }
        }
        var lastErr: Throwable? = null
        for (candidate in candidates) {
            try {
                return loader.loadClass(candidate)
            } catch (e: Throwable) {
                lastErr = e
            }
        }
        val err = lastErr ?: ClassNotFoundException(className)
        val extra = err.cause?.message ?: err.suppressed.firstOrNull()?.message
        if (!extra.isNullOrBlank()) {
            throw ClassNotFoundException("${err.message} (caused by: $extra)", err)
        }
        throw err
    }

    private fun parseClassNames(attr: String, basePackage: String): List<String> =
        attr.split(';')
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .map { raw -> if (raw.startsWith(".")) "$basePackage$raw" else raw }
}

private class DirectTsundokuNovelProvider(
    private val sourceObj: Any,
    private val directSource: Source?,
    override val extensionId: String,
    fallbackId: String,
    fallbackName: String,
    fallbackLang: String,
    private val ioDispatcher: CoroutineDispatcher
) : TsundokuNovelSourceProvider {

    private val delegate: MangaSourceProvider = if (directSource != null) {
        DirectTachiyomiSourceProvider(
            source = directSource,
            extensionId = extensionId,
            fallbackName = fallbackName,
            fallbackLang = fallbackLang
        )
    } else {
        ReflectiveLegacySourceProvider(
            sourceObj = sourceObj,
            extensionId = extensionId,
            fallbackId = fallbackId,
            fallbackName = fallbackName,
            fallbackLang = fallbackLang,
            ioDispatcher = ioDispatcher
        )
    }

    override val sourceId: String = delegate.sourceId
    override val name: String = delegate.name
    override val lang: String = delegate.lang
    override val baseUrl: String = delegate.baseUrl
    override val supportsLatest: Boolean = delegate.supportsLatest

    private fun normalizeSummary(summary: MangaSummary): MangaSummary {
        val rawCover = summary.coverUrl?.trim()
        val resolvedCover = when {
            rawCover.isNullOrBlank() || rawCover.startsWith("data:image/svg", ignoreCase = true) -> null
            rawCover.startsWith("https://", ignoreCase = true) -> rawCover
            rawCover.startsWith("http://", ignoreCase = true) -> "https://${rawCover.removePrefix("http://")}"
            rawCover.startsWith("//") -> "https:$rawCover"
            baseUrl.isNotBlank() -> "${baseUrl.trimEnd('/')}/${rawCover.trimStart('/')}"
            else -> rawCover
        }
        val cleanHeaders = buildMap {
            summary.coverHeaders.forEach { (k, v) ->
                if (!k.equals("Origin", ignoreCase = true) && v.isNotBlank()) put(k, v)
            }
            if (keys.none { it.equals("User-Agent", ignoreCase = true) }) {
                put("User-Agent", "Mozilla/5.0 (Linux; Android 14; Pixel 8 Pro) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36")
            }
            if (baseUrl.isNotBlank() && keys.none { it.equals("Referer", ignoreCase = true) }) {
                put("Referer", "${baseUrl.trimEnd('/')}/")
            }
        }
        return summary.copy(coverUrl = resolvedCover, coverHeaders = cleanHeaders)
    }

    override suspend fun getPopular(page: Int): Result<MangaCatalogPage> =
        delegate.getPopular(page).map { p -> p.copy(items = p.items.map(::normalizeSummary)) }

    override suspend fun getLatest(page: Int): Result<MangaCatalogPage> =
        delegate.getLatest(page).map { p -> p.copy(items = p.items.map(::normalizeSummary)) }

    override suspend fun search(query: String, page: Int): Result<MangaCatalogPage> =
        delegate.search(query, page).map { p -> p.copy(items = p.items.map(::normalizeSummary)) }

    override suspend fun getDetails(manga: MangaSummary): Result<MangaDetails> =
        delegate.getDetails(manga).map { d -> d.copy(summary = normalizeSummary(d.summary)) }
    override suspend fun getChapters(manga: MangaSummary): Result<List<MangaChapter>> = delegate.getChapters(manga)
    override suspend fun getPages(chapter: MangaChapter): Result<List<MangaPage>> = delegate.getPages(chapter)

    override suspend fun loadNovelChapterContent(chapter: MangaChapter): Result<NovelChapterContent> =
        withContext(ioDispatcher) {
            runCatching {
                val paragraphs = mutableListOf<String>()
                if (directSource != null) {
                    val sChapter = SChapter.create().apply {
                        url = chapter.url
                        name = chapter.name
                        chapter_number = chapter.chapterNumber
                        scanlator = chapter.scanlator
                        date_upload = chapter.dateUploadEpochMs
                    }
                    val pages = directSource.getPageList(sChapter)
                    for (page in pages) {
                        val rawText = page.text?.takeIf { it.isNotBlank() }
                            ?: runCatching { directSource.fetchPageText(page) }.getOrNull()
                            ?: ""
                        if (rawText.isNotBlank()) {
                            paragraphs.addAll(htmlOrTextToParagraphs(rawText))
                        }
                    }
                } else {
                    val cls = sourceObj.javaClass
                    val sChapterCls = cls.classLoader!!.loadClass("eu.kanade.tachiyomi.source.model.SChapter")
                    val sChapter = sChapterCls.getMethod("create").invoke(null)
                    sChapterCls.getMethod("setUrl", String::class.java).invoke(sChapter, chapter.url)
                    sChapterCls.getMethod("setName", String::class.java).invoke(sChapter, chapter.name)
                    val fetchPages = cls.methods.firstOrNull { it.name == "fetchPageList" }
                    val obs = fetchPages?.invoke(sourceObj, sChapter)
                    val toBlocking = obs?.javaClass?.getMethod("toBlocking")?.invoke(obs)
                    val pages = toBlocking?.javaClass?.getMethod("first")?.invoke(toBlocking) as? List<*> ?: emptyList<Any>()
                    for (p in pages) {
                        if (p == null) continue
                        val inlineText = runCatching { p.javaClass.getMethod("getText").invoke(p) as? String }.getOrNull()
                        if (!inlineText.isNullOrBlank()) {
                            paragraphs.addAll(htmlOrTextToParagraphs(inlineText))
                        }
                    }
                }
                if (paragraphs.isEmpty()) {
                    error("No readable text returned for ${chapter.name}")
                }
                NovelChapterContent(
                    chapterId = chapter.id,
                    chapterTitle = chapter.name,
                    chapterNumberLabel = if (chapter.chapterNumber > 0f) {
                        "Chapter ${chapter.chapterNumber.toInt()}"
                    } else {
                        chapter.name
                    },
                    paragraphs = paragraphs
                )
            }
        }

    private fun htmlOrTextToParagraphs(raw: String): List<String> {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return emptyList()
        if (!trimmed.contains('<') || !trimmed.contains('>')) {
            return trimmed.split(Regex("\r?\n\\s*\r?\n|\r?\n"))
                .map { it.trim() }
                .filter { it.isNotEmpty() }
        }
        val doc = Jsoup.parse(trimmed)
        doc.select("script, style, iframe, ins, .ads, .advertisement").remove()
        doc.select("br").append("\\n")
        val blocks = doc.select("p, h1, h2, h3, h4, blockquote, li")
            .map { it.text().replace("\\n", "\n").trim() }
            .flatMap { it.split('\n').map(String::trim) }
            .filter { it.isNotEmpty() }
        if (blocks.isNotEmpty()) return blocks
        return doc.body().text()
            .replace("\\n", "\n")
            .split(Regex("\r?\n"))
            .map { it.trim() }
            .filter { it.isNotEmpty() }
    }
}

private class DirectTachiyomiSourceProvider(
    private val source: Source,
    override val extensionId: String,
    fallbackName: String,
    fallbackLang: String
) : MangaSourceProvider {
    override val sourceId: String = source.id.toString()
    override val name: String = source.name.ifBlank { fallbackName }
    override val lang: String = (source as? CatalogueSource)?.lang ?: fallbackLang
    override val baseUrl: String = (source as? HttpSource)?.baseUrl.orEmpty()
    override val supportsLatest: Boolean = source.supportsLatest

    private val defaultHeaders: Map<String, String> by lazy {
        val http = source as? HttpSource ?: return@lazy emptyMap()
        buildMap {
            val h = http.headers
            for (i in 0 until h.size) {
                put(h.name(i), h.value(i))
            }
            if (baseUrl.isNotBlank()) {
                val cleanBase = baseUrl.trimEnd('/')
                if (keys.none { it.equals("Referer", ignoreCase = true) }) {
                    put("Referer", "$cleanBase/")
                }
                if (keys.none { it.equals("Origin", ignoreCase = true) }) {
                    put("Origin", cleanBase)
                }
            }
        }
    }

    override suspend fun getPopular(page: Int): Result<MangaCatalogPage> = runCatching {
        val popularResult = runCatching { mapMangasPage(source.getPopularManga(page)) }
        val popular = popularResult.getOrNull()
        if (popular != null && popular.items.isNotEmpty()) {
            return@runCatching popular
        }
        if (page == 1 && source.supportsLatest) {
            val latest = runCatching { mapMangasPage(source.getLatestUpdates(page)) }.getOrNull()
            if (latest != null && latest.items.isNotEmpty()) {
                return@runCatching latest
            }
        }
        popularResult.getOrThrow()
    }

    override suspend fun getLatest(page: Int): Result<MangaCatalogPage> = runCatching {
        if (!source.supportsLatest) {
            return@runCatching MangaCatalogPage(emptyList(), false)
        }
        mapMangasPage(source.getLatestUpdates(page))
    }

    override suspend fun search(query: String, page: Int): Result<MangaCatalogPage> = runCatching {
        val filters = runCatching { source.getFilterList() }.getOrElse { FilterList() }
        mapMangasPage(source.getSearchManga(page, query, filters))
    }

    override suspend fun getDetails(manga: MangaSummary): Result<MangaDetails> = runCatching {
        val sManga = SManga.create().apply {
            url = manga.url
            title = manga.title
            thumbnail_url = manga.coverUrl
            author = manga.author
        }
        val update = source.getMangaUpdate(
            manga = sManga,
            chapters = emptyList(),
            fetchDetails = true,
            fetchChapters = true
        )
        val resolvedManga = update.manga
        val resolvedSummary = manga.copy(
            title = resolvedManga.title.ifBlank { manga.title }.ifBlank { "Untitled" },
            coverUrl = resolveUrl(resolvedManga.thumbnail_url) ?: manga.coverUrl,
            coverHeaders = if (manga.coverHeaders.isNotEmpty()) manga.coverHeaders else defaultHeaders,
            author = resolvedManga.author ?: manga.author,
            status = mapStatus(resolvedManga.status) ?: manga.status,
            description = resolvedManga.description ?: manga.description
        )
        val chapters = update.chapters.mapIndexed { idx, ch ->
            MangaChapter(
                id = "$sourceId:${ch.url}",
                name = ch.name.ifBlank { "Chapter ${idx + 1}" },
                url = ch.url,
                chapterNumber = ch.chapter_number,
                scanlator = ch.scanlator,
                dateUploadEpochMs = ch.date_upload
            )
        }
        MangaDetails(
            summary = resolvedSummary,
            artist = resolvedManga.artist,
            description = resolvedManga.description,
            genres = resolvedManga.genre
                ?.split(',')
                ?.map { it.trim() }
                ?.filter { it.isNotEmpty() }
                .orEmpty(),
            chapters = chapters
        )
    }

    override suspend fun getChapters(manga: MangaSummary): Result<List<MangaChapter>> =
        getDetails(manga).map { it.chapters }

    override suspend fun getPages(chapter: MangaChapter): Result<List<MangaPage>> = runCatching {
        val sChapter = SChapter.create().apply {
            url = chapter.url
            name = chapter.name
            chapter_number = chapter.chapterNumber
            scanlator = chapter.scanlator
            date_upload = chapter.dateUploadEpochMs
        }
        val pages: List<Page> = source.getPageList(sChapter)
        val http = source as? HttpSource
        val semaphore = Semaphore(4)
        coroutineScope {
            pages.mapIndexed { idx, page ->
                async {
                    val rawUrl = page.imageUrl?.takeIf { it.isNotBlank() }
                        ?: if (http != null && page.url.isNotBlank()) {
                            semaphore.withPermit {
                                runCatching { http.getImageUrl(page) }.getOrNull()?.takeIf { it.isNotBlank() }
                            }
                        } else {
                            page.url.takeIf { it.isNotBlank() }
                        }
                        ?: return@async null
                    val resolvedUrl = resolveUrl(rawUrl) ?: return@async null
                    val pageForReq = Page(page.index, page.url, resolvedUrl, page.uri)
                    val perPageHeaders = buildMap {
                        putAll(defaultHeaders)
                        if (http != null) {
                            runCatching { http.resolveImageRequest(pageForReq) }.getOrNull()?.headers?.let { h ->
                                for (i in 0 until h.size) {
                                    put(h.name(i), h.value(i))
                                }
                            }
                        }
                    }
                    MangaPage(
                        index = idx,
                        imageUrl = resolvedUrl,
                        headers = perPageHeaders
                    )
                }
            }.awaitAll().filterNotNull()
        }
    }

    private fun mapMangasPage(mp: MangasPage): MangaCatalogPage {
        val items = mp.mangas.map { item ->
            MangaSummary(
                id = "$sourceId:${item.url}",
                extensionId = extensionId,
                sourceId = sourceId,
                sourceName = name,
                title = item.title.ifBlank { "Untitled" },
                url = item.url,
                coverUrl = resolveUrl(item.thumbnail_url),
                coverHeaders = defaultHeaders,
                author = item.author,
                status = mapStatus(item.status),
                description = item.description
            )
        }
        return MangaCatalogPage(items = items, hasNextPage = mp.hasNextPage)
    }

    private fun resolveUrl(raw: String?): String? {
        val cleaned = raw?.trim()?.takeIf { it.isNotBlank() } ?: return null
        return when {
            cleaned.startsWith("http://", ignoreCase = true) ||
                cleaned.startsWith("https://", ignoreCase = true) -> cleaned
            cleaned.startsWith("//") -> "https:$cleaned"
            cleaned.startsWith("/") && baseUrl.isNotBlank() -> "${baseUrl.trimEnd('/')}$cleaned"
            baseUrl.isNotBlank() -> "${baseUrl.trimEnd('/')}/$cleaned"
            else -> cleaned
        }
    }

    private fun mapStatus(status: Int): String? = when (status) {
        SManga.ONGOING -> "Ongoing"
        SManga.COMPLETED -> "Completed"
        SManga.LICENSED -> "Licensed"
        SManga.PUBLISHING_FINISHED -> "Publishing Finished"
        SManga.CANCELLED -> "Cancelled"
        SManga.ON_HIATUS -> "On Hiatus"
        else -> null
    }
}

private class ReflectiveLegacySourceProvider(
    private val sourceObj: Any,
    override val extensionId: String,
    fallbackId: String,
    fallbackName: String,
    fallbackLang: String,
    private val ioDispatcher: CoroutineDispatcher
) : MangaSourceProvider {
    private val cls = sourceObj.javaClass

    override val sourceId: String = runCatching {
        cls.getMethod("getId").invoke(sourceObj)?.toString()
    }.getOrNull() ?: fallbackId

    override val name: String = runCatching {
        cls.getMethod("getName").invoke(sourceObj)?.toString()
    }.getOrNull() ?: fallbackName

    override val lang: String = runCatching {
        cls.getMethod("getLang").invoke(sourceObj)?.toString()
    }.getOrNull() ?: fallbackLang

    override val baseUrl: String = runCatching {
        cls.getMethod("getBaseUrl").invoke(sourceObj)?.toString()
    }.getOrNull().orEmpty()

    override val supportsLatest: Boolean = runCatching {
        cls.getMethod("getSupportsLatest").invoke(sourceObj) as? Boolean
    }.getOrNull() ?: true

    override suspend fun getPopular(page: Int): Result<MangaCatalogPage> = withContext(ioDispatcher) {
        runCatching {
            val method = cls.getMethod("fetchPopularManga", Int::class.javaPrimitiveType)
            extractMangaPage(awaitRxSingleOrFirst(method.invoke(sourceObj, page)))
        }
    }

    override suspend fun getLatest(page: Int): Result<MangaCatalogPage> = withContext(ioDispatcher) {
        runCatching {
            if (!supportsLatest) return@runCatching MangaCatalogPage(emptyList(), false)
            val method = cls.getMethod("fetchLatestUpdates", Int::class.javaPrimitiveType)
            extractMangaPage(awaitRxSingleOrFirst(method.invoke(sourceObj, page)))
        }
    }

    override suspend fun search(query: String, page: Int): Result<MangaCatalogPage> = withContext(ioDispatcher) {
        runCatching {
            val filterListClass = cls.classLoader?.loadClass("eu.kanade.tachiyomi.source.model.FilterList")
            val emptyFilters = filterListClass?.getDeclaredConstructor()?.newInstance()
            val method = cls.methods.first { it.name == "fetchSearchManga" && it.parameterTypes.size == 3 }
            extractMangaPage(awaitRxSingleOrFirst(method.invoke(sourceObj, page, query, emptyFilters)))
        }
    }

    override suspend fun getDetails(manga: MangaSummary): Result<MangaDetails> = withContext(ioDispatcher) {
        runCatching {
            val sManga = buildSManga(manga)
            val detailMethod = cls.methods.first { it.name == "fetchMangaDetails" }
            val resolved = awaitRxSingleOrFirst(detailMethod.invoke(sourceObj, sManga)) ?: sManga
            val chapters = getChapters(manga).getOrDefault(emptyList())
            MangaDetails(
                summary = manga.copy(
                    title = readProp(resolved, "getTitle")?.takeIf { it.isNotBlank() } ?: manga.title,
                    author = readProp(resolved, "getAuthor") ?: manga.author,
                    coverUrl = resolveUrl(readProp(resolved, "getThumbnail_url")) ?: manga.coverUrl
                ),
                artist = readProp(resolved, "getArtist"),
                description = readProp(resolved, "getDescription"),
                genres = readProp(resolved, "getGenre")
                    ?.split(',')
                    ?.map { it.trim() }
                    ?.filter { it.isNotEmpty() }
                    .orEmpty(),
                chapters = chapters
            )
        }
    }

    override suspend fun getChapters(manga: MangaSummary): Result<List<MangaChapter>> = withContext(ioDispatcher) {
        runCatching {
            val sManga = buildSManga(manga)
            val method = cls.methods.first { it.name == "fetchChapterList" }
            val list = awaitRxSingleOrFirst(method.invoke(sourceObj, sManga)) as? List<*> ?: emptyList<Any>()
            list.mapIndexedNotNull { idx, item ->
                if (item == null) return@mapIndexedNotNull null
                val url = readProp(item, "getUrl").orEmpty()
                val title = readProp(item, "getName") ?: "Chapter ${idx + 1}"
                val chNum = runCatching {
                    item.javaClass.getMethod("getChapter_number").invoke(item) as? Float
                }.getOrNull() ?: idx.toFloat()
                MangaChapter(
                    id = "$sourceId:$url",
                    name = title,
                    url = url,
                    chapterNumber = chNum,
                    scanlator = readProp(item, "getScanlator")
                )
            }
        }
    }

    override suspend fun getPages(chapter: MangaChapter): Result<List<MangaPage>> = withContext(ioDispatcher) {
        runCatching {
            val sChapterCls = cls.classLoader!!.loadClass("eu.kanade.tachiyomi.source.model.SChapter")
            val sChapter = sChapterCls.getMethod("create").invoke(null)
            sChapterCls.getMethod("setUrl", String::class.java).invoke(sChapter, chapter.url)
            sChapterCls.getMethod("setName", String::class.java).invoke(sChapter, chapter.name)
            runCatching {
                sChapterCls.getMethod("setChapter_number", Float::class.javaPrimitiveType)
                    .invoke(sChapter, chapter.chapterNumber)
            }
            if (!chapter.scanlator.isNullOrBlank()) {
                runCatching {
                    sChapterCls.getMethod("setScanlator", String::class.java)
                        .invoke(sChapter, chapter.scanlator)
                }
            }
            if (chapter.dateUploadEpochMs > 0L) {
                runCatching {
                    sChapterCls.getMethod("setDate_upload", Long::class.javaPrimitiveType)
                        .invoke(sChapter, chapter.dateUploadEpochMs)
                }
            }
            val method = cls.methods.first { it.name == "fetchPageList" }
            val list = awaitRxSingleOrFirst(method.invoke(sourceObj, sChapter)) as? List<*> ?: emptyList<Any>()
            list.mapIndexedNotNull { idx, p ->
                if (p == null) return@mapIndexedNotNull null
                val imgUrl = resolveUrl(readProp(p, "getImageUrl") ?: readProp(p, "getUrl"))
                    ?: return@mapIndexedNotNull null
                MangaPage(index = idx, imageUrl = imgUrl)
            }
        }
    }

    private fun extractMangaPage(pageObj: Any?): MangaCatalogPage {
        if (pageObj == null) return MangaCatalogPage(emptyList(), false)
        val mangas = runCatching {
            pageObj.javaClass.getMethod("getMangas").invoke(pageObj) as? List<*>
        }.getOrNull() ?: return MangaCatalogPage(emptyList(), false)
        val hasNext = runCatching {
            pageObj.javaClass.getMethod("getHasNextPage").invoke(pageObj) as? Boolean
        }.getOrNull() ?: false
        val items = mangas.mapNotNull { item ->
            if (item == null) return@mapNotNull null
            val url = readProp(item, "getUrl") ?: return@mapNotNull null
            val title = readProp(item, "getTitle") ?: "Untitled"
            MangaSummary(
                id = "$sourceId:$url",
                extensionId = extensionId,
                sourceId = sourceId,
                sourceName = name,
                title = title,
                url = url,
                coverUrl = resolveUrl(readProp(item, "getThumbnail_url")),
                author = readProp(item, "getAuthor")
            )
        }
        return MangaCatalogPage(items = items, hasNextPage = hasNext)
    }

    private fun resolveUrl(raw: String?): String? {
        val cleaned = raw?.trim()?.takeIf { it.isNotBlank() } ?: return null
        return when {
            cleaned.startsWith("http://", ignoreCase = true) ||
                cleaned.startsWith("https://", ignoreCase = true) -> cleaned
            cleaned.startsWith("//") -> "https:$cleaned"
            cleaned.startsWith("/") && baseUrl.isNotBlank() -> "${baseUrl.trimEnd('/')}$cleaned"
            baseUrl.isNotBlank() -> "${baseUrl.trimEnd('/')}/$cleaned"
            else -> cleaned
        }
    }

    private fun buildSManga(summary: MangaSummary): Any {
        val sMangaCls = cls.classLoader!!.loadClass("eu.kanade.tachiyomi.source.model.SManga")
        val sManga = sMangaCls.getMethod("create").invoke(null)
        sMangaCls.getMethod("setUrl", String::class.java).invoke(sManga, summary.url)
        sMangaCls.getMethod("setTitle", String::class.java).invoke(sManga, summary.title)
        return sManga
    }

    private fun awaitRxSingleOrFirst(obs: Any?): Any? {
        if (obs == null) return null
        val toBlocking = obs.javaClass.getMethod("toBlocking")
        val blocking = toBlocking.invoke(obs)
        return blocking.javaClass.getMethod("first").invoke(blocking)
    }

    private fun readProp(target: Any, getter: String): String? =
        runCatching { target.javaClass.getMethod(getter).invoke(target)?.toString() }.getOrNull()
}
