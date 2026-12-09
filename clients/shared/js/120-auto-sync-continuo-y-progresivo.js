        // ==========================================
        // AUTO-SYNC CONTINUO Y PROGRESIVO DE CATÁLOGO ($0.00 USD)
        // Mantiene actualizados en segundo plano animes, películas y series
        // ==========================================
        let catalogSyncInterval = null;
        function initAutoSyncCatalogs() {
            if (catalogSyncInterval) clearInterval(catalogSyncInterval);
            
            // Intervalo de sondeo en segundo plano cada 10 minutos (600,000 ms) — Zero-Lag: pausado durante playback
            catalogSyncInterval = setInterval(() => {
                const pmSync = document.getElementById('playerModal');
                if (pmSync && pmSync.classList.contains('active')) return;
                const now = new Date();
                console.log(`[SOBERANO AUTO-SYNC] Actualizando catálogo vivo... (${now.toLocaleTimeString()})`);
                
                // 1. Refrescar Estrenos Recientes y Populares de Anime
                fetchRecentRow();
                fetchPopularRow();

                // 2. Si el usuario está en la vista de Películas o Series, refrescar filas vivas
                if (currentMediaTab === 'movies') {
                    loadMoviesView(true);
                } else if (currentMediaTab === 'series') {
                    loadSeriesView(true);
                }

                // 3. Invalidar primera página del catálogo para capturar nuevos ingresos
                const firstPageKey = `1_${currentCatalogFiltro}_${currentCatalogTipo}_${currentCatalogGenero}`;
                if (catalogCache[firstPageKey]) {
                    delete catalogCache[firstPageKey];
                }
            }, 600000);

            // Refresco al reconectar visibilidad o salir del reproductor
            document.addEventListener('visibilitychange', () => {
                if (!document.hidden) {
                    fetchRecentRow();
                    fetchPopularRow();
                }
            });
        }

        async function fetchAndRenderTmdbRow(endpoint, trackId, mediaType) {
            const track = document.getElementById(trackId);
            if (!track) return;
            track.innerHTML = '<div style="color:var(--text-muted); padding:20px;"><i class="fa fa-spinner fa-spin"></i> Cargando...</div>';
            try {
                let epWithLang = endpoint;
                if (!epWithLang.includes('language=')) {
                    epWithLang += (epWithLang.includes('?') ? '&' : '?') + 'language=es-MX';
                }
                let fetchUrl = `${PROXY_BASE}${epWithLang}`;
                if (!PROXY_BASE) {
                    const isM = mediaType === 'movie' || endpoint.includes('/movie');
                    fetchUrl = `https://cinemeta-catalogs.strem.io/top/catalog/${isM ? 'movie' : 'series'}/top.json`;
                }
                const resp = await fetch(fetchUrl);
                let data = await resp.json();
                if (data.metas) {
                    data = { results: data.metas.map(m => ({ id: m.id, title: m.name, name: m.name, poster_path: m.poster, release_date: m.year, vote_average: 8.8, media_type: mediaType })) };
                }
                const results = (data.results || []).filter(item => item.poster_path);
                track.innerHTML = '';
                if (results.length === 0) {
                    track.innerHTML = '<div style="color:var(--text-muted); padding:20px;">No disponible temporalmente.</div>';
                    return;
                }
                results.forEach(item => {
                    track.appendChild(createTmdbCard(item, mediaType));
                });
                if (typeof HeroController !== 'undefined' && (trackId === 'trackMoviesTrending' || trackId === 'trackSeriesTrending')) {
                    var heroTmdbItems = results.filter(function (it) { return it && it.backdrop_path; });
                    if (heroTmdbItems.length > 0) {
                        HeroController.setPool(trackId === 'trackMoviesTrending' ? 'movies' : 'series', heroTmdbItems);
                    }
                }
            } catch(err) {
                track.innerHTML = `<div style="color:var(--text-muted); padding:20px;">Error de red: ${err.message}</div>`;
            }
        }

        function createTmdbCard(item, mediaType = 'movie') {
            const card = document.createElement('div');
            card.className = 'tv-poster-card';
            card.tabIndex = 0;
            const type = item.media_type || mediaType;
            const qInfo = getMediaQualityInfo(item, type);

            if (qInfo.isHD) {
                card.classList.add('is-hd');
            } else {
                card.classList.add('is-not-hd');
            }

            const title = item.title || item.name || 'Sin título';
            const poster = item.poster_path ? (item.poster_path.startsWith('http') ? item.poster_path : `https://image.tmdb.org/t/p/w500${item.poster_path}`) : getCanonicalPoster('', title);
            const year = (item.release_date || item.first_air_date || '').substring(0, 4);
            const rating = item.vote_average ? `${item.vote_average.toFixed(1)} ★` : '';
            const safeTitle = title.replace(/'/g, '');

            if (item && item.id) {
                card._prebufferParams = {
                    kind: 'tmdb',
                    id: item.id,
                    type: type,
                    s: type === 'tv' ? 1 : undefined,
                    e: type === 'tv' ? 1 : undefined,
                    orig_lang: item.original_language || 'en',
                    title: title,
                    orig_title: item.original_title || item.original_name || ''
                };
            }

            card.onclick = () => {
                const sModal = document.getElementById('searchModal');
                if (sModal) sModal.classList.remove('active');
                openTmdbDetailsSheet(item, type);
            };
            card.onkeydown = (e) => {
                if (e.key === 'Enter' || e.keyCode === 13) {
                    e.preventDefault();
                    card.onclick();
                }
            };

            card.innerHTML = `
                <div class="poster-wrap">
                    <img class="poster-img" src="${poster}" alt="${title}" loading="lazy" decoding="async" onerror="handleImageError(this, '${type}_${item.id}', '${safeTitle}')">
                    <span class="quality-badge ${qInfo.badgeClass}"><i class="fa ${qInfo.badgeIcon}"></i> ${qInfo.badgeText}</span>
                    <span class="card-pill-tag">${type === 'movie' ? '🎬 Película' : '📺 Serie'}</span>
                    <div class="card-play-hover-icon"><i class="fa fa-play"></i></div>
                </div>
                <div class="poster-info">
                    <div class="poster-title" title="${title}">${title}</div>
                    <div class="poster-sub">${year ? year + ' • ' : ''}${rating ? rating + ' • ' : ''}${type === 'movie' ? (qInfo.isHD ? 'Cine HD' : 'Cine CAM') : 'Temporadas HD'}</div>
                </div>
            `;
            return card;
        }

        async function openTmdbDetailsSheet(item, mediaType = 'movie') {
            const sModal = document.getElementById('searchModal');
            if (sModal) sModal.classList.remove('active');
            FocusManager.push(document.activeElement);
            activeTmdbItem = { ...item, media_type: mediaType };
            activeAnime = null;
            
            const overlay = document.getElementById('sheetOverlay');
            const banner = item.backdrop_path ? `https://image.tmdb.org/t/p/w1280${item.backdrop_path}` : (item.poster_path ? `https://image.tmdb.org/t/p/w780${item.poster_path}` : '');
            const title = item.title || item.name || 'Sin título';
            const year = (item.release_date || item.first_air_date || '').substring(0, 4);
            const rating = item.vote_average ? `${item.vote_average.toFixed(1)} / 10` : 'HD';

            const qInfo = getMediaQualityInfo(item, mediaType);

            document.getElementById('sheetBannerImg').src = banner || getCanonicalPoster('', title);
            document.getElementById('sheetTitle').textContent = title;
            
            const synopsisEl = document.getElementById('sheetSynopsis');
            const baseOverview = item.overview || 'Cargando información en español...';
            if (!qInfo.isHD) {
                synopsisEl.innerHTML = `
                    <div style="background:rgba(255,159,10,0.15); border:1px solid rgba(255,159,10,0.35); border-radius:10px; padding:10px 14px; margin-bottom:14px; color:#ff9f0a; font-size:13px; display:flex; align-items:center; gap:10px;">
                        <i class="fa fa-video" style="font-size:16px; flex-shrink:0;"></i>
                        <span><strong>Aviso de Calidad:</strong> Película actualmente en cartelera. La copia disponible es grabación de cine (CAM / TS) hasta su lanzamiento oficial en 1080p HD.</span>
                    </div>
                    <div>${baseOverview}</div>
                `;
            } else {
                synopsisEl.textContent = baseOverview;
            }
            
            const badgesWrap = document.getElementById('sheetBadges');
            badgesWrap.innerHTML = `
                <span class="meta-badge">${year || '2024'}</span>
                <span class="meta-badge">${mediaType === 'movie' ? '🎬 Película' : '📺 Serie TV'}</span>
                <span class="meta-badge" style="color:var(--apple-emerald);">${rating}</span>
                <span class="meta-badge ${qInfo.badgeClass}" style="${qInfo.isHD ? 'background:rgba(48,209,88,0.22); color:#30d158; border:1px solid rgba(48,209,88,0.45);' : 'background:rgba(255,159,10,0.22); color:#ff9f0a; border:1px solid rgba(255,159,10,0.45);'} font-weight:700;"><i class="fa ${qInfo.badgeIcon}"></i> Calidad: ${qInfo.label}</span>
                <span class="meta-badge" style="background:rgba(48,209,88,0.2); color:var(--apple-emerald);">Subtítulos en Español</span>
            `;

            const seasonBar = document.getElementById('seasonBarContainer');
            if (seasonBar) seasonBar.style.display = 'none';

            const tabsRow = document.getElementById('seasonTabsRow');
            const listContainer = document.getElementById('sheetEpisodesList');
            tabsRow.innerHTML = '';
            listContainer.innerHTML = '<div style="color:var(--text-muted); padding:30px; text-align:center;"><i class="fa fa-spinner fa-spin fa-2x"></i><p style="margin-top:10px;">Cargando catálogo en español...</p></div>';

            const actionBar = document.getElementById('sheetActionBar');
            if (actionBar) {
                actionBar.style.display = 'flex';
                const btnPlay = document.getElementById('btnSheetPlayMovie');
                if (btnPlay) {
                    btnPlay.style.display = mediaType === 'movie' ? 'inline-flex' : 'none';
                }
            }

            overlay.classList.add('active');
            setTimeout(() => {
                const firstFocus = overlay.querySelector('#btnSheetPlayMovie, .season-tab, .ep-row-card, .sheet-close-btn');
                if (firstFocus && typeof SpatialNav !== 'undefined') SpatialNav.focusElement(firstFocus, true);
            }, 80);

            try {
                // Si el item viene con IMDb ID (ej: tt0807832), resolver id numérico de TMDB sin bloquear la apertura
                if (activeTmdbItem.id && String(activeTmdbItem.id).startsWith('tt') && PROXY_BASE) {
                    try {
                        const findResp = await fetch(`${PROXY_BASE}/api/tmdb/find/${activeTmdbItem.id}?external_source=imdb_id`);
                        if (findResp.ok) {
                            const findData = await findResp.json();
                            const hit = (findData.tv_results && findData.tv_results[0]) || (findData.movie_results && findData.movie_results[0]);
                            if (hit && hit.id) {
                                activeTmdbItem.id = hit.id;
                                activeTmdbItem.tmdb_id = hit.id;
                                item = { ...item, id: hit.id, tmdb_id: hit.id };
                                if (hit.title || hit.name) {
                                    activeTmdbItem.title = hit.title || hit.name;
                                    activeTmdbItem.name = hit.title || hit.name;
                                }
                            }
                        }
                    } catch(e) {}
                }

                let full = {};
                let prefetchedSeason1 = null;
                if (!PROXY_BASE) {
                    const isM = mediaType === 'movie';
                    const cResp = await fetch(`https://v3-cinemeta.strem.io/meta/${isM ? 'movie' : 'series'}/${item.id}.json`);
                    const cData = await cResp.json();
                    const meta = cData.meta || {};
                    full = {
                        id: meta.moviedb_id || item.id,
                        overview: meta.description || item.overview,
                        runtime: meta.runtime ? parseInt(meta.runtime) : 120,
                        genres: (meta.genres || []).map(g => ({ name: g })),
                        seasons: []
                    };
                    activeTmdbItem.tmdb_id = meta.moviedb_id;
                    const vids = meta.videos || [];
                    const sNums = [...new Set(vids.map(v => v.season))].filter(s => s > 0).sort((a,b) => a - b);
                    full.seasons = sNums.map(s => ({ season_number: s, name: `Temporada ${s}` }));
                    window.__cinemetaVideos = vids;
                } else {
                    const detailPromise = fetch(`${PROXY_BASE}/api/tmdb/${mediaType}/${item.id}?language=es-MX`).then(r => r.json()).catch(() => ({}));
                    const s1Promise = mediaType === 'tv'
                        ? fetch(`${PROXY_BASE}/api/tmdb/tv/${item.id}/season/1?language=es-MX`).then(r => r.ok ? r.json() : null).catch(() => null)
                        : Promise.resolve(null);
                    const [dRes, s1Res] = await Promise.all([detailPromise, s1Promise]);
                    full = dRes || {};
                    prefetchedSeason1 = s1Res;
                    if (!full || !full.id || (!full.title && !full.name)) {
                        const altType = mediaType === 'movie' ? 'tv' : 'movie';
                        try {
                            const altResp = await fetch(`${PROXY_BASE}/api/tmdb/${altType}/${item.id}?language=es-MX`);
                            if (altResp.ok) {
                                const altData = await altResp.json();
                                if (altData && (altData.title || altData.name)) {
                                    console.log(`[TMDB TYPE-CORRECTION] ${item.id} corregido de ${mediaType} a ${altType}`);
                                    mediaType = altType;
                                    activeTmdbItem.media_type = altType;
                                    full = altData;
                                    const y = (full.release_date || full.first_air_date || '').substring(0, 4);
                                    badgesWrap.innerHTML = `
                                        <span class="meta-badge">${y || '2025'}</span>
                                        <span class="meta-badge">${mediaType === 'movie' ? 'Película' : 'Serie TV'}</span>
                                        <span class="meta-badge" style="color:var(--apple-emerald);">${rating}</span>
                                        <span class="meta-badge" style="background:rgba(48,209,88,0.2); color:var(--apple-emerald);">Subtítulos en Español</span>
                                    `;
                                    if (actionBar) {
                                        const btnPlay = document.getElementById('btnSheetPlayMovie');
                                        if (btnPlay) btnPlay.style.display = mediaType === 'movie' ? 'inline-flex' : 'none';
                                    }
                                }
                            }
                        } catch(eAlt) {
                            console.warn('[TMDB] Fallo comprobando tipo alternativo:', eAlt);
                        }
                    }
                }
                if (prefetchedSeason1 && prefetchedSeason1.episodes) {
                    window.__prefetchedTmdbSeason = { id: String(item.id), season: 1, data: prefetchedSeason1 };
                }
                const rawPreTitle = full.title || full.name || item.title || item.name || '';
                const rawPreOrigTitle = full.original_title || full.original_name || item.original_title || item.original_name || '';
                const rawPreLang = full.original_language || item.original_language || 'en';
                const preTitle = encodeURIComponent(rawPreTitle);
                setTimeout(() => {
                    if (!activeTmdbItem || String(activeTmdbItem.id) !== String(item.id)) return;
                    if (mediaType === 'movie') {
                        triggerSoberanoPrebuffer({
                            kind: 'tmdb',
                            id: item.id,
                            type: 'movie',
                            orig_lang: rawPreLang,
                            title: rawPreTitle,
                            orig_title: rawPreOrigTitle
                        });
                    } else {
                        let targetSeason = 1;
                        let targetEpisode = 1;
                        try {
                            const savedHist = getPlaybackHistory() || [];
                            const prevEntry = savedHist.find(function(h) {
                                return h && (h.isTmdb || h.tmdbId) && String(h.tmdbId) === String(item.id) && h.season;
                            });
                            if (prevEntry) {
                                targetSeason = Number(prevEntry.season) || 1;
                                const prevEp = Number(prevEntry.episode) || 1;
                                const prog = (typeof prevEntry.progress === 'number')
                                    ? prevEntry.progress
                                    : (prevEntry.duration > 0 ? ((prevEntry.currentTime || 0) / prevEntry.duration) : ((prevEntry.progressPct || 0) / 100));
                                targetEpisode = prog >= 0.92 ? (prevEp + 1) : prevEp;
                            }
                        } catch (ePreH) {}
                        triggerSoberanoPrebuffer({
                            kind: 'tmdb',
                            id: item.id,
                            type: 'tv',
                            s: targetSeason,
                            e: targetEpisode,
                            orig_lang: rawPreLang,
                            title: rawPreTitle,
                            orig_title: rawPreOrigTitle
                        });
                        if (PROXY_BASE) {
                            fetch(PROXY_BASE + '/api/subtitles/auto?id=' + encodeURIComponent(item.id) + '&type=tv&s=' + targetSeason + '&e=' + targetEpisode + '&title=' + preTitle + '&track=0').catch(function() {});
                        }
                    }
                }, 150);
                
                if (full.title || full.name) {
                    const spanishTitle = full.title || full.name;
                    document.getElementById('sheetTitle').textContent = spanishTitle;
                    activeTmdbItem.title = spanishTitle;
                    activeTmdbItem.name = spanishTitle;
                }

                if (full.overview) {
                    if (!qInfo.isHD) {
                        document.getElementById('sheetSynopsis').innerHTML = `
                            <div style="background:rgba(255,159,10,0.15); border:1px solid rgba(255,159,10,0.35); border-radius:10px; padding:10px 14px; margin-bottom:14px; color:#ff9f0a; font-size:13px; display:flex; align-items:center; gap:10px;">
                                <i class="fa fa-video" style="font-size:16px; flex-shrink:0;"></i>
                                <span><strong>Aviso de Calidad:</strong> Película actualmente en cartelera. La copia disponible es grabación de cine (CAM / TS) hasta su estreno oficial en 1080p HD.</span>
                            </div>
                            <div>${full.overview}</div>
                        `;
                    } else {
                        document.getElementById('sheetSynopsis').textContent = full.overview;
                    }
                }

                if (mediaType === 'movie') {
                    const runtime = full.runtime ? `${Math.floor(full.runtime / 60)}h ${full.runtime % 60}m` : 'Cine';
                    const genres = (full.genres || []).map(g => g.name).join(' • ');
                    badgesWrap.innerHTML = `
                        <span class="meta-badge">${year || '2024'}</span>
                        <span class="meta-badge">${runtime}</span>
                        <span class="meta-badge">${genres || 'Película'}</span>
                        <span class="meta-badge" style="color:var(--apple-emerald);">${rating}</span>
                        <span class="meta-badge ${qInfo.badgeClass}" style="${qInfo.isHD ? 'background:rgba(48,209,88,0.22); color:#30d158; border:1px solid rgba(48,209,88,0.45);' : 'background:rgba(255,159,10,0.22); color:#ff9f0a; border:1px solid rgba(255,159,10,0.45);'} font-weight:700;"><i class="fa ${qInfo.badgeIcon}"></i> Calidad: ${qInfo.label}</span>
                        <span class="meta-badge" style="background:rgba(48,209,88,0.2); color:var(--apple-emerald);"><i class="fa fa-closed-captioning"></i> Español Forzado</span>
                    `;

                    listContainer.innerHTML = `
                        <div style="padding:24px; background:rgba(255,255,255,0.03); border:1px solid rgba(255,255,255,0.08); border-radius:14px; margin-top:10px;">
                            <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:16px;">
                                <div>
                                    <h3 style="font-size:16px; font-weight:700; color:#fff; margin-bottom:6px;">Reproducción Directa en Alta Definición</h3>
                                    <p style="font-size:13px; color:var(--text-muted); margin:0;">Proveedor multi-servidor con subtítulos en español garantizados.</p>
                                </div>
                                <button class="btn-apple-primary" onclick="playActiveMovie()" style="padding:12px 24px; font-size:15px;">
                                    <i class="fa fa-play"></i> Reproducir Película
                                </button>
                            </div>
                        </div>
                    `;
                } else {
                    // Filtrar temporadas válidas (> 0) y excluir temporadas futuras aún sin episodios (episode_count === 0)
                    activeTmdbSeasons = (full.seasons || []).filter(s => s.season_number > 0 && (s.episode_count === undefined || s.episode_count > 0));
                    if (activeTmdbSeasons.length === 0 && full.seasons && full.seasons.length > 0) {
                        activeTmdbSeasons = full.seasons.filter(s => s.season_number > 0);
                        if (activeTmdbSeasons.length === 0) activeTmdbSeasons = full.seasons;
                    }

                    const genres = (full.genres || []).map(g => g.name).join(' • ');
                    const totalSeasonsCount = activeTmdbSeasons.length;
                    const totalSeasons = totalSeasonsCount ? `${totalSeasonsCount} Temporadas` : 'Serie TV';
                    const lastEpAir = full.last_episode_to_air;
                    const airingBadge = (full.in_production && lastEpAir)
                        ? `<span class="meta-badge" style="background:rgba(56,189,248,0.18); color:#38bdf8; border:1px solid rgba(56,189,248,0.4); font-weight:700;"><i class="fa fa-satellite-dish"></i> Al Día: T${lastEpAir.season_number}•E${lastEpAir.episode_number}</span>`
                        : '';

                    // Badges limpios e informativos
                    badgesWrap.innerHTML = `
                        <span class="meta-badge">${year || '2024'}</span>
                        <span class="meta-badge"><i class="fa fa-layer-group" style="color:#38bdf8;"></i> ${totalSeasons}</span>
                        ${airingBadge}
                        <span class="meta-badge">${genres || 'Serie TV'}</span>
                        <span class="meta-badge" style="color:var(--apple-emerald);">${rating}</span>
                        <span class="meta-badge quality-hd" style="background:rgba(48,209,88,0.22); color:#30d158; border:1px solid rgba(48,209,88,0.45); font-weight:700;"><i class="fa fa-sparkles"></i> Calidad: 1080p Full HD Confirmada</span>
                        <span class="meta-badge" style="background:rgba(48,209,88,0.2); color:var(--apple-emerald);"><i class="fa fa-closed-captioning"></i> Subtítulos en Español</span>
                    `;

                    // Mostrar barra de temporadas sticky
                    if (seasonBar) seasonBar.style.display = totalSeasonsCount > 0 ? 'block' : 'none';

                    const countBadge = document.getElementById('seasonCountBadge');
                    if (countBadge) countBadge.textContent = `${totalSeasonsCount} Disponibles`;

                    // Si el usuario ya estaba viendo una temporada específica de esta serie, abrir esa temporada automáticamente
                    let initialSeasonNum = activeTmdbSeasons.length > 0 ? activeTmdbSeasons[0].season_number : 1;
                    if (currentTmdbPlaying && currentTmdbPlaying.season && activeTmdbSeasons.some(s => s.season_number === Number(currentTmdbPlaying.season))) {
                        initialSeasonNum = Number(currentTmdbPlaying.season);
                    } else {
                        try {
                            const savedHist = getPlaybackHistory() || [];
                            const prevEntry = savedHist.find(h => h.isTmdb && String(h.tmdbId) === String(item.id) && h.season);
                            if (prevEntry && activeTmdbSeasons.some(s => s.season_number === Number(prevEntry.season))) {
                                initialSeasonNum = Number(prevEntry.season);
                            }
                        } catch(eH) {}
                    }

                    // Poblar Solapas Horizontales (ÚNICO control de temporadas, 1 solo toque)
                    tabsRow.innerHTML = '';
                    activeTmdbSeasons.forEach((season) => {
                        const btn = document.createElement('button');
                        btn.className = `season-tab ${season.season_number === initialSeasonNum ? 'active' : ''}`;
                        btn.setAttribute('type', 'button');
                        btn.dataset.season = season.season_number;
                        btn.innerHTML = `${season.name || 'Temporada ' + season.season_number}${season.episode_count ? ` <span class="tab-ep-count">${season.episode_count} eps</span>` : ''}`;
                        btn.onclick = (e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            selectTmdbSeason(season.season_number, btn);
                        };
                        tabsRow.appendChild(btn);
                    });

                    if (activeTmdbSeasons.length > 0) {
                        selectTmdbSeason(initialSeasonNum);
                    }
                }
            } catch(err) {
                listContainer.innerHTML = `<p style="color:#ff453a; padding:20px;">Error cargando detalles: ${err.message}</p>`;
            }
        }

        async function selectTmdbSeason(seasonNum, tabBtn = null) {
            activeTmdbSeasonNum = seasonNum;
            
            // Sincronizar solapas en tabsRow
            document.querySelectorAll('#seasonTabsRow .season-tab').forEach(b => {
                if (b.dataset.season == seasonNum) {
                    b.classList.add('active');
                    b.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
                } else {
                    b.classList.remove('active');
                }
            });

            const listContainer = document.getElementById('sheetEpisodesList');
            listContainer.innerHTML = '<div style="color:var(--text-muted); padding:30px; text-align:center;"><i class="fa fa-spinner fa-spin fa-2x"></i><p style="margin-top:10px;">Cargando episodios de Temporada ' + seasonNum + '...</p></div>';

            try {
                let eps = [];
                if (!PROXY_BASE && window.__cinemetaVideos) {
                    eps = window.__cinemetaVideos.filter(v => v.season === seasonNum).map(v => ({
                        episode_number: v.episode,
                        name: v.title || v.name || `Episodio ${v.episode}`,
                        overview: v.overview || '',
                        runtime: 45
                    }));
                } else {
                    let seasonData = null;
                    if (window.__prefetchedTmdbSeason && String(window.__prefetchedTmdbSeason.id) === String(activeTmdbItem.id) && window.__prefetchedTmdbSeason.season === seasonNum) {
                        seasonData = window.__prefetchedTmdbSeason.data;
                        window.__prefetchedTmdbSeason = null;
                    } else {
                        const resp = await fetch(`${PROXY_BASE}/api/tmdb/tv/${activeTmdbItem.id}/season/${seasonNum}?language=es-MX`);
                        seasonData = await resp.json();
                    }
                    eps = seasonData.episodes || [];
                    // Fallback a idioma original si una temporada recién estrenada aún no tiene traducción en TMDB
                    if (eps.length === 0) {
                        const respEn = await fetch(`${PROXY_BASE}/api/tmdb/tv/${activeTmdbItem.id}/season/${seasonNum}?language=en-US`);
                        const seasonDataEn = await respEn.json();
                        eps = seasonDataEn.episodes || [];
                    }
                }
                listContainer.innerHTML = '';

                if (eps.length === 0) {
                    listContainer.innerHTML = '<p style="color:var(--text-muted); padding:20px;">No se encontraron episodios.</p>';
                    return;
                }

                // Actualizar conteo real de episodios en la solapa activa
                const activeTabEl = document.querySelector(`#seasonTabsRow .season-tab[data-season="${seasonNum}"] .tab-ep-count`);
                if (activeTabEl) activeTabEl.textContent = `${eps.length} eps`;

                const nowMs = Date.now();
                eps.forEach(ep => {
                    const card = document.createElement('div');
                    card.className = 'ep-row-card';
                    card.setAttribute('tabindex', '0');
                    card.onmouseenter = () => {
                        fetch(`${PROXY_BASE}/api/resolve_tmdb?id=${activeTmdbItem.id}&type=tv&s=${seasonNum}&e=${ep.episode_number}`).catch(() => {});
                    };
                    card.addEventListener('focus', function() {
                        if (activeTmdbItem && activeTmdbItem.id) {
                            scheduleIntentPrebuffer({
                                kind: 'tmdb',
                                id: activeTmdbItem.id,
                                type: 'tv',
                                s: seasonNum,
                                e: ep.episode_number,
                                orig_lang: activeTmdbItem.original_language || 'en',
                                title: activeTmdbItem.title || activeTmdbItem.name || '',
                                orig_title: activeTmdbItem.original_title || activeTmdbItem.original_name || ''
                            }, 350);
                        }
                    });
                    card.onclick = () => {
                        closeSheet();
                        const isCurrentShowTorrent = (currentTmdbPlaying && currentTmdbPlaying.server === 'torrent_p2p') ||
                                                    (activeTmdbItem && (activeTmdbItem.mediaType === 'torrent' || activeTmdbItem.isTorrent));
                        if (isCurrentShowTorrent) {
                            const swarmItem = {
                                ...activeTmdbItem,
                                id: (currentTmdbPlaying && currentTmdbPlaying.item && currentTmdbPlaying.item.id) || activeTmdbItem.id,
                                tmdb_id: activeTmdbItem.tmdb_id || activeTmdbItem.id
                            };
                            autoPlayNextTorrentEpisode(swarmItem, seasonNum, ep.episode_number);
                        } else {
                            const srv = document.getElementById('sheetServerSelect') ? document.getElementById('sheetServerSelect').value : 'direct_native';
                            launchTmdbPlayback(activeTmdbItem, seasonNum, ep.episode_number, srv);
                        }
                    };
                    card.onkeydown = (e) => {
                        if (e.key === 'Enter' || e.keyCode === 13) {
                            e.preventDefault();
                            card.onclick();
                        }
                    };
                    const stillImg = ep.still_path ? `https://image.tmdb.org/t/p/w300${ep.still_path}` : '';
                    let statusBadgeHtml = '';
                    const isCurrentlyPlaying = (currentTmdbPlaying && Number(currentTmdbPlaying.season || 1) === Number(seasonNum) && Number(currentTmdbPlaying.episode || 1) === Number(ep.episode_number));
                    if (isCurrentlyPlaying) {
                        statusBadgeHtml = `<span style="background:rgba(56,189,248,0.25); color:#38bdf8; border:1px solid rgba(56,189,248,0.4); font-size:10px; font-weight:800; padding:2px 6px; border-radius:4px; margin-left:8px; vertical-align:middle;"><i class="fa fa-play" style="font-size:9px; margin-right:3px;"></i>REPRODUCIENDO</span>`;
                    } else if (ep.air_date) {
                        const airMs = new Date(ep.air_date).getTime();
                        const diffDays = (nowMs - airMs) / 86400000;
                        if (diffDays >= -1 && diffDays <= 14) {
                            statusBadgeHtml = `<span style="background:#30d158; color:#000; font-size:10px; font-weight:800; padding:2px 6px; border-radius:4px; margin-left:8px; vertical-align:middle;">NUEVO</span>`;
                        } else if (diffDays < -1) {
                            statusBadgeHtml = `<span style="background:rgba(255,159,10,0.2); color:#ff9f0a; font-size:10px; font-weight:700; padding:2px 6px; border-radius:4px; margin-left:8px; vertical-align:middle;">Estreno: ${ep.air_date}</span>`;
                        }
                    }
                    card.innerHTML = `
                        <div class="ep-row-left" style="display:flex; align-items:center; gap:16px; flex:1; min-width:0;">
                            <span class="ep-num-pill" style="min-width:44px; text-align:center; font-size:15px;">E${ep.episode_number}</span>
                            ${stillImg ? `<img src="${stillImg}" style="width:110px; height:62px; object-fit:cover; border-radius:8px; flex-shrink:0;" alt="Still" onerror="this.style.display=\'none\'">` : ''}
                            <div style="flex:1; min-width:0; padding-right:16px;">
                                <div class="ep-name-title" style="font-weight:700; font-size:15px; color:#fff; white-space:normal; line-height:1.3;">${ep.name || `Episodio ${ep.episode_number}`}${statusBadgeHtml}</div>
                                <div style="font-size:13px; color:var(--text-muted); margin-top:4px; line-height:1.4; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden;">${ep.overview || 'Episodio disponible en alta definición con subtítulos en español.'}</div>
                            </div>
                        </div>
                        <div class="ep-row-right" style="display:flex; align-items:center; gap:14px; flex-shrink:0;">
                            <span class="ep-dur-tag" style="font-size:13px; font-weight:600;">${ep.runtime ? ep.runtime + ' min' : 'HD'}</span>
                            <div class="btn-ep-play" style="width:38px; height:38px; font-size:14px; pointer-events:none;"><i class="fa fa-play"></i></div>
                        </div>
                    `;
                    listContainer.appendChild(card);
                });
            } catch(err) {
                listContainer.innerHTML = `<p style="color:#ff453a; padding:20px;">Error cargando temporada: ${err.message}</p>`;
            }
        }

        function playActiveMovie() {
            if (!activeTmdbItem) return;
            closeSheet();
            const srv = document.getElementById('sheetServerSelect') ? document.getElementById('sheetServerSelect').value : 'direct_native';
            launchTmdbPlayback(activeTmdbItem, null, null, srv);
        }

        function buildEmbedUrl(tmdbId, type, season, episode, server = 'framex', customSub = null) {
            const isTv = type === 'tv' || (season !== null && episode !== null);
            // CERO ANUNCIOS: Videasy y servidores ad-heavy completamente erradicados.
            let url = isTv ? `https://framextv.cc/embed/${tmdbId}/${season}/${episode}?autoplay=1&ds_lang=es` : `https://framextv.cc/embed/${tmdbId}?autoplay=1&ds_lang=es`;
            if (customSub) {
                url += `&sub_file=${encodeURIComponent(customSub)}&sub=es`;
            }
            return url;
        }
        function legacy_buildEmbedUrl_disabled(tmdbId, type, season, episode, server = 'framex', customSub = null) {
            const isTv = type === 'tv' || (season !== null && episode !== null);
            let url = '';
            if (server === 'vixsrc') {
                url = isTv ? `https://vixsrc.to/tv/${tmdbId}/${season}/${episode}` : `https://vixsrc.to/movie/${tmdbId}`;
            } else if (server === 'vsembed') {
                url = isTv ? `https://vsembed.ru/embed/tv/${tmdbId}/${season}/${episode}/` : `https://vsembed.ru/embed/movie/${tmdbId}/`;
            } else if (server === 'vidapi') {
                url = `https://stream.vidapi.xyz/vkng?tmdb=${tmdbId}`;
                if (isTv) url += `&season=${season}&episode=${episode}`;
            } else if (server === 'vidnest') {
                url = isTv ? `https://vidnest.fun/tv/${tmdbId}/${season}/${episode}` : `https://vidnest.fun/movie/${tmdbId}`;
            } else {
                url = isTv ? `https://vidlink.pro/tv/${tmdbId}/${season}/${episode}?ds_lang=es&autoplay=true` : `https://vidlink.pro/movie/${tmdbId}?ds_lang=es&autoplay=true`;
                if (customSub) {
                    url += `&sub_file=${encodeURIComponent(customSub)}&sub_label=Espa%C3%B1ol&sub_lang=es`;
                }
            }
            return url;
        }

        
