        // ==========================================
        // I. MODAL SHEET: DETALLES Y EPISODIOS (APPLE TV HIG)
        // ==========================================
        function openDetailsSheet(anime) {
            const sModal = document.getElementById('searchModal');
            if (sModal) sModal.classList.remove('active');
            FocusManager.push(document.activeElement);
            activeAnime = anime;
            activeTmdbItem = null;
            activeSeasonIndex = 0;
            const actionBar = document.getElementById('sheetActionBar');
            if (actionBar) actionBar.style.display = 'none';
            const overlay = document.getElementById('sheetOverlay');
            document.getElementById('sheetBannerImg').src = anime.banner || anime.poster || getCanonicalPoster(anime.id || anime.slug, anime.title);
            document.getElementById('sheetTitle').textContent = anime.title;
            document.getElementById('sheetSynopsis').textContent = anime.synopsis || 'Sin descripción disponible.';

            const totalSeasons = (anime.seasons && anime.seasons.length > 0) ? anime.seasons.length : 1;

            // Badges informativos limpios
            const badgesWrap = document.getElementById('sheetBadges');
            badgesWrap.innerHTML = `
                <span class="meta-badge">${anime.year || '2024'}</span>
                <span class="meta-badge"><i class="fa fa-layer-group" style="color:#38bdf8;"></i> ${totalSeasons} ${totalSeasons === 1 ? 'Temporada' : 'Temporadas'}</span>
                <span class="meta-badge">${anime.studio || 'Anime Vault'}</span>
                <span class="meta-badge">1080p Ultra HD</span>
            `;

            // Barra de Solapas Sticky (Único Control de Temporadas)
            const seasonBar = document.getElementById('seasonBarContainer');
            if (seasonBar) seasonBar.style.display = totalSeasons > 0 ? 'block' : 'none';

            const countBadge = document.getElementById('seasonCountBadge');
            if (countBadge) countBadge.textContent = `${totalSeasons} ${totalSeasons === 1 ? 'Disponible' : 'Disponibles'}`;

            // Solapas Horizontales de 1 solo toque
            const tabsRow = document.getElementById('seasonTabsRow');
            tabsRow.innerHTML = '';
            if (anime.seasons && anime.seasons.length > 0) {
                anime.seasons.forEach((season, sIdx) => {
                    const btn = document.createElement('button');
                    btn.className = `season-tab ${sIdx === 0 ? 'active' : ''}`;
                    btn.setAttribute('type', 'button');
                    btn.dataset.season = sIdx;
                    const epCount = season.episodes ? season.episodes.length : 0;
                    btn.innerHTML = `${season.name || `Temporada ${sIdx + 1}`}${epCount ? ` <span class="tab-ep-count">${epCount} eps</span>` : ''}`;
                    btn.onclick = () => selectSeasonTab(sIdx);
                    tabsRow.appendChild(btn);
                });
                renderSheetEpisodes(anime.seasons[0].episodes);

                // AUTO-SYNC DE CATÁLOGO EN VIVO: Verificar si han salido episodios nuevos en JKanime para series de la Bóveda
                const vaultSlug = getCanonicalSlug(anime.slug || anime.id, anime.title);
                if (PROXY_BASE && vaultSlug && vaultSlug !== 'ninku') {
                    // [HyperBuffer v3 · B.2] Precarga predictiva del siguiente episodio al abrir ficha de Anime
                    const targetPreEp = resolveNextAnimePrebufferEp(vaultSlug);
                    triggerSoberanoPrebuffer({ kind: 'anime', slug: vaultSlug, ep: targetPreEp });
                    fetch(`${PROXY_BASE}/api/anime?slug=${encodeURIComponent(vaultSlug)}`)
                        .then(r => r.json())
                        .then(liveData => {
                            if (!liveData || !liveData.episodes_count || activeAnime !== anime) return;
                            const lastSeasonIdx = anime.seasons.length - 1;
                            const lastSeason = anime.seasons[lastSeasonIdx];
                            const currentMaxEp = lastSeason && lastSeason.episodes && lastSeason.episodes.length > 0
                                ? Math.max(...lastSeason.episodes.map(e => e.episode || 0))
                                : 0;
                            if (liveData.episodes_count > currentMaxEp && lastSeason && lastSeason.episodes) {
                                for (let newEp = currentMaxEp + 1; newEp <= liveData.episodes_count; newEp++) {
                                    lastSeason.episodes.push({
                                        episode: newEp,
                                        title: `Episodio ${newEp} (Estreno)`,
                                        duration_sec: 1440,
                                        servers: [{ url: `https://jkanime.net/${vaultSlug}/${newEp}/`, type: 'scrape' }]
                                    });
                                }
                                const lastTab = tabsRow.querySelector(`.season-tab[data-season="${lastSeasonIdx}"]`);
                                if (lastTab) {
                                    lastTab.innerHTML = `${lastSeason.name || `Temporada ${lastSeasonIdx + 1}`} <span class="tab-ep-count">${lastSeason.episodes.length} eps</span>`;
                                }
                                if (activeSeasonIndex === lastSeasonIdx) {
                                    renderSheetEpisodes(lastSeason.episodes);
                                }
                            }
                        }).catch(() => {});
                }
            } else {
                renderSheetEpisodes([]);
            }

            overlay.classList.add('active');
            setTimeout(() => {
                const firstFocus = overlay.querySelector('.season-tab, .ep-row-card, .sheet-close-btn');
                if (firstFocus && typeof SpatialNav !== 'undefined') SpatialNav.focusElement(firstFocus, true);
            }, 80);
        }

        function selectSeasonTab(sIdx) {
            activeSeasonIndex = sIdx;
            document.querySelectorAll('#seasonTabsRow .season-tab').forEach((tab) => {
                if (tab.dataset.season == sIdx) {
                    tab.classList.add('active');
                    tab.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
                } else {
                    tab.classList.remove('active');
                }
            });

            if (activeAnime && activeAnime.seasons && activeAnime.seasons[sIdx]) {
                renderSheetEpisodes(activeAnime.seasons[sIdx].episodes);
            }
        }

        function renderSheetEpisodes(episodes) {
            const listContainer = document.getElementById('sheetEpisodesList');
            listContainer.innerHTML = '';
            if (!episodes || episodes.length === 0) {
                listContainer.innerHTML = '<p style="color:var(--text-muted); padding:20px 0;">No se encontraron episodios.</p>';
                return;
            }

            episodes.forEach(ep => {
                const card = document.createElement('div');
                card.className = 'ep-row-card';
                card.setAttribute('tabindex', '0');
                card.onclick = () => {
                    closeSheet();
                    launchEpisodePlayback(activeAnime, ep);
                };
                card.onkeydown = (e) => {
                    if (e.key === 'Enter' || e.keyCode === 13) {
                        e.preventDefault();
                        card.onclick();
                    }
                };
                card.addEventListener('focus', function() {
                    if (activeAnime) {
                        var epSlug = getCanonicalSlug(activeAnime.slug || activeAnime.id, activeAnime.title);
                        if (epSlug && epSlug !== 'ninku') {
                            scheduleIntentPrebuffer({ kind: 'anime', slug: epSlug, ep: ep.episode }, 350);
                        }
                    }
                });
                card.innerHTML = `
                    <div class="ep-row-left">
                        <span class="ep-num-pill">E${ep.episode}</span>
                        <span class="ep-name-title">${ep.title || `Episodio ${ep.episode}`}</span>
                    </div>
                    <div class="ep-row-right">
                        <span class="ep-dur-tag">24 min</span>
                        <div class="btn-ep-play" style="pointer-events:none;"><i class="fa fa-play"></i></div>
                    </div>
                `;
                listContainer.appendChild(card);
            });
        }

        async function openScrapedAnimeDetails(item) {
            FocusManager.push(document.activeElement);
            const overlay = document.getElementById('sheetOverlay');
            const cleanTitle = (item.title && item.title.toLowerCase() !== 'ver ahora') ? item.title : (item.slug || '').replace(/-/g, ' ');
            document.getElementById('sheetBannerImg').src = item.poster || getCanonicalPoster(item.slug, cleanTitle);
            document.getElementById('sheetTitle').textContent = cleanTitle;
            document.getElementById('sheetSynopsis').textContent = 'Cargando información desde catálogo online...';
            document.getElementById('sheetBadges').innerHTML = '<span class="meta-badge">JKanime</span>';
            const seasonBar = document.getElementById('seasonBarContainer');
            if (seasonBar) seasonBar.style.display = 'block';
            const countBadge = document.getElementById('seasonCountBadge');
            if (countBadge) countBadge.textContent = 'Episodios';
            document.getElementById('seasonTabsRow').innerHTML = '<button class="season-tab active" type="button" data-season="0">Episodios Completos</button>';
            const listContainer = document.getElementById('sheetEpisodesList');
            // Render inmediato de Episodios 12..1 para arranque instantáneo mientras /api/anime consulta el conteo exacto
            listContainer.innerHTML = '';
            for (let i = 12; i >= 1; i--) {
                const row = document.createElement('div');
                row.className = 'ep-row-card';
                row.setAttribute('tabindex', '0');
                const epObj = { episode: i, title: `Episodio ${i}`, duration_sec: 1440, servers: [{ url: `https://jkanime.net/${item.slug}/${i}/`, type: "scrape" }] };
                row.onclick = () => {
                    closeSheet();
                    launchEpisodePlayback({ id: item.slug, slug: item.slug, title: cleanTitle, poster: item.poster }, epObj);
                };
                row.innerHTML = `
                    <div class="ep-row-left">
                        <span class="ep-num-pill">E${i}</span>
                        <div>
                            <div class="ep-row-title">Episodio ${i}</div>
                            <div class="ep-row-meta">24 min • Sub Español HD</div>
                        </div>
                    </div>
                    <div class="ep-row-play"><i class="fa fa-play"></i></div>
                `;
                listContainer.appendChild(row);
            }
            overlay.classList.add('active');
            setTimeout(() => {
                const firstFocus = overlay.querySelector('.ep-row-card, .season-tab, .sheet-close-btn');
                if (firstFocus && typeof SpatialNav !== 'undefined') SpatialNav.focusElement(firstFocus, true);
            }, 60);

            // SOBERANO INTENT PRE-BUFFER: Cache Master Playlist & first 3 chunks into Mac M3 RAM
            if (item.slug) {
                var targetScrapedEp = resolveNextAnimePrebufferEp(item.slug);
                triggerSoberanoPrebuffer({ kind: 'anime', slug: item.slug, ep: targetScrapedEp });
            }

            try {
                let data = null;
                if (!PROXY_BASE) {
                    try {
                        const kResp = await fetch(`https://kitsu.io/api/edge/anime?filter[text]=${encodeURIComponent(cleanTitle)}&page[limit]=1`);
                        const kData = await kResp.json();
                        if (kData.data && kData.data.length > 0) {
                            const attr = kData.data[0].attributes || {};
                            data = {
                                synopsis: attr.synopsis || '',
                                episodes_count: attr.episodeCount || 24
                            };
                        }
                    } catch(ek) {}
                    if (!data) data = { synopsis: 'Disfruta de todos los episodios completos en alta definición.', episodes_count: 24 };
                } else {
                    const resp = await fetch(`${PROXY_BASE}/api/anime?slug=${item.slug}`);
                    data = await resp.json();
                }
                document.getElementById('sheetSynopsis').textContent = data.synopsis || 'Sinopsis no disponible.';
                
                listContainer.innerHTML = '';
                const totalEps = data.episodes_count || 12;
                activeAnime = {
                    id: item.slug,
                    slug: item.slug,
                    title: cleanTitle,
                    poster: item.poster,
                    banner: item.poster,
                    seasons: []
                };

                // Si tiene más de 120 episodios (ej: One Piece 1180), renderizar los 100 más recientes primero
                // para proteger la memoria RAM del silicio de la TV LG sin colapsar el DOM.
                const startEp = (totalEps > 120) ? (totalEps - 99) : 1;
                if (totalEps > 120) {
                    const notice = document.createElement('div');
                    notice.style.cssText = 'color:var(--text-muted); padding:10px 16px; font-size:13px; grid-column:1/-1;';
                    notice.textContent = `Mostrando episodios recientes (${startEp} al ${totalEps}) de ${totalEps} totales`;
                    listContainer.appendChild(notice);
                }

                for (let i = totalEps; i >= startEp; i--) {
                    const epObj = {
                        episode: i,
                        title: `Episodio ${i}`,
                        duration_sec: 1440,
                        servers: [{ url: `https://jkanime.net/${item.slug}/${i}/`, type: "scrape" }]
                    };
                    const card = document.createElement('div');
                    card.className = 'ep-row-card';
                    card.setAttribute('tabindex', '0');
                    card.onclick = () => {
                        closeSheet();
                        launchEpisodePlayback(activeAnime, epObj);
                    };
                    (function(slugVal, epNumVal) {
                        card.addEventListener('focus', function() {
                            if (slugVal) scheduleIntentPrebuffer({ kind: 'anime', slug: slugVal, ep: epNumVal }, 350);
                        });
                    })(item.slug, i);
                    card.innerHTML = `
                        <div class="ep-row-left">
                            <span class="ep-num-pill">E${i}</span>
                            <span class="ep-name-title">Episodio ${i}</span>
                        </div>
                        <div class="ep-row-right">
                            <span class="ep-dur-tag">24 min</span>
                            <button class="btn-ep-play"><i class="fa fa-play"></i></button>
                        </div>
                    `;
                    listContainer.appendChild(card);
                }
            } catch(e) {
                listContainer.innerHTML = '<p style="color:var(--text-muted);">Error al cargar episodios online.</p>';
            }
        }

        function closeSheet(e) {
            if (e && e.target !== document.getElementById('sheetOverlay') && !e.target.closest('.sheet-close-btn')) return;
            const overlay = document.getElementById('sheetOverlay');
            const wasAbovePlayer = overlay.classList.contains('above-player');
            overlay.classList.remove('active');
            overlay.classList.remove('above-player');
            if (wasAbovePlayer) {
                const btn = document.getElementById('btnListEps') || document.getElementById('btnPlayPause');
                if (btn && typeof SpatialNav !== 'undefined') {
                    SpatialNav.focusElement(btn, true);
                    return;
                }
            }
            FocusManager.popAndRestore();
        }

