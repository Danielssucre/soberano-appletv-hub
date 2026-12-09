// ==============================================================================
// SOBERANO PHANTOM-SWARM CLIENT ENGINE (Universal Torrents on HTTPS Port 443)
// ==============================================================================
let soberanoLoaded = false;
let activeSoberanoItem = null;
let activeSoberanoStreams = [];

async function loadSoberanoView(forceRefresh = false) {
    if (soberanoLoaded && !forceRefresh) return;
    soberanoLoaded = true;
    renderSoberanoMostSearched();

    if (currentSpanishOnlyFilter) {
        fetchAndRenderSoberanoRow(`${PROXY_BASE}/api/tmdb/discover/movie?with_original_language=es&sort_by=popularity.desc`, 'trackSoberanoTopMovies', 'movie');
        fetchAndRenderSoberanoRow(`${PROXY_BASE}/api/tmdb/discover/tv?with_original_language=es&sort_by=popularity.desc`, 'trackSoberanoTopSeries', 'tv');
        fetchAndRenderSoberanoRow(`${PROXY_BASE}/api/tmdb/discover/movie?with_genres=99&with_original_language=es&sort_by=popularity.desc`, 'trackSoberanoTopDocs', 'movie');
    } else {
        fetchAndRenderSoberanoRow(`${PROXY_BASE}/api/tmdb/trending/movie/day`, 'trackSoberanoTopMovies', 'movie');
        fetchAndRenderSoberanoRow(`${PROXY_BASE}/api/tmdb/trending/tv/week`, 'trackSoberanoTopSeries', 'tv');
        fetchAndRenderSoberanoRow(`${PROXY_BASE}/api/tmdb/discover/movie?with_genres=99&sort_by=popularity.desc`, 'trackSoberanoTopDocs', 'movie');
    }
}

let activeSoberanoCategory = 'all';

function setSoberanoCategory(cat, btn) {
    activeSoberanoCategory = cat || 'all';
    document.querySelectorAll('#soberanoCategoryChips .genre-chip[data-sob-cat]').forEach(el => {
        el.classList.remove('active');
    });
    if (btn) btn.classList.add('active');
    const inp = document.getElementById('soberanoSearchInput');
    if (inp && inp.value.trim().length > 0) {
        executeSoberanoSearch();
    }
}

function renderSoberanoMostSearched() {
    const row = document.getElementById('soberanoMostSearchedRow');
    if (!row) return;
    row.innerHTML = '<span style="font-size:12px; font-weight:700; color:#8e8e93; text-transform:uppercase; letter-spacing:0.6px;">Más buscados:</span>';
    getMostSearchedTerms().slice(0, 6).forEach(term => {
        const b = document.createElement('button');
        b.className = 'genre-chip';
        b.style.cssText = 'padding:6px 12px; font-size:12px;';
        b.textContent = term;
        b.onclick = () => quickSoberanoSearch(term);
        row.appendChild(b);
    });
}

async function fetchAndRenderSoberanoRow(url, containerId, mediaType) {
    const container = document.getElementById(containerId);
    if (!container) return;
    container.innerHTML = '<div style="color:var(--text-muted); padding:20px;"><i class="fa fa-spinner fa-spin"></i> Cargando enjambre global...</div>';

    try {
        const resp = await fetch(url);
        const data = await resp.json();
        let metas = [];
        if (data && Array.isArray(data.metas)) {
            metas = data.metas;
        } else if (data && Array.isArray(data.results)) {
            metas = data.results.map(r => ({
                id: String(r.id),
                name: r.title || r.name,
                title: r.title || r.name,
                poster: r.poster_path ? (r.poster_path.startsWith('http') ? r.poster_path : `https://image.tmdb.org/t/p/w500${r.poster_path}`) : '',
                releaseInfo: (r.release_date || r.first_air_date || '').substring(0, 4),
                genres: r.genre_ids || []
            }));
        }

        if (metas.length === 0) {
            container.innerHTML = '<div style="color:var(--text-muted); padding:20px;">No hay títulos disponibles</div>';
            return;
        }

        container.innerHTML = '';
        metas.slice(0, 18).forEach(item => {
            const card = createSoberanoCard(item, mediaType);
            container.appendChild(card);
        });
    } catch (e) {
        container.innerHTML = `<div style="color:var(--text-muted); padding:20px;">Error conectando al enjambre: ${e.message}</div>`;
    }
}

