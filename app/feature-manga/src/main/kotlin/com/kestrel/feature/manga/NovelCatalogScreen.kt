// SPDX-License-Identifier: GPL-3.0-or-later
package com.kestrel.feature.manga

import android.annotation.SuppressLint
import android.content.Intent
import android.webkit.CookieManager
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.grid.rememberLazyGridState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowRight
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Extension
import androidx.compose.material.icons.filled.MenuBook
import androidx.compose.material.icons.filled.Public
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.SwapVert
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material.icons.outlined.SwapVert
import androidx.compose.material.icons.outlined.Tune
import androidx.compose.material.icons.outlined.VideoLibrary
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.hilt.navigation.compose.hiltViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import coil3.compose.AsyncImage
import com.kestrel.core.designsystem.GlassSearchField
import com.kestrel.core.designsystem.KestrelTheme
import com.kestrel.core.designsystem.hikariPosterGlow
import com.kestrel.core.designsystem.kestrelNavClearance
import com.kestrel.core.designsystem.posterReveal
import com.kestrel.core.designsystem.rememberHikariPosterGlowColor
import com.kestrel.core.designsystem.rememberKestrelFling
import com.kestrel.core.designsystem.rememberKestrelImageRequest
import com.kestrel.core.network.KestrelCookieJar
import com.kestrel.domain.model.MangaExtensionMetadata
import com.kestrel.domain.model.MangaSummary
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlin.math.roundToInt

private val NovelAccent: Color @Composable get() = rememberMangaThemeColors().accent
private val NovelAccentBright: Color @Composable get() = rememberMangaThemeColors().accent
private val NovelAccentSoft: Color @Composable get() = rememberMangaThemeColors().accent
private val NovelOnAccent: Color @Composable get() = rememberMangaThemeColors().onAccent

/**
 * Direct Novel Provider Selection Page.
 *
 * - Uses [rememberMangaThemeColors] so zero purple accents or gradients appear.
 * - Displays all installed Novel providers directly as selectable items using lazy rendering.
 * - Clicking any provider opens its dedicated [MangaProviderBrowseScreen].
 */