function createSoberanoCard(item, mediaType = 'movie') {
    const card = document.createElement('div');
    card.className = 'tv-card';
    card.tabIndex = 0;

    const title = item.name || item.title || 'Sin título';
    const isDirectP2P = !!(item.direct_p2p || item.source === 'direct_p2p');
    const poster = item.poster || (isDirectP2P ? '' : getCanonicalPoster('', title));
    const year = (item.releaseInfo || item.year || '').substring(0, 4);
    const catTag = item.categoryLabel || (mediaType === 'tv' ? 'Serie' : 'Película');
    const subLine = isDirectP2P
        ? `${item.seeds || 0} seeds${item.sizeLabel ? ' • ' + item.sizeLabel : (item.sizeBytes ? ' • ' + (item.sizeBytes / (1024*1024*1024)).toFixed(2) + ' GB' : '')}`
        : `${year ? year + ' • ' : ''}${catTag}`;

    card.onclick = () => openSoberanoSwarmModal(item, mediaType);
    card.onkeydown = (e) => {
        if (e.key === 'Enter') openSoberanoSwarmModal(item, mediaType);
    };

    const visualHeader = poster
        ? `<img class="poster-img" src="${poster}" alt="${escapeHtml(title)}" loading="lazy" decoding="async" onerror="handleImageError(this)">`
        : `<div style="width:100%; height:100%; display:flex; flex-direction:column; align-items:center; justify-content:center; padding:14px; text-align:center; background:linear-gradient(145deg, #161c28 0%, #0d1119 100%);">
                <i class="fa ${catTag === 'Curso' ? 'fa-graduation-cap' : (catTag === 'Documental' ? 'fa-earth-americas' : 'fa-bolt')}" style="font-size:28px; color:#0a84ff; margin-bottom:10px;"></i>
                <div style="font-size:13px; font-weight:700; color:#fff; line-height:1.3; display:-webkit-box; -webkit-line-clamp:3; -webkit-box-orient:vertical; overflow:hidden;">${escapeHtml(title)}</div>
           </div>`;

    card.innerHTML = `
        <div class="poster-container">
            ${visualHeader}
            <span class="card-pill-tag">${escapeHtml(catTag)}</span>
            <div class="card-play-hover-icon"><i class="fa fa-play"></i></div>
        </div>
        <div class="poster-info">
            <div class="poster-title" title="${escapeHtml(title)}">${escapeHtml(title)}</div>
            <div class="poster-sub">${escapeHtml(subLine)}</div>
        </div>
    `;
    return card;
}

function onSoberanoSearchInputChange(val) {
    const clearBtn = document.getElementById('btnSoberanoSearchClear');
    if (clearBtn) {
        clearBtn.style.display = (val && val.trim().length > 0) ? 'inline-flex' : 'none';
    }
}

function clearSoberanoSearch() {
    const input = document.getElementById('soberanoSearchInput');
    if (input) {
        input.value = '';
        input.focus();
    }
    const clearBtn = document.getElementById('btnSoberanoSearchClear');
    if (clearBtn) clearBtn.style.display = 'none';
    const secResults = document.getElementById('sectionSoberanoResults');
    if (secResults) secResults.style.display = 'none';
}

function quickSoberanoSearch(term) {
    const input = document.getElementById('soberanoSearchInput');
    if (input) {
        input.value = term;
        onSoberanoSearchInputChange(term);
        executeSoberanoSearch();
    }
}

async function executeSoberanoSearch() {
    const input = document.getElementById('soberanoSearchInput');
    const query = input ? input.value.trim() : '';
    if (!query) return;
    recordSearchTerm(query);
    renderSoberanoMostSearched();

    // Detección de Magnet Link o InfoHash pegado directamente
    if (query.startsWith('magnet:') || /^[a-fA-F0-9]{40}$/.test(query)) {
        showToast('🧲 Enlace Magnet / InfoHash detectado. Abriendo enjambre...');
        const customTorrent = {
            id: query,
            name: 'Torrente Personal (Magnet)',
            title: query.slice(0, 40) + '...',
            poster: '',
            releaseInfo: 'P2P'
        };
        openSoberanoSwarmModal(customTorrent, 'movie');
        return;
    }

    const secResults = document.getElementById('sectionSoberanoResults');
    const grid = document.getElementById('gridSoberanoResults');
    const titleEl = document.getElementById('soberanoResultsTitle');
    const countEl = document.getElementById('soberanoResultsCount');

    if (secResults) secResults.style.display = 'block';
    if (grid) grid.innerHTML = '<div style="color:var(--text-muted); padding:40px; grid-column:1/-1; text-align:center;"><i class="fa fa-spinner fa-spin fa-2x"></i><p style="margin-top:10px;">Buscando en catálogo global de torrents...</p></div>';
    if (titleEl) titleEl.innerHTML = `<i class="fa fa-search" style="color:#e879f9;"></i> Resultados para "${escapeHtml(query)}"`;

    try {
        const resp = await fetch(`${PROXY_BASE}/api/soberano/search?q=${encodeURIComponent(query)}&cat=${encodeURIComponent(activeSoberanoCategory || 'all')}`);
        const data = await resp.json();
        const results = (data && Array.isArray(data.results)) ? data.results : [];

        if (countEl) countEl.textContent = `${results.length} encontrados`;

        if (results.length === 0) {
            grid.innerHTML = '<div style="color:var(--text-muted); padding:40px; grid-column:1/-1; text-align:center;">No se encontraron resultados en el enjambre para esta categoría.</div>';
            return;
        }

        grid.innerHTML = '';
        results.forEach(res => {
            const card = createSoberanoCard({
                ...res,
                id: res.id,
                name: res.title,
                poster: res.poster,
                releaseInfo: res.year
            }, res.type);
            grid.appendChild(card);
        });

        secResults.scrollIntoView({ behavior: (window.webOS || navigator.userAgent.includes('Web0S')) ? 'auto' : 'smooth' });
        setTimeout(() => {
            const firstCard = grid.querySelector('.catalog-card, .tv-card');
            if (firstCard && typeof SpatialNav !== 'undefined') {
                SpatialNav.focusElement(firstCard);
            }
        }, 300);
    } catch (err) {
        if (grid) grid.innerHTML = `<div style="color:var(--text-muted); padding:40px; grid-column:1/-1; text-align:center;">Error en búsqueda: ${err.message}</div>`;
    }
}

let currentSoberanoSeason = 1;
let currentSoberanoEpisode = 1;
let soberanoCachedVideos = [];

async function openSoberanoSwarmModal(item, mediaType = 'movie', targetSeason = 1, targetEpisode = 1) {
    FocusManager.push(document.activeElement);
    const isTv = mediaType === 'tv' || mediaType === 'series' || item.type === 'tv' || item.media_type === 'tv' || item.mediaType === 'tv' || !!item.season;
    activeSoberanoItem = { ...item, mediaType: isTv ? 'tv' : 'movie' };
    currentSoberanoSeason = parseInt(targetSeason || 1, 10) || 1;
    currentSoberanoEpisode = parseInt(targetEpisode || 1, 10) || 1;
    const modal = document.getElementById('soberanoSwarmModal');
    const titleEl = document.getElementById('soberanoSwarmTitle');
    const bannerEl = document.getElementById('soberanoSwarmBanner');
    const typeBadge = document.getElementById('soberanoSwarmTypeBadge');
    const epBar = document.getElementById('soberanoEpisodeSelectorBar');
    const listEl = document.getElementById('soberanoTorrentList');
    const countBadge = document.getElementById('soberanoTorrentCountBadge');

    const title = item.name || item.title || 'Sin título';
    const banner = item.backdrop || item.poster || getCanonicalPoster('', title);

    if (titleEl) titleEl.textContent = title;
    if (bannerEl) bannerEl.src = banner;
    if (typeBadge) typeBadge.textContent = isTv ? '📺 Serie / Anime' : '🎬 Película';
    if (countBadge) countBadge.textContent = 'Consultando enjambre...';
    if (listEl) listEl.innerHTML = '<div style="color:var(--text-muted); padding:30px; text-align:center;"><i class="fa fa-spinner fa-spin fa-2x"></i><p style="margin-top:10px;">Consultando enjambre global de torrents...</p></div>';

    modal.classList.add('active');
    setTimeout(() => {
        const firstFocus = modal.querySelector('.season-tab, .torrent-item-card, .sheet-close-btn');
        if (firstFocus && typeof SpatialNav !== 'undefined') SpatialNav.focusElement(firstFocus, true);
    }, 100);

    // Si es un torrent P2P directo (Curso, Documental independiente, Pack multi-archivo), listar sus archivos reales en RAM
    if (item.direct_p2p && item.infoHash) {
        if (epBar) epBar.style.display = 'none';
        if (typeBadge) typeBadge.textContent = item.categoryLabel || 'Torrent P2P';
        loadDirectP2PTorrentFiles(item);
        return;
    }

    // Configuración del selector de Episodios si es Serie o Anime
    if (isTv && epBar) {
        epBar.style.display = 'block';
        initSoberanoSeasonEpisodeSelectors(item, currentSoberanoSeason, currentSoberanoEpisode);
    } else if (epBar) {
        epBar.style.display = 'none';
        currentSoberanoSeason = 1;
        currentSoberanoEpisode = 1;
        loadSoberanoTorrentList(item.id, 'movie', 1, 1);
    }
}