@Composable
fun NovelCatalogScreen(
    onOpenNovelSources: () -> Unit,
    onOpenNovel: (MangaSummary) -> Unit,
    onContinueChapter: (extensionId: String, sourceId: String, novelUrl: String, chapterUrl: String) -> Unit,
    onOpenProvider: (sourceId: String, sourceName: String) -> Unit = { _, _ -> },
    includeStatusBarPadding: Boolean = true,
    showTopHeader: Boolean = true,
    @Suppress("UNUSED_PARAMETER") providerPickerNonce: Int = 0,
    viewModel: NovelCatalogViewModel = hiltViewModel()
) {
    val colors = rememberMangaThemeColors()
    val posterDisplay = KestrelTheme.posterDisplay
    val state by viewModel.uiState.collectAsStateWithLifecycle()
    var filterQuery by rememberSaveable { mutableStateOf("") }
    var webViewSolverUrl by remember { mutableStateOf<String?>(null) }

    val navClearance = kestrelNavClearance()
    val plugins = state.installedNovelPlugins
    val filteredPlugins = remember(plugins, filterQuery) {
        val q = filterQuery.trim().lowercase(Locale.US)
        if (q.isEmpty()) plugins
        else plugins.filter {
            it.name.lowercase(Locale.US).contains(q) ||
                it.lang.lowercase(Locale.US).contains(q) ||
                it.pluginKind.badge.lowercase(Locale.US).contains(q)
        }
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(colors.canvas)
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .then(if (includeStatusBarPadding) Modifier.statusBarsPadding() else Modifier)
        ) {
            if (showTopHeader) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp)
                    ) {
                        Box(
                            modifier = Modifier
                                .size(40.dp)
                                .clip(RoundedCornerShape(12.dp))
                                .background(colors.surfaceLow)
                                .border(1.dp, colors.borderSubtle, RoundedCornerShape(12.dp)),
                            contentAlignment = Alignment.Center
                        ) {
                            Icon(
                                imageVector = Icons.Filled.MenuBook,
                                contentDescription = null,
                                tint = colors.accent,
                                modifier = Modifier.size(20.dp)
                            )
                        }
                        Column {
                            Text(
                                text = "Novels",
                                color = colors.textPrimary,
                                fontSize = 22.sp,
                                fontWeight = FontWeight.Bold
                            )
                            Text(
                                text = "${plugins.size} provider${if (plugins.size == 1) "" else "s"} ready",
                                color = colors.textSecondary,
                                fontSize = 12.sp
                            )
                        }
                    }
                    Row(
                        modifier = Modifier
                            .clip(CircleShape)
                            .background(colors.surfaceLow)
                            .border(1.dp, colors.borderSubtle, CircleShape)
                            .clickable(onClick = onOpenNovelSources)
                            .padding(horizontal = 12.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp)
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.Tune,
                            contentDescription = "Manage Sources",
                            tint = colors.textPrimary,
                            modifier = Modifier.size(16.dp)
                        )
                        Text(
                            text = "Manage",
                            color = colors.textPrimary,
                            fontSize = 12.5.sp,
                            fontWeight = FontWeight.SemiBold
                        )
                    }
                }
            }

            if (plugins.isEmpty() && state.continueReading.isEmpty()) {
                Column(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth()
                        .padding(horizontal = 24.dp)
                        .padding(bottom = navClearance + 24.dp),
                    verticalArrangement = Arrangement.Center,
                    horizontalAlignment = Alignment.CenterHorizontally
                ) {
                    Box(
                        modifier = Modifier
                            .size(68.dp)
                            .clip(RoundedCornerShape(20.dp))
                            .background(colors.surfaceLow)
                            .border(1.dp, colors.borderSubtle, RoundedCornerShape(20.dp)),
                        contentAlignment = Alignment.Center
                    ) {
                        Icon(
                            imageVector = Icons.Filled.MenuBook,
                            contentDescription = null,
                            tint = colors.accent,
                            modifier = Modifier.size(32.dp)
                        )
                    }
                    Spacer(modifier = Modifier.height(16.dp))
                    Text(
                        text = "No Novel Providers Configured",
                        color = colors.textPrimary,
                        fontSize = 19.sp,
                        fontWeight = FontWeight.Bold,
                        textAlign = TextAlign.Center
                    )
                    Spacer(modifier = Modifier.height(8.dp))
                    Text(
                        text = "Add novel plugins in Extension Settings. Configured providers will appear directly here.",
                        color = colors.textSecondary,
                        fontSize = 13.5.sp,
                        lineHeight = 20.sp,
                        textAlign = TextAlign.Center
                    )
                    Spacer(modifier = Modifier.height(20.dp))
                    Row(
                        modifier = Modifier
                            .clip(RoundedCornerShape(14.dp))
                            .background(colors.accent)
                            .clickable(onClick = onOpenNovelSources)
                            .padding(horizontal = 20.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.Tune,
                            contentDescription = null,
                            tint = colors.onAccent,
                            modifier = Modifier.size(17.dp)
                        )
                        Text(
                            text = "Manage Novel Sources in Settings",
                            color = colors.onAccent,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.Bold
                        )
                    }
                }
            } else {
                if (plugins.size > 3) {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 6.dp)
                    ) {
                        GlassSearchField(
                            value = filterQuery,
                            onValueChange = { filterQuery = it },
                            placeholder = "Filter ${plugins.size} novel providers…",
                            onSearch = {},
                            onClear = { filterQuery = "" }
                        )
                    }
                }

                LazyColumn(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth(),
                    flingBehavior = rememberKestrelFling(),
                    contentPadding = PaddingValues(
                        start = 16.dp,
                        end = 16.dp,
                        top = 8.dp,
                        bottom = navClearance + 24.dp
                    ),
                    verticalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    if (state.continueReading.isNotEmpty() && filterQuery.isBlank()) {
                        item(key = "novel_continue_header") {
                            Text(
                                text = "Continue Reading",
                                color = colors.textPrimary,
                                fontSize = 15.sp,
                                fontWeight = FontWeight.Bold,
                                modifier = Modifier.padding(horizontal = 2.dp, vertical = 4.dp)
                            )
                        }
                        item(key = "novel_continue_list") {
                            androidx.compose.foundation.lazy.LazyRow(
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                                contentPadding = PaddingValues(vertical = 2.dp)
                            ) {
                                items(state.continueReading.take(12), key = { it.mangaId }) { entry ->
                                    val req = rememberKestrelImageRequest(entry.coverUrl, emptyMap(), 240, 340)
                                    val glow by rememberHikariPosterGlowColor(
                                        imageUrl = entry.coverUrl,
                                        enabled = posterDisplay.hikariGlow,
                                        headers = emptyMap()
                                    )
                                    Column(
                                        modifier = Modifier
                                            .width(108.dp)
                                            .clickable {
                                                onOpenNovel(
                                                    MangaSummary(
                                                        id = entry.mangaId,
                                                        extensionId = entry.extensionId,
                                                        sourceId = entry.sourceId,
                                                        sourceName = entry.sourceName,
                                                        title = entry.title,
                                                        url = entry.url,
                                                        coverUrl = entry.coverUrl
                                                    )
                                                )
                                            },
                                        verticalArrangement = Arrangement.spacedBy(5.dp)
                                    ) {
                                        Box(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .aspectRatio(0.68f)
                                                .hikariPosterGlow(
                                                    glowColor = glow,
                                                    cornerRadius = 11.dp,
                                                    enabled = posterDisplay.hikariGlow
                                                )
                                                .clip(RoundedCornerShape(11.dp))
                                                .background(colors.surfaceLow)
                                                .border(
                                                    1.dp,
                                                    if (posterDisplay.hikariGlow) glow.copy(alpha = 0.55f) else colors.borderSubtle,
                                                    RoundedCornerShape(11.dp)
                                                )
                                        ) {
                                            if (req != null) {
                                                AsyncImage(
                                                    model = req,
                                                    contentDescription = entry.title,
                                                    contentScale = ContentScale.Crop,
                                                    modifier = Modifier.fillMaxSize()
                                                )
                                            }
                                        }
                                        if (posterDisplay.showTitles) {
                                            Text(
                                                text = entry.title,
                                                color = colors.textPrimary,
                                                fontSize = 12.sp,
                                                fontWeight = FontWeight.SemiBold,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis
                                            )
                                        }
                                    }
                                }
                            }
                            Spacer(modifier = Modifier.height(6.dp))
                        }
                    }

                    item(key = "novel_providers_header") {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 2.dp, vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween
                        ) {
                            Text(
                                text = "Novel Providers",
                                color = colors.textPrimary,
                                fontSize = 15.sp,
                                fontWeight = FontWeight.Bold
                            )
                            Text(
                                text = "${filteredPlugins.size} shown",
                                color = colors.textMuted,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.Medium
                            )
                        }
                    }

                    if (filteredPlugins.isEmpty()) {
                        item(key = "novel_filter_empty") {
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(vertical = 32.dp),
                                contentAlignment = Alignment.Center
                            ) {
                                Text(
                                    text = "No novel providers match \"$filterQuery\"",
                                    color = colors.textSecondary,
                                    fontSize = 13.5.sp
                                )
                            }
                        }
                    } else {
                        items(filteredPlugins, key = { it.id }) { ext ->
                            val resolvedId = ext.sources.firstOrNull()?.id?.ifBlank { ext.id } ?: ext.id
                            val baseUrl = ext.sources.firstOrNull { it.baseUrl.startsWith("http", ignoreCase = true) }?.baseUrl
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(16.dp))
                                    .background(colors.surfaceLow)
                                    .border(1.dp, colors.borderSubtle, RoundedCornerShape(16.dp))
                                    .clickable { onOpenProvider(resolvedId, ext.name) }
                                    .padding(horizontal = 14.dp, vertical = 13.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(12.dp)
                            ) {
                                Box(
                                    modifier = Modifier
                                        .size(40.dp)
                                        .clip(RoundedCornerShape(11.dp))
                                        .background(colors.surface)
                                        .border(1.dp, colors.borderSubtle, RoundedCornerShape(11.dp)),
                                    contentAlignment = Alignment.Center
                                ) {
                                    Icon(
                                        imageVector = Icons.Filled.MenuBook,
                                        contentDescription = null,
                                        tint = colors.accent,
                                        modifier = Modifier.size(19.dp)
                                    )
                                }

                                Column(
                                    modifier = Modifier.weight(1f),
                                    verticalArrangement = Arrangement.spacedBy(3.dp)
                                ) {
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                                    ) {
                                        Text(
                                            text = ext.name,
                                            color = colors.textPrimary,
                                            fontSize = 14.5.sp,
                                            fontWeight = FontWeight.SemiBold,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                            modifier = Modifier.weight(1f, fill = false)
                                        )
                                        if (ext.lang.isNotBlank()) {
                                            Box(
                                                modifier = Modifier
                                                    .clip(RoundedCornerShape(6.dp))
                                                    .background(colors.surfaceHigh)
                                                    .padding(horizontal = 6.dp, vertical = 2.dp)
                                            ) {
                                                Text(
                                                    text = ext.lang.uppercase(Locale.US),
                                                    color = colors.textSecondary,
                                                    fontSize = 10.sp,
                                                    fontWeight = FontWeight.Bold
                                                )
                                            }
                                        }
                                    }
                                    Text(
                                        text = ext.pluginKind.badge,
                                        color = colors.textSecondary,
                                        fontSize = 12.sp,
                                        maxLines = 1
                                    )
                                }

                                if (baseUrl != null) {
                                    Box(
                                        modifier = Modifier
                                            .size(34.dp)
                                            .clip(CircleShape)
                                            .background(colors.surface)
                                            .border(1.dp, colors.borderSubtle, CircleShape)
                                            .clickable { webViewSolverUrl = baseUrl },
                                        contentAlignment = Alignment.Center
                                    ) {
                                        Icon(
                                            imageVector = Icons.Filled.Public,
                                            contentDescription = "Open ${ext.name} in WebView",
                                            tint = colors.textSecondary,
                                            modifier = Modifier.size(16.dp)
                                        )
                                    }
                                }

                                Icon(
                                    imageVector = Icons.AutoMirrored.Outlined.KeyboardArrowRight,
                                    contentDescription = "Open ${ext.name}",
                                    tint = colors.textSecondary,
                                    modifier = Modifier.size(20.dp)
                                )
                            }
                        }
                    }
                }
            }
        }

        webViewSolverUrl?.let { targetUrl ->
            NovelWebViewSolverDialog(
                initialUrl = targetUrl,
                onDismiss = { webViewSolverUrl = null },
                onDoneAndReload = {
                    webViewSolverUrl = null
                }
            )
        }
    }
}