async function loadDirectP2PTorrentFiles(item) {
    const listEl = document.getElementById('soberanoTorrentList');
    const countBadge = document.getElementById('soberanoTorrentCountBadge');
    if (!listEl) return;
    const hash = String(item.infoHash || item.id || '').toLowerCase();
    const title = item.title || item.name || 'Torrent P2P';
    if (countBadge) countBadge.textContent = `${item.seeds || 0} seeds`;
    listEl.innerHTML = '<div style="color:var(--text-muted); padding:30px; text-align:center;"><i class="fa fa-spinner fa-spin fa-2x"></i><p style="margin-top:10px;">Leyendo archivos / clases dentro del torrent en RAM...</p></div>';

    const playDirectIdx = async (fileIdx, fileName) => {
        try {
            showToast(`⚡ Conectando flujo RAM: ${fileName}...`);
            const playUrl = `${PROXY_BASE}/api/soberano/play?hash=${encodeURIComponent(hash)}&fileIdx=${fileIdx}&title=${encodeURIComponent(fileName)}&is_es=0`;
            const resp = await fetch(playUrl);
            const tData = await resp.json();
            if (tData && tData.status === 'ok' && tData.direct_stream_url) {
                closeSoberanoSwarmModal();
                launchSoberanoTorrentPlayback(tData, { id: hash, title: fileName, media_type: 'movie' }, null, null, { infoHash: hash, filename: fileName, quality: 'HD', seeds: item.seeds || 0, is_es: false });
            } else {
                showToast('⚠️ No se pudo iniciar este archivo del torrent');
            }
        } catch (errP) {
            showToast('⚠️ Error conectando torrent: ' + errP.message);
        }
    };

    try {
        const fResp = await fetch(`${PROXY_BASE}/api/soberano/files?hash=${encodeURIComponent(hash)}&name=${encodeURIComponent(title)}`);
        const fData = await fResp.json();
        const files = (fData && Array.isArray(fData.files)) ? fData.files : [];
        if (files.length === 0) {
            listEl.innerHTML = `<div style="padding:18px; text-align:center;"><button class="btn-apple-primary" id="btnPlayFallbackP2P"><i class="fa fa-play"></i> Reproducir Torrent Directo</button></div>`;
            const b = document.getElementById('btnPlayFallbackP2P');
            if (b) b.onclick = () => playDirectIdx(0, title);
            return;
        }
        if (countBadge) countBadge.textContent = `${files.length} video${files.length > 1 ? 's' : ''} • ${item.seeds || 0} seeds`;
        listEl.innerHTML = '';
        files.forEach((f, n) => {
            const row = document.createElement('div');
            row.className = 'soberano-torrent-item';
            row.tabIndex = 0;
            const mb = f.length ? (f.length / (1024 * 1024)).toFixed(0) + ' MB' : '';
            row.innerHTML = `
                <div style="display:flex; align-items:center; justify-content:space-between; gap:12px; width:100%;">
                    <div style="min-width:0; flex:1;">
                        <div style="font-size:14.5px; font-weight:600; color:#fff; white-space:normal; overflow-wrap:anywhere; word-break:break-word; line-height:1.4;">${n + 1}. ${escapeHtml(f.name)}</div>
                        <div style="font-size:12px; color:#8e8e93; margin-top:4px; white-space:normal; overflow-wrap:anywhere;">${escapeHtml(f.path)}${mb ? ' • ' + mb : ''}</div>
                    </div>
                    <span class="btn-apple-primary" style="padding:6px 14px; font-size:12px; flex-shrink:0;"><i class="fa fa-play"></i> Ver</span>
                </div>`;
            row.onclick = () => playDirectIdx(f.idx, f.name);
            row.onkeydown = (e) => { if (e.key === 'Enter') playDirectIdx(f.idx, f.name); };
            listEl.appendChild(row);
        });
        const firstRow = listEl.querySelector('.soberano-torrent-item');
        if (firstRow && typeof SpatialNav !== 'undefined') SpatialNav.focusElement(firstRow, true);
    } catch (e) {
        listEl.innerHTML = `<div style="color:var(--text-muted); padding:24px; text-align:center;">Error leyendo archivos del torrent: ${escapeHtml(e.message)}</div>`;
    }
}

function closeSoberanoSwarmModal(e) {
    if (e && e.target !== document.getElementById('soberanoSwarmModal') && !e.target.closest('.sheet-close-btn')) return;
    const modal = document.getElementById('soberanoSwarmModal');
    if (modal) modal.classList.remove('active');
    FocusManager.popAndRestore();
}

async function initSoberanoSeasonEpisodeSelectors(item, targetSeason = 1, targetEpisode = 1) {
    const sTabs = document.getElementById('soberanoSeasonTabs');
    const eTabs = document.getElementById('soberanoEpisodeTabs');
    if (!sTabs || !eTabs) return;

    sTabs.innerHTML = '<span style="font-size:12px; color:var(--text-muted);"><i class="fa fa-spinner fa-spin"></i> Cargando temporadas...</span>';
    eTabs.innerHTML = '';
    currentSoberanoSeason = parseInt(targetSeason || 1, 10) || 1;
    currentSoberanoEpisode = parseInt(targetEpisode || 1, 10) || 1;

    let seasonsList = [];
    soberanoCachedVideos = [];

    // Lanzar carga de torrents EN PARALELO inmediato sin esperar al waterfall de Cinemeta
    loadSoberanoTorrentList(item.id, 'tv', currentSoberanoSeason, currentSoberanoEpisode);

    // Renderizar solapas iniciales al instante (0ms) y actualizarlas al recibir Cinemeta
    const renderTabs = (list) => {
        sTabs.innerHTML = '';
        list.forEach(s => {
            const btn = document.createElement('button');
            btn.className = `season-tab ${s === currentSoberanoSeason ? 'active' : ''}`;
            btn.type = 'button';
            btn.tabIndex = 0;
            btn.dataset.season = s;
            btn.textContent = `Temporada ${s}`;
            btn.onclick = () => selectSoberanoSeason(s, btn);
            sTabs.appendChild(btn);
        });
    };
    renderTabs([1, 2, 3, 4, 5].includes(currentSoberanoSeason) ? [1, 2, 3, 4, 5] : [1, 2, 3, 4, 5, currentSoberanoSeason].sort((a, b) => a - b));
    renderSoberanoEpisodeTabs(currentSoberanoSeason);

    // 1. Resolver IMDb ID si el ID es numérico de TMDB
    let imdbId = item.imdb_id || item.id;
    if (/^\d+$/.test(imdbId)) {
        try {
            const extResp = await fetch(`${PROXY_BASE}/api/tmdb/tv/${imdbId}/external_ids`);
            if (extResp.ok) {
                const extData = await extResp.json();
                if (extData && extData.imdb_id) imdbId = extData.imdb_id;
            }
        } catch (e) {}
    }

    // 2. Consultar Cinemeta para obtener la lista real de temporadas y episodios
    if (imdbId && typeof imdbId === 'string' && imdbId.startsWith('tt')) {
        try {
            const resp = await fetch(`https://v3-cinemeta.strem.io/meta/series/${imdbId}.json`);
            if (resp.ok) {
                const data = await resp.json();
                const videos = (data && data.meta && Array.isArray(data.meta.videos)) ? data.meta.videos : [];
                soberanoCachedVideos = videos;
                const seasonsSet = new Set();
                videos.forEach(v => { if (v.season && v.season > 0) seasonsSet.add(v.season); });
                seasonsList = Array.from(seasonsSet).sort((a, b) => a - b);
            }
        } catch (e) {}
    }

    if (seasonsList.length > 0) {
        if (!seasonsList.includes(currentSoberanoSeason)) {
            seasonsList.push(currentSoberanoSeason);
            seasonsList.sort((a, b) => a - b);
        }
        renderTabs(seasonsList);
        renderSoberanoEpisodeTabs(currentSoberanoSeason);
    }
}

function selectSoberanoSeason(seasonNum, activeBtn) {
    currentSoberanoSeason = seasonNum;
    currentSoberanoEpisode = 1;
    const sTabs = document.getElementById('soberanoSeasonTabs');
    if (sTabs) {
        sTabs.querySelectorAll('.season-tab').forEach(b => b.classList.remove('active'));
    }
    if (activeBtn) activeBtn.classList.add('active');
    renderSoberanoEpisodeTabs(seasonNum);
    loadSoberanoTorrentList(activeSoberanoItem.id, 'tv', currentSoberanoSeason, currentSoberanoEpisode);
}

function renderSoberanoEpisodeTabs(seasonNum) {
    const eTabs = document.getElementById('soberanoEpisodeTabs');
    if (!eTabs) return;
    eTabs.innerHTML = '';

    const epsInSeason = soberanoCachedVideos.filter(v => v.season === seasonNum);
    const count = epsInSeason.length > 0 ? epsInSeason.length : 24;

    for (let ep = 1; ep <= count; ep++) {
        const btn = document.createElement('button');
        btn.className = `season-tab ${ep === currentSoberanoEpisode ? 'active' : ''}`;
        btn.type = 'button';
        btn.tabIndex = 0;
        btn.dataset.ep = ep;
        const vObj = epsInSeason.find(v => v.episode === ep || v.number === ep);
        btn.textContent = `Episodio ${ep}${vObj && vObj.name ? ': ' + vObj.name.slice(0, 24) : ''}`;
        btn.onclick = () => selectSoberanoEpisode(ep, btn);
        eTabs.appendChild(btn);
    }
}

function selectSoberanoEpisode(epNum, activeBtn) {
    currentSoberanoEpisode = epNum;
    const eTabs = document.getElementById('soberanoEpisodeTabs');
    if (eTabs) {
        eTabs.querySelectorAll('.season-tab').forEach(b => b.classList.remove('active'));
    }
    if (activeBtn) activeBtn.classList.add('active');
    loadSoberanoTorrentList(activeSoberanoItem.id, 'tv', currentSoberanoSeason, currentSoberanoEpisode);
}

let _soberanoTorrentWarmTimer = null;
function warmSoberanoTorrentHash(infoHash) {
    if (!infoHash) return;
    const macHost = window._activeMacTurboHost || (typeof liveTvMacTurboHost !== 'undefined' ? liveTvMacTurboHost : null);
    if (!macHost) return;
    fetch('http://' + macHost + ':9097/api/torrent/warm?hash=' + encodeURIComponent(infoHash)).catch(function() {});
}
function scheduleSoberanoTorrentFocusWarm(infoHash) {
    if (_soberanoTorrentWarmTimer) {
        clearTimeout(_soberanoTorrentWarmTimer);
        _soberanoTorrentWarmTimer = null;
    }
    if (!infoHash) return;
    _soberanoTorrentWarmTimer = setTimeout(function() {
        _soberanoTorrentWarmTimer = null;
        warmSoberanoTorrentHash(infoHash);
    }, 350);
}