@Composable
private fun NovelWebViewSolverDialog(
    initialUrl: String,
    onDoneAndReload: () -> Unit,
    onDismiss: () -> Unit
) {
    val colors = rememberMangaThemeColors()
    var currentUrl by remember(initialUrl) { mutableStateOf(initialUrl) }
    var webViewRef by remember { mutableStateOf<WebView?>(null) }

    fun syncCookiesAndUa(view: WebView?, loadedUrl: String? = null) {
        val ua = runCatching { view?.settings?.userAgentString }.getOrNull()
        if (!ua.isNullOrBlank()) {
            KestrelCookieJar.defaultWebViewUserAgent = ua
        }
        val target = loadedUrl?.takeIf { it.startsWith("http", ignoreCase = true) } ?: currentUrl
        KestrelCookieJar.syncFromWebView(target, ua)
        if (target != initialUrl) {
            KestrelCookieJar.syncFromWebView(initialUrl, ua)
        }
    }

    DisposableEffect(Unit) {
        onDispose {
            runCatching {
                syncCookiesAndUa(webViewRef)
                webViewRef?.stopLoading()
                webViewRef?.destroy()
                webViewRef = null
            }
        }
    }

    Dialog(
        onDismissRequest = {
            syncCookiesAndUa(webViewRef)
            onDismiss()
        },
        properties = DialogProperties(usePlatformDefaultWidth = false)
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .background(colors.canvas)
                .statusBarsPadding()
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(colors.surfaceLow)
                    .padding(horizontal = 12.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                IconButton(
                    onClick = {
                        syncCookiesAndUa(webViewRef)
                        onDismiss()
                    },
                    modifier = Modifier.size(36.dp)
                ) {
                    Icon(
                        imageVector = Icons.Outlined.Close,
                        contentDescription = "Close WebView",
                        tint = colors.textPrimary,
                        modifier = Modifier.size(20.dp)
                    )
                }
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = "Verify in WebView",
                        color = colors.textPrimary,
                        fontSize = 14.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1
                    )
                    Text(
                        text = currentUrl,
                        color = colors.textSecondary,
                        fontSize = 11.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
                IconButton(
                    onClick = { webViewRef?.reload() },
                    modifier = Modifier.size(36.dp)
                ) {
                    Icon(
                        imageVector = Icons.Outlined.Refresh,
                        contentDescription = "Reload",
                        tint = colors.textPrimary,
                        modifier = Modifier.size(20.dp)
                    )
                }
                Text(
                    text = "Done",
                    color = NovelOnAccent,
                    fontSize = 13.sp,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier
                        .clip(CircleShape)
                        .background(NovelAccentSoft)
                        .clickable {
                            syncCookiesAndUa(webViewRef)
                            onDoneAndReload()
                        }
                        .padding(horizontal = 16.dp, vertical = 8.dp)
                )
            }
            HorizontalDivider(color = colors.borderSubtle, thickness = 0.8.dp)
            AndroidView(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f),
                factory = { ctx ->
                    val cm = runCatching { CookieManager.getInstance() }.getOrNull()
                    runCatching { cm?.setAcceptCookie(true) }
                    WebView(ctx).apply {
                        settings.javaScriptEnabled = true
                        settings.domStorageEnabled = true
                        settings.databaseEnabled = true
                        settings.loadsImagesAutomatically = true
                        settings.useWideViewPort = true
                        settings.loadWithOverviewMode = true
                        settings.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
                        runCatching { cm?.setAcceptThirdPartyCookies(this, true) }
                        webViewClient = object : WebViewClient() {
                            override fun onPageFinished(view: WebView?, url: String?) {
                                super.onPageFinished(view, url)
                                if (!url.isNullOrBlank()) {
                                    currentUrl = url
                                }
                                syncCookiesAndUa(view, url)
                            }
                        }
                        webViewRef = this
                        loadUrl(initialUrl)
                    }
                }
            )
        }
    }
}