function renderSoberanoTorrentListFromCache() {
    const listEl = document.getElementById('soberanoTorrentList');
    const countBadge = document.getElementById('soberanoTorrentCountBadge');
    if (!listEl) return;

    let displayStreams = activeSoberanoStreams || [];
    if (swarmSpanishOnly) {
        displayStreams = displayStreams.filter(s => s.is_es || s.is_dual);
    }

    if (countBadge) {
        countBadge.textContent = swarmSpanishOnly 
            ? `${displayStreams.length} en español (de ${activeSoberanoStreams.length})` 
            : `${displayStreams.length} torrents en vivo`;
    }

    if (displayStreams.length === 0) {
        listEl.innerHTML = swarmSpanishOnly 
            ? '<div style="color:var(--text-muted); padding:30px; text-align:center;">No se encontraron torrents con audio/subtítulo nativo en español. Desactiva el filtro para ver todo el enjambre.</div>'
            : '<div style="color:var(--text-muted); padding:30px; text-align:center;">No se encontraron torrents activos para este contenido por el momento.</div>';
        return;
    }

    let html = '';
    displayStreams.forEach((stream) => {
        const originalIndex = activeSoberanoStreams.indexOf(stream);
        const isTopSeeds = originalIndex === 0 && stream.seeds > 10;
        const seedBadgeColor = stream.seeds > 50 ? '#30d158' : (stream.seeds > 10 ? '#0a84ff' : '#ff9f0a');
        const langIcon = stream.is_es ? '🇪🇸 Español' : (stream.is_dual ? '🌐 Dual Audio' : '🇺🇸 VO');
        const qualityClass = stream.quality === '4K' ? 'style="background:rgba(217,70,239,0.25); color:#f0abfc; font-weight:800;"' : 'style="background:rgba(56,189,248,0.2); color:#38bdf8; font-weight:800;"';

        const rawTitle = stream.title || stream.filename || 'Torrent';
        const displayTracker = (stream.tracker || 'P2P').toUpperCase();
        const releaseSource = stream.name || 'Torrentio';

        html += `
            <div class="soberano-torrent-item" tabindex="0" data-infohash="${escapeHtml(stream.infoHash || '')}" onclick="playSoberanoTorrent(${originalIndex})" onkeydown="if(event.key==='Enter'||event.keyCode===13){event.preventDefault();playSoberanoTorrent(${originalIndex});}">
                <div style="flex:1; min-width:0; display:flex; flex-direction:column; gap:6px;">
                    <!-- Fila 1: Badges de Estado (Calidad, Idioma, Seeds, Tamaño) -->
                    <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                        <span class="meta-badge" ${qualityClass}>${stream.quality}</span>
                        ${stream.is_hdr ? '<span class="meta-badge" style="background:rgba(255,159,10,0.2); color:#ff9f0a; font-weight:700;">HDR / DV</span>' : ''}
                        <span class="meta-badge" style="background:rgba(255,255,255,0.08);">${langIcon}</span>
                        <span class="meta-badge" style="background:rgba(48,209,88,0.15); color:${seedBadgeColor}; font-weight:700;"><i class="fa fa-users"></i> ${stream.seeds} seeds</span>
                        ${stream.size ? `<span class="meta-badge" style="background:rgba(255,255,255,0.08); color:var(--text-muted);"><i class="fa fa-hdd"></i> ${stream.size}</span>` : ''}
                        ${isTopSeeds ? '<span class="meta-badge" style="background:rgba(48,209,88,0.25); color:#30d158; font-weight:700;"><i class="fa fa-bolt"></i> Máxima Velocidad</span>' : ''}
                    </div>
                    <!-- Fila 2: Nombre y Descripción completa del Archivo (Auto-ajustable, sin recortes) -->
                    <div style="font-size:14.5px; font-weight:600; color:#ffffff; line-height:1.45; white-space:normal; overflow-wrap:anywhere; word-break:break-word; margin:6px 0;" title="${escapeHtml(rawTitle)}">
                        ${escapeHtml(rawTitle)}
                    </div>
                    <!-- Fila 3: Metadatos del Tracker y Servidor -->
                    <div style="font-size:11.5px; color:rgba(255,255,255,0.5); display:flex; align-items:center; gap:8px;">
                        <span><i class="fa fa-database"></i> ${escapeHtml(displayTracker)}</span>
                        <span>•</span>
                        <span><i class="fa fa-cloud"></i> ${escapeHtml(releaseSource)}</span>
                    </div>
                </div>
                <!-- Botón de Acción Limpio Apple HIG (Sin interferencia ni superposición) -->
                <div class="btn-apple-primary" style="padding:10px 18px; font-size:13px; font-weight:700; display:inline-flex; align-items:center; gap:6px; flex-shrink:0; border-radius:10px; background:linear-gradient(135deg, #d946ef, #8b5cf6); box-shadow:0 4px 12px rgba(217,70,239,0.3); pointer-events:none;">
                    <i class="fa fa-play"></i> RAM Play
                </div>
            </div>
        `;
    });

    listEl.innerHTML = html;

    // [HyperBuffer v3 · Módulo D.2] Pre-calentar enjambre P2P al enfocar cada fila del modal (debounce 350ms)
    const rows = listEl.querySelectorAll('.soberano-torrent-item');
    for (let rIdx = 0; rIdx < rows.length; rIdx++) {
        (function(rowEl) {
            const h = rowEl.getAttribute('data-infohash');
            if (h) {
                rowEl.addEventListener('focus', function() {
                    scheduleSoberanoTorrentFocusWarm(h);
                });
            }
        })(rows[rIdx]);
    }
}

async function loadSoberanoTorrentList(id, type = 'movie', s = 1, e = 1) {
    const listEl = document.getElementById('soberanoTorrentList');
    const countBadge = document.getElementById('soberanoTorrentCountBadge');
    if (!listEl) return;

    listEl.innerHTML = '<div style="color:var(--text-muted); padding:30px; text-align:center;"><i class="fa fa-spinner fa-spin fa-2x"></i><p style="margin-top:10px;">Consultando enjambre global de torrents...</p></div>';

    try {
        const origLangHint = (activeSoberanoItem && activeSoberanoItem.original_language) ? `&orig_lang=${encodeURIComponent(activeSoberanoItem.original_language)}` : '';
        const resp = await fetch(`${PROXY_BASE}/api/soberano/streams?id=${encodeURIComponent(id)}&type=${type}&s=${s}&e=${e}${origLangHint}`);
        const data = await resp.json();
        if (data && data.mac_turbo_host) {
            window._activeMacTurboHost = data.mac_turbo_host;
        }
        if (data && data.original_language && activeSoberanoItem && !activeSoberanoItem.original_language) {
            activeSoberanoItem.original_language = data.original_language;
        }
        const streams = (data && Array.isArray(data.streams)) ? data.streams : [];
        activeSoberanoStreams = streams;
        renderSoberanoTorrentListFromCache();
        // [HyperBuffer v3 · Módulo D.2] Calentar inmediatamente el primer torrent del enjambre en Mac M3
        if (streams.length > 0 && streams[0].infoHash) {
            warmSoberanoTorrentHash(streams[0].infoHash);
        }
    } catch (e) {
        listEl.innerHTML = `<div style="color:var(--text-muted); padding:30px; text-align:center;">Error consultando torrents: ${e.message}</div>`;
    }
}

async function launchSoberanoTorrentPlayback(torrentData, item, season = null, episode = null, stream = null) {
    nextEpAutoTriggered = false;
    nextEpCancelledForThisEpisode = false;
    cancelNextEpisodeCountdown();
    activeAnime = null;
    activeEpisode = null;
    const activeHash = (torrentData.infoHash || (stream && stream.infoHash) || "").toLowerCase();
    const prevQuery = (currentTmdbPlaying && currentTmdbPlaying.hash === activeHash) ? currentTmdbPlaying.playQuery : (torrentData.__playQuery || null);
    const isBurned = !!torrentData.burned;
    currentTmdbPlaying = {
        item,
        season,
        episode,
        server: "torrent_p2p",
        torrentRetries: 0,
        hash: activeHash,
        burned: isBurned,
        playQuery: prevQuery || torrentData.__playQuery || null,
        audioTracks: Array.isArray(torrentData.audioTracks) ? torrentData.audioTracks : [],
        selectedAudioIndex: typeof torrentData.selectedAudioIndex === 'number' ? torrentData.selectedAudioIndex : -1
    };
    const wantSubs = isBurned ? true : shouldAutoEnableSubtitles();
    // REGLA SUPREMA ANTI-DUPLICIDAD: Si los subtítulos ya están quemados (burned) en el video, jamás habilitar overlays ni pistas
    subtitlesEnabled = isBurned ? false : wantSubs;
    if (window._growingSubPollTimer) {
        clearInterval(window._growingSubPollTimer);
        window._growingSubPollTimer = null;
    }
    window._activeSubIsEmbeddedMkv = false;
    currentCustomSub = null;
    currentSubCues = [];
    let savedOffset = 0.0;
    try {
        const sv = parseFloat(localStorage.getItem('sub_offset_tmdb_' + item.id));
        if (!isNaN(sv)) savedOffset = sv;
    } catch (e) {}
    currentSubSyncOffset = savedOffset;
    const badge = document.getElementById('subSyncBadge');
    if (badge) badge.textContent = (currentSubSyncOffset >= 0 ? '+' : '') + currentSubSyncOffset.toFixed(1) + 's';
    updateSubButtonsUI(isBurned ? "on" : (wantSubs ? "loading" : "off"));
    updatePlayerSeriesControlsVisibility();
    const type = item.media_type || (season ? "tv" : "movie");
    const s = season || 1;
    const e = episode || 1;

    tmdbDirectStreamUrl = null;
    currentFallbackUrl = null;
    currentSubAligned = false;
    tmdbAligning = false;
    alignPollKey = null;
    clearTimeout(alignPollTimer);
    resetMediaHardware();

    const modal = document.getElementById("playerModal");
    const swarmEl = document.getElementById("soberanoSwarmModal");
    if (swarmEl) swarmEl.classList.remove("active");
    const sheetEl = document.getElementById("sheetOverlay");
    if (sheetEl) sheetEl.classList.remove("active");
    const searchEl = document.getElementById("searchModal");
    if (searchEl) searchEl.classList.remove("active");
    const title = item.title || item.name || "Sin título";
    
    document.getElementById("playerSeriesTitle").textContent = title;
    document.getElementById("playerEpTitle").textContent = `⚡ Torrent RAM: ${torrentData.filename || (stream && stream.filename) || title} (👤 ${torrentData.numPeers || (stream && stream.seeds) || 0} seeds)`;
    modal.classList.add("active");
    startStatsPolling();

    recordTmdbHistory(item, type, season, episode);

    // Configurar la cola de servidores: EXCLUSIVAMENTE el Torrent Real P2P en RAM (0% fallback al proveedor de películas)
    directServersQueue = [
        {
            name: `⚡ Torrent RAM P2P (${stream ? stream.quality : "1080p"} • ${torrentData.numPeers || (stream ? stream.seeds : 0)} seeds)`,
            url: torrentData.direct_stream_url,
            quality: stream ? stream.quality : "1080p",
            is_sub: false,
            audio_es: stream ? (stream.is_es && !stream.is_original_lang) : false
        }
    ];

    currentServerIndex = 0;
    showToast(`🍿 Reproduciendo Torrent P2P en RAM [${stream ? stream.quality : "1080p"}]${isBurned ? ' • subtítulos incrustados' : ''}`);
    executeTmdbDirectPlayback(0, 0);
    if (typeof refreshTmdbAudioLangDropdown === 'function') refreshTmdbAudioLangDropdown(false);
    if (!isBurned) {
        const isPureEsAudio = !!(stream && stream.is_es && !stream.is_dual);
        if (!isPureEsAudio && wantSubs) {
            // Sin subtítulos quemados y audio no exclusivamente español: anclar subtítulos en español según preferencia
            autoSearchAndAnchorSpanishSub(0);
        } else {
            subtitlesEnabled = false;
            updateSubButtonsUI('off');
        }
    }
}