@Composable
fun NovelDetailsScreen(
    onBack: () -> Unit,
    onReadChapter: (extensionId: String, sourceId: String, novelUrl: String, chapterUrl: String) -> Unit,
    viewModel: NovelDetailsViewModel = hiltViewModel()
) {
    val colors = rememberMangaThemeColors()
    val state by viewModel.uiState.collectAsStateWithLifecycle()
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val listState = rememberLazyListState()

    var synopsisExpanded by rememberSaveable { mutableStateOf(false) }
    var showUnreadOnly by rememberSaveable { mutableStateOf(false) }
    var showOverflowMenu by remember { mutableStateOf(false) }
    var showContinueDropdown by remember { mutableStateOf(false) }
    var selectedDockTab by rememberSaveable { mutableIntStateOf(0) }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(colors.canvas)
    ) {
        when {
            state.isLoading -> {
                Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(color = NovelAccent)
                }
            }
            state.details == null -> {
                Column(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(32.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.Center
                ) {
                    Text(
                        text = state.error ?: "Failed to load novel details",
                        color = colors.textPrimary,
                        fontSize = 15.sp,
                        fontWeight = FontWeight.SemiBold
                    )
                    Spacer(Modifier.height(14.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        Box(
                            modifier = Modifier
                                .clip(CircleShape)
                                .background(colors.surfaceLow)
                                .border(1.dp, colors.borderSubtle, CircleShape)
                                .clickable(onClick = onBack)
                                .padding(horizontal = 18.dp, vertical = 10.dp)
                        ) {
                            Text("Back", color = colors.textPrimary, fontSize = 13.sp)
                        }
                        Box(
                            modifier = Modifier
                                .clip(CircleShape)
                                .background(NovelAccent)
                                .clickable { viewModel.load() }
                                .padding(horizontal = 18.dp, vertical = 10.dp)
                        ) {
                            Text("Retry", color = NovelOnAccent, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                        }
                    }
                }
            }
            else -> {
                val details = state.details!!
                val readIds = state.progress?.readChapterIds.orEmpty()
                val sortedChapters = remember(details.chapters, state.sortDescending) {
                    if (state.sortDescending) details.chapters.reversed() else details.chapters
                }
                val filteredChapters = remember(sortedChapters, showUnreadOnly, readIds) {
                    if (!showUnreadOnly) sortedChapters
                    else sortedChapters.filter { ch -> ch.id !in readIds && ch.url !in readIds }
                }
                val readCount = remember(details.chapters, readIds) {
                    details.chapters.count { it.id in readIds || it.url in readIds }
                }
                val totalChapters = details.chapters.size
                val overallProgressFraction = remember(readCount, totalChapters, state.progress) {
                    when {
                        totalChapters > 0 && readCount > 0 ->
                            (readCount.toFloat() / totalChapters.toFloat()).coerceIn(0f, 1f)
                        state.progress != null && state.progress!!.totalPages > 0 ->
                            ((state.progress!!.lastPageRead + 1).toFloat() / state.progress!!.totalPages.toFloat()).coerceIn(0f, 1f)
                        else -> 0f
                    }
                }
                val overallPercent = (overallProgressFraction * 100f).roundToInt()

                val resumeChapter = remember(details.chapters, state.progress) {
                    val lastId = state.progress?.lastChapterId
                    details.chapters.firstOrNull { it.id == lastId }
                        ?: details.chapters.firstOrNull { it.id !in readIds && it.url !in readIds }
                        ?: details.chapters.firstOrNull()
                }
                val firstChapter = remember(details.chapters) { details.chapters.firstOrNull() }
                val latestChapter = remember(details.chapters) { details.chapters.lastOrNull() }
                val estimatedMinutesLeft = remember(totalChapters, readCount) {
                    ((totalChapters - readCount).coerceAtLeast(0)) * 5
                }
                val accentBlue = EditorialBlueAccent

                EditorialDetailBackdrop(
                    coverUrl = details.summary.coverUrl,
                    headers = details.summary.coverHeaders
                )

                LazyColumn(
                    state = listState,
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(bottom = 148.dp)
                ) {
                    // 1. Top Floating Action Bar
                    item(key = "novel_top_bar") {
                        EditorialDetailTopBar(
                            onBack = onBack,
                            onShare = {
                                val shareIntent = Intent(Intent.ACTION_SEND).apply {
                                    type = "text/plain"
                                    putExtra(Intent.EXTRA_SUBJECT, details.summary.title)
                                    putExtra(Intent.EXTRA_TEXT, "${details.summary.title}\n${details.summary.url}")
                                }
                                context.startActivity(Intent.createChooser(shareIntent, "Share novel"))
                            },
                            secondaryIcon = Icons.Outlined.Refresh,
                            secondaryContentDescription = "Refresh novel",
                            onSecondaryClick = { viewModel.load() },
                            overflowExpanded = showOverflowMenu,
                            onOverflowExpandedChange = { showOverflowMenu = it },
                            overflowContent = {
                                DropdownMenuItem(
                                    text = { Text("Refresh chapters") },
                                    leadingIcon = { Icon(Icons.Outlined.Refresh, contentDescription = null) },
                                    onClick = {
                                        showOverflowMenu = false
                                        viewModel.load()
                                    }
                                )
                                DropdownMenuItem(
                                    text = { Text(if (state.sortDescending) "Sort oldest first" else "Sort newest first") },
                                    leadingIcon = { Icon(Icons.Outlined.SwapVert, contentDescription = null) },
                                    onClick = {
                                        showOverflowMenu = false
                                        viewModel.toggleChapterSort()
                                    }
                                )
                            }
                        )
                    }

                    // 2. Hero Identity Section (Cover + Title + Source/Tracking Pills + Quick Actions)
                    item(key = "novel_hero") {
                        EditorialDetailHero(
                            title = details.summary.title,
                            coverUrl = details.summary.coverUrl,
                            coverHeaders = details.summary.coverHeaders,
                            formatBadge = "NOVEL",
                            rating = details.summary.rating,
                            sourceName = details.summary.sourceName,
                            trackingLabel = if (state.progress?.lastChapterId != null) {
                                "Reading • $overallPercent%"
                            } else {
                                "Light Novel"
                            },
                            isFavorite = details.isFavorite,
                            statusPillLabel = when {
                                details.isFavorite && state.progress?.lastChapterId != null -> "Reading"
                                details.isFavorite -> "In Library"
                                else -> "Add"
                            },
                            onSourceClick = { viewModel.load() },
                            onTrackingClick = {
                                scope.launch { listState.animateScrollToItem(3) }
                            },
                            onJumpToChapters = {
                                selectedDockTab = 0
                                scope.launch { listState.animateScrollToItem(5) }
                            },
                            onToggleFavorite = { viewModel.toggleFavorite() }
                        )
                    }

                    // 3. Full-Width "Continue reading" CTA + Chapter Jump Dropdown
                    if (resumeChapter != null) {
                        item(key = "novel_cta") {
                            EditorialContinueCtaRow(
                                isResuming = state.progress?.lastChapterId != null,
                                chapterLabel = resumeChapter.name,
                                onPrimaryClick = {
                                    onReadChapter(
                                        viewModel.extensionId,
                                        viewModel.sourceId,
                                        viewModel.novelUrl,
                                        resumeChapter.url
                                    )
                                },
                                dropdownExpanded = showContinueDropdown,
                                onDropdownExpandedChange = { showContinueDropdown = it },
                                dropdownContent = {
                                    if (firstChapter != null) {
                                        DropdownMenuItem(
                                            text = { Text("First chapter (${firstChapter.name})") },
                                            onClick = {
                                                showContinueDropdown = false
                                                onReadChapter(
                                                    viewModel.extensionId,
                                                    viewModel.sourceId,
                                                    viewModel.novelUrl,
                                                    firstChapter.url
                                                )
                                            }
                                        )
                                    }
                                    if (latestChapter != null) {
                                        DropdownMenuItem(
                                            text = { Text("Latest chapter (${latestChapter.name})") },
                                            onClick = {
                                                showContinueDropdown = false
                                                onReadChapter(
                                                    viewModel.extensionId,
                                                    viewModel.sourceId,
                                                    viewModel.novelUrl,
                                                    latestChapter.url
                                                )
                                            }
                                        )
                                    }
                                    DropdownMenuItem(
                                        text = { Text(if (state.sortDescending) "Sort oldest first" else "Sort newest first") },
                                        onClick = {
                                            showContinueDropdown = false
                                            viewModel.toggleChapterSort()
                                        }
                                    )
                                }
                            )
                        }
                    }

                    // 4. Frosted Metadata & Progress Card
                    item(key = "novel_metadata_card") {
                        val authorText = details.summary.author?.takeIf { it.isNotBlank() }
                            ?: details.artist?.takeIf { it.isNotBlank() }
                            ?: "Unknown author"
                        val statusText = details.summary.status?.takeIf { it.isNotBlank() } ?: "Ongoing"
                        val timeText = if (estimatedMinutesLeft > 0) {
                            "About $estimatedMinutesLeft min left"
                        } else {
                            details.summary.sourceName
                        }
                        EditorialMetadataProgressCard(
                            author = authorText,
                            status = statusText,
                            formatLabel = "Novel",
                            chapterRatio = "$readCount/$totalChapters",
                            secondaryMetaIcon = Icons.Outlined.Schedule,
                            secondaryMetaLabel = timeText,
                            progressFraction = overallProgressFraction,
                            progressPercent = overallPercent,
                            onChaptersRatioClick = {
                                selectedDockTab = 0
                                scope.launch { listState.animateScrollToItem(5) }
                            }
                        )
                    }

                    // 5. Expandable Description Card + Genre Chips
                    item(key = "novel_description_card") {
                        EditorialDescriptionCard(
                            description = details.description ?: details.summary.description,
                            genres = details.genres,
                            expanded = synopsisExpanded,
                            onToggleExpand = { synopsisExpanded = !synopsisExpanded }
                        )
                    }

                    // 6. Clean Chapters Card Header
                    item(key = "novel_chapters_header") {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 16.dp)
                                .padding(top = 12.dp)
                                .clip(RoundedCornerShape(topStart = 22.dp, topEnd = 22.dp))
                                .background(colors.surfaceLow)
                                .border(
                                    width = 1.dp,
                                    color = colors.borderSubtle,
                                    shape = RoundedCornerShape(topStart = 22.dp, topEnd = 22.dp)
                                )
                                .padding(horizontal = 16.dp, vertical = 14.dp),
                            verticalArrangement = Arrangement.spacedBy(10.dp)
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween,
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                                ) {
                                    Text(
                                        text = "Chapters",
                                        color = colors.textPrimary,
                                        fontSize = 18.sp,
                                        fontWeight = FontWeight.Bold
                                    )
                                    Box(
                                        modifier = Modifier
                                            .clip(CircleShape)
                                            .background(colors.surface)
                                            .padding(horizontal = 9.dp, vertical = 2.dp)
                                    ) {
                                        Text(
                                            text = "${filteredChapters.size}",
                                            color = colors.textSecondary,
                                            fontSize = 12.sp,
                                            fontWeight = FontWeight.SemiBold
                                        )
                                    }
                                }
                                IconButton(
                                    onClick = { viewModel.toggleChapterSort() },
                                    modifier = Modifier.size(34.dp)
                                ) {
                                    Icon(
                                        imageVector = Icons.Outlined.SwapVert,
                                        contentDescription = "Sort Chapters",
                                        tint = accentBlue,
                                        modifier = Modifier.size(22.dp)
                                    )
                                }
                            }

                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                Box(
                                    modifier = Modifier
                                        .clip(CircleShape)
                                        .background(if (!showUnreadOnly) accentBlue else colors.surface)
                                        .border(
                                            1.dp,
                                            if (!showUnreadOnly) accentBlue else colors.borderSubtle,
                                            CircleShape
                                        )
                                        .clickable { showUnreadOnly = false }
                                        .padding(horizontal = 12.dp, vertical = 5.dp)
                                ) {
                                    Text(
                                        text = "All",
                                        color = if (!showUnreadOnly) Color.White else colors.textSecondary,
                                        fontSize = 12.sp,
                                        fontWeight = FontWeight.SemiBold
                                    )
                                }
                                Box(
                                    modifier = Modifier
                                        .clip(CircleShape)
                                        .background(if (showUnreadOnly) accentBlue else colors.surface)
                                        .border(
                                            1.dp,
                                            if (showUnreadOnly) accentBlue else colors.borderSubtle,
                                            CircleShape
                                        )
                                        .clickable { showUnreadOnly = !showUnreadOnly }
                                        .padding(horizontal = 12.dp, vertical = 5.dp)
                                ) {
                                    Text(
                                        text = "Unread",
                                        color = if (showUnreadOnly) Color.White else colors.textSecondary,
                                        fontSize = 12.sp,
                                        fontWeight = FontWeight.SemiBold
                                    )
                                }
                            }
                        }
                    }

                    if (filteredChapters.isEmpty()) {
                        item(key = "novel_chapters_empty") {
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 16.dp)
                                    .clip(RoundedCornerShape(bottomStart = 22.dp, bottomEnd = 22.dp))
                                    .background(colors.surfaceLow)
                                    .border(
                                        1.dp,
                                        colors.borderSubtle,
                                        RoundedCornerShape(bottomStart = 22.dp, bottomEnd = 22.dp)
                                    )
                                    .padding(28.dp),
                                contentAlignment = Alignment.Center
                            ) {
                                Text(
                                    text = "No chapters available",
                                    color = colors.textSecondary,
                                    fontSize = 13.sp
                                )
                            }
                        }
                    } else {
                        items(
                            count = filteredChapters.size,
                            key = { i -> filteredChapters[i].id }
                        ) { i ->
                            val chapter = filteredChapters[i]
                            val isLast = i == filteredChapters.lastIndex
                            val isRead = chapter.id in readIds || chapter.url in readIds
                            val isCurrent = chapter.id == state.progress?.lastChapterId
                            val dateLabel = remember(chapter.dateUploadEpochMs) {
                                if (chapter.dateUploadEpochMs > 0L) {
                                    SimpleDateFormat("MMM d, yyyy", Locale.US).format(Date(chapter.dateUploadEpochMs))
                                } else null
                            }
                            val rowShape = if (isLast) {
                                RoundedCornerShape(bottomStart = 22.dp, bottomEnd = 22.dp)
                            } else {
                                RoundedCornerShape(0.dp)
                            }
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 16.dp)
                                    .clip(rowShape)
                                    .background(colors.surfaceLow)
                                    .border(0.5.dp, colors.borderSubtle.copy(alpha = 0.55f), rowShape)
                                    .clickable {
                                        onReadChapter(
                                            viewModel.extensionId,
                                            viewModel.sourceId,
                                            viewModel.novelUrl,
                                            chapter.url
                                        )
                                    }
                            ) {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = 16.dp, vertical = 14.dp),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    Column(
                                        modifier = Modifier.weight(1f),
                                        verticalArrangement = Arrangement.spacedBy(3.dp)
                                    ) {
                                        Text(
                                            text = chapter.name,
                                            color = when {
                                                isCurrent -> accentBlue
                                                isRead -> colors.textMuted
                                                else -> colors.textPrimary
                                            },
                                            fontSize = 15.sp,
                                            fontWeight = if (isRead && !isCurrent) FontWeight.Normal else FontWeight.SemiBold,
                                            maxLines = 2,
                                            overflow = TextOverflow.Ellipsis
                                        )
                                        if (dateLabel != null) {
                                            Text(
                                                text = dateLabel,
                                                color = colors.textMuted,
                                                fontSize = 12.sp
                                            )
                                        }
                                    }
                                    Spacer(Modifier.width(10.dp))
                                    when {
                                        isCurrent -> {
                                            Text(
                                                text = if (overallPercent > 0) "$overallPercent%" else "Reading",
                                                color = accentBlue,
                                                fontSize = 13.sp,
                                                fontWeight = FontWeight.SemiBold
                                            )
                                        }
                                        isRead -> {
                                            Text(
                                                text = "Read",
                                                color = colors.textMuted,
                                                fontSize = 12.sp,
                                                fontWeight = FontWeight.Medium
                                            )
                                        }
                                    }
                                }
                                if (!isLast) {
                                    HorizontalDivider(
                                        color = colors.borderSubtle.copy(alpha = 0.6f),
                                        thickness = 0.6.dp,
                                        modifier = Modifier.padding(horizontal = 16.dp)
                                    )
                                }
                            }
                        }
                    }
                }

                // Bottom Floating Dock matching Manga Detail screen
                EditorialFloatingBottomDock(
                    selectedTab = selectedDockTab,
                    onSelectTab = { tab ->
                        selectedDockTab = tab
                        scope.launch {
                            when (tab) {
                                0 -> listState.animateScrollToItem(5)
                                1 -> listState.animateScrollToItem(0)
                                else -> listState.animateScrollToItem(4)
                            }
                        }
                    },
                    continueLabel = if (state.progress?.lastChapterId != null) "Continue" else "Read",
                    canContinue = resumeChapter != null,
                    onContinueClick = {
                        resumeChapter?.let { ch ->
                            onReadChapter(
                                viewModel.extensionId,
                                viewModel.sourceId,
                                viewModel.novelUrl,
                                ch.url
                            )
                        }
                    },
                    onContinueMenuClick = { showContinueDropdown = true },
                    modifier = Modifier.align(Alignment.BottomCenter)
                )
            }
        }
    }
}