async function playSoberanoTorrent(streamIdx) {
    if (window._playingTorrentInFlight) return;
    if (!activeSoberanoItem || !activeSoberanoStreams || !activeSoberanoStreams[streamIdx]) return;
    window._playingTorrentInFlight = true;
    const stream = activeSoberanoStreams[streamIdx];
    const s = parseInt(currentSoberanoSeason || 1, 10) || 1;
    const e = parseInt(currentSoberanoEpisode || 1, 10) || 1;

    const title = activeSoberanoItem.name || activeSoberanoItem.title || "";
    const type = activeSoberanoItem.mediaType || (activeSoberanoItem.season ? "tv" : "movie");
    const origLang = String(activeSoberanoItem.original_language || 'en').toLowerCase().trim() || 'en';

    // Transición inmediata al reproductor (<16ms) cerrando el selector de torrents para evitar doble clic o pantalla bloqueada
    const swarmEl = document.getElementById("soberanoSwarmModal");
    if (swarmEl) swarmEl.classList.remove("active");
    const pModal = document.getElementById("playerModal");
    if (pModal) {
        const pSeries = document.getElementById("playerSeriesTitle");
        const pEp = document.getElementById("playerEpTitle");
        if (pSeries) pSeries.textContent = title || "Soberano P2P";
        if (pEp) pEp.textContent = `⚡ Conectando seeds P2P [${stream.quality || 'HD'} • ${stream.seeds || 0} seeds]...`;
        pModal.classList.add("active");
        const playBtn = document.getElementById("btnPlayPause");
        if (playBtn && typeof SpatialNav !== 'undefined') SpatialNav.focusElement(playBtn, true);
    }
    showToast(`⚡ Conectando con seeds P2P [${stream.quality}] (${stream.seeds} seeds)...`);

    const itemObj = {
        id: activeSoberanoItem.id,
        tmdb_id: activeSoberanoItem.id,
        title: title,
        name: title,
        original_language: origLang,
        poster_path: activeSoberanoItem.poster || "",
        backdrop_path: activeSoberanoItem.backdrop || "",
        media_type: type
    };

    try {
        // Priorizar idioma original (salvo que el usuario haya seleccionado explícitamente un torrent puro en español)
        const isEsParam = (stream.is_es && !stream.is_dual && origLang !== 'en') ? '1' : ((stream.is_es && !stream.is_dual && !stream.is_original_lang) ? '1' : '0');
        const wantSubsPref = shouldAutoEnableSubtitles();
        const wantBurnOnStart = (!isLocalDomSubModeForTorrent() && wantSubsPref) ? 1 : 0;
        const baseQ = `${PROXY_BASE}/api/soberano/play?id=${encodeURIComponent(activeSoberanoItem.id || "")}&hash=${encodeURIComponent(stream.infoHash || "")}&idx=${stream.fileIdx !== undefined ? stream.fileIdx : -1}&title=${encodeURIComponent(title)}&type=${type}&s=${s}&e=${e}&is_es=${isEsParam}&orig_lang=${encodeURIComponent(origLang)}&quality=${encodeURIComponent(stream.quality || "1080p")}&seeds=${stream.seeds || 0}`;
        const qUrl = `${baseQ}&burn=${wantBurnOnStart}&off=${currentSubSyncOffset || 0}`;
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 45000);
        const resp = await fetch(qUrl, { signal: ctrl.signal });
        clearTimeout(timer);
        const playData = await resp.json();
        if (playData) playData.__playQuery = baseQ;

        if (playData && playData.status === "ok" && playData.direct_stream_url) {
            window._playingTorrentInFlight = false;
            launchSoberanoTorrentPlayback(playData, itemObj, type === "tv" ? s : null, type === "tv" ? e : null, stream);
        } else {
            window._playingTorrentInFlight = false;
            if (pModal) pModal.classList.remove("active");
            showToast(`⚠️ ${(playData && playData.message) || "Este torrent no tiene seeds activos ahora. Elige otro de la lista."}`);
            if (swarmEl) swarmEl.classList.add("active");
        }
    } catch (eErr) {
        window._playingTorrentInFlight = false;
        console.warn("Error resolviendo torrent stream:", eErr);
        if (pModal) pModal.classList.remove("active");
        showToast("⚠️ Tiempo agotado conectando con los seeds de este torrent. Prueba con otro torrent de la lista.");
        if (swarmEl) swarmEl.classList.add("active");
    }
}


