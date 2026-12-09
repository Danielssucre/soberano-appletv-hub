        // ==============================================================================
        // SOBERANO LIVE TV / IPTV ENGINE (GitHub M3U + Favoritos + Live HLS + Zapping)
        // ==============================================================================
        let liveTvCategory = 'tdt';
        let liveTvPage = 1;
        let liveTvTotalPages = 1;
        let liveTvCurrentChannels = [];
        let liveTvActiveIndex = -1;
        let liveTvSearchDebounce = null;
        let liveTvWatchdogTimer = null;
        let liveTvMacTurboHost = null;
        const liveTvDirectBlacklist = new Set();
        let liveTvMediaRecoveryHistory = [];
        let liveTvPrewarmTimer = null;
        let liveTvNextPrewarmTimer = null;
        let liveTvPrevPrewarmTimer = null; // [HyperBuffer v3 · F.1] pre-warm CH-
        const liveTvPrewarmCache = new Map();

        function cancelLiveTvPrewarm() {
            if (liveTvPrewarmTimer) { clearTimeout(liveTvPrewarmTimer); liveTvPrewarmTimer = null; }
            if (liveTvNextPrewarmTimer) { clearTimeout(liveTvNextPrewarmTimer); liveTvNextPrewarmTimer = null; }
            if (liveTvPrevPrewarmTimer) { clearTimeout(liveTvPrevPrewarmTimer); liveTvPrevPrewarmTimer = null; }
        }

        async function prewarmLiveTvChannel(chIdx) {
            if (!liveTvMacTurboHost) return;
            const ch = liveTvCurrentChannels[chIdx];
            const st = ch && ch.streams && ch.streams[0];
            if (!st || !st.url || st.needsTranscode) return;
            const uaQ = st.ua ? `&ua=${encodeURIComponent(st.ua)}` : '';
            const refQ = st.ref ? `&ref=${encodeURIComponent(st.ref)}` : '';
            const m3Url = `http://${liveTvMacTurboHost}:9097/api/iptv/live.m3u8?url=${encodeURIComponent(st.url)}${uaQ}${refQ}&prewarm=1`;
            const now = Date.now();
            if (now - (liveTvPrewarmCache.get(m3Url) || 0) < 4000) return;
            liveTvPrewarmCache.set(m3Url, now);
            try {
                const resp = await fetch(m3Url);
                if (!resp.ok) return;
                const txt = await resp.text();
                if (txt.indexOf('#EXT-X-STREAM-INF') !== -1) {
                    const lines = txt.split('\n');
                    for (let i = 0; i < lines.length; i++) {
                        const line = lines[i].trim();
                        if (line && line[0] !== '#' && line.indexOf('/api/iptv/live.m3u8') !== -1) {
                            await fetch(line).catch(() => {});
                            break;
                        }
                    }
                }
            } catch (e) {}
        }

        function scheduleLiveTvFocusPrewarm(chIdx) {
            if (!liveTvMacTurboHost) return;
            const modal = document.getElementById('playerModal');
            if (modal && modal.classList.contains('active')) return;
            if (liveTvPrewarmTimer) clearTimeout(liveTvPrewarmTimer);
            liveTvPrewarmTimer = setTimeout(() => prewarmLiveTvChannel(chIdx), 350);
        }

        function getLiveTvFavorites() {
            try {
                const raw = localStorage.getItem('soberano_livetv_favs');
                const arr = raw ? JSON.parse(raw) : [];
                return Array.isArray(arr) ? arr : [];
            } catch (e) { return []; }
        }

        function saveLiveTvFavorites(arr) {
            try { localStorage.setItem('soberano_livetv_favs', JSON.stringify(arr || [])); } catch (e) {}
        }

        function isLiveTvFav(ch) {
            const favs = getLiveTvFavorites();
            return favs.some(f => f && f.name === ch.name);
        }

        function toggleLiveTvFavorite(idx, ev) {
            if (ev) ev.stopPropagation();
            const ch = liveTvCurrentChannels[idx];
            if (!ch) return;
            const favs = getLiveTvFavorites();
            const existingIdx = favs.findIndex(f => f && f.name === ch.name);
            if (existingIdx !== -1) {
                favs.splice(existingIdx, 1);
                showToast(`☆ Quitado de Favoritos: ${ch.name}`);
            } else {
                favs.unshift(ch);
                showToast(`⭐ Añadido a Favoritos: ${ch.name}`);
            }
            saveLiveTvFavorites(favs);
            renderLiveTvGrid(liveTvCurrentChannels, liveTvCurrentChannels.length);
        }

        function selectLiveTvCategory(cat) {
            liveTvCategory = cat;
            liveTvPage = 1;
            const pills = document.querySelectorAll('#liveTvPills .livetv-pill');
            pills.forEach(p => p.classList.remove('active'));
            const activePill = document.getElementById('ltvPill_' + cat);
            if (activePill) activePill.classList.add('active');
            loadLiveTvView();
        }

        function onLiveTvSearchInput() {
            clearTimeout(liveTvSearchDebounce);
            liveTvSearchDebounce = setTimeout(() => {
                liveTvPage = 1;
                loadLiveTvView();
            }, 300);
        }

        function changeLiveTvPage(delta) {
            const next = liveTvPage + delta;
            if (next < 1 || next > liveTvTotalPages) return;
            liveTvPage = next;
            loadLiveTvView();
            window.scrollTo(0, 0);
        }

        async function promptCustomIptvUrl() {
            let current = '';
            try {
                const r = await fetch(`${PROXY_BASE}/api/iptv/custom`);
                const j = await r.json();
                if (j && j.url) current = j.url;
            } catch (e) {}
            const entered = prompt('Pega la URL de tu lista M3U / M3U8 personalizada:', current || 'https://');
            if (!entered || !/^https?:\/\//i.test(entered.trim())) return;
            try {
                await fetch(`${PROXY_BASE}/api/iptv/custom?url=${encodeURIComponent(entered.trim())}`);
                showToast('✅ Lista M3U personalizada guardada');
                selectLiveTvCategory('custom');
            } catch (e) {
                showToast('⚠️ Error guardando lista M3U');
            }
        }

        async function loadLiveTvView() {
            const grid = document.getElementById('liveTvGrid');
            const counter = document.getElementById('liveTvCounter');
            const pager = document.getElementById('liveTvPager');
            const qInput = document.getElementById('liveTvSearchInput');
            const q = qInput ? qInput.value.trim() : '';
            if (!grid) return;

            if (liveTvCategory === 'fav') {
                let favs = getLiveTvFavorites();
                if (q) {
                    const ql = q.toLowerCase();
                    favs = favs.filter(c => (c.name + ' ' + (c.group || '')).toLowerCase().indexOf(ql) !== -1);
                }
                liveTvCurrentChannels = favs;
                liveTvTotalPages = 1;
                if (counter) counter.textContent = `(${favs.length} favoritos)`;
                if (pager) pager.style.display = 'none';
                renderLiveTvGrid(favs, favs.length);
                return;
            }

            grid.innerHTML = '<div style="color:#aeaeb2; padding:48px; grid-column:1/-1; text-align:center; font-size:17px;"><i class="fa fa-spinner fa-spin"></i> Cargando canales en vivo...</div>';
            try {
                const url = `${PROXY_BASE}/api/iptv/channels?cat=${encodeURIComponent(liveTvCategory)}&q=${encodeURIComponent(q)}&page=${liveTvPage}&limit=24`;
                const resp = await fetch(url);
                const data = await resp.json();
                const list = (data && Array.isArray(data.channels)) ? data.channels : [];
                liveTvCurrentChannels = list;
                liveTvTotalPages = (data && data.totalPages) ? data.totalPages : 1;
                liveTvMacTurboHost = (data && data.mac_turbo_host) ? data.mac_turbo_host : null;
                if (liveTvMacTurboHost) window._activeMacTurboHost = liveTvMacTurboHost;
                const verTag = (data && data.verified_by_m3) ? ' • ⚡ 100% Verificados M3' : '';
                if (counter) counter.textContent = `(${data.total || list.length} canales${verTag})`;
                if (pager) {
                    pager.style.display = liveTvTotalPages > 1 ? 'flex' : 'none';
                    const infoEl = document.getElementById('liveTvPageInfo');
                    if (infoEl) infoEl.textContent = `Página ${liveTvPage} / ${liveTvTotalPages}`;
                }
                renderLiveTvGrid(list, data.total || list.length);
            } catch (e) {
                grid.innerHTML = `<div style="color:#ff453a; padding:40px; grid-column:1/-1; text-align:center;">Error cargando canales: ${e.message}</div>`;
            }
        }

        function renderLiveTvGrid(channels, totalCount) {
            const grid = document.getElementById('liveTvGrid');
            if (!grid) return;
            if (!channels || channels.length === 0) {
                grid.innerHTML = '<div style="color:#aeaeb2; padding:48px; grid-column:1/-1; text-align:center;">No se encontraron canales en esta categoría.</div>';
                return;
            }
            const html = channels.map((ch, idx) => {
                const safeName = escapeHtml(ch.name || 'Canal En Vivo');
                const safeGroup = escapeHtml(ch.group || ch.source || 'Live TV');
                const initials = escapeHtml((ch.name || 'TV').slice(0, 2).toUpperCase());
                const logoHtml = ch.logo
                    ? `<img src="${escapeHtml(ch.logo)}" width="120" height="56" loading="lazy" decoding="async" onerror="this.style.display='none'; this.nextElementSibling.style.display='block';" alt="${safeName}"><span class="livetv-logo-fallback" style="display:none;">${initials}</span>`
                    : `<span class="livetv-logo-fallback">${initials}</span>`;
                const fav = isLiveTvFav(ch);
                const mirrorsBadge = (ch.streams && ch.streams.length > 1) ? ` • ${ch.streams.length} fuentes` : '';
                return `
                    <div class="livetv-card" tabindex="0" onfocus="scheduleLiveTvFocusPrewarm(${idx})" onblur="if(liveTvPrewarmTimer){clearTimeout(liveTvPrewarmTimer);liveTvPrewarmTimer=null;}" onclick="playLiveTvChannel(${idx}, 0)" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();playLiveTvChannel(${idx}, 0);}">
                        <button class="livetv-fav-btn ${fav ? 'is-fav' : ''}" tabindex="-1" title="Favorito" onclick="toggleLiveTvFavorite(${idx}, event)"><i class="fa fa-star"></i></button>
                        <div class="livetv-logo-box">${logoHtml}</div>
                        <div class="livetv-name">${safeName}</div>
                        <div class="livetv-meta">
                            <span style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${safeGroup}${mirrorsBadge}</span>
                            <span class="livetv-live-badge">EN VIVO</span>
                        </div>
                    </div>
                `;
            }).join('');
            grid.innerHTML = html;
        }

        function playLiveTvChannel(chIdx, streamIdx = 0, forceTvProxy = false, forceTranscode = false) {
            const ch = liveTvCurrentChannels[chIdx];
            if (!ch || !ch.streams || ch.streams.length === 0) {
                showToast('⚠️ Canal sin señal disponible');
                return;
            }
            if (streamIdx >= ch.streams.length) {
                showToast(`⚠️ Señal no disponible para ${ch.name}`);
                return;
            }
            liveTvActiveIndex = chIdx;
            if (typeof cancelLiveTvPrewarm === 'function') cancelLiveTvPrewarm();
            const st = ch.streams[streamIdx];
            if (liveTvWatchdogTimer) { clearTimeout(liveTvWatchdogTimer); liveTvWatchdogTimer = null; }
            if (typeof stopSoberanoStallWatchdog === 'function') stopSoberanoStallWatchdog();
            activeAnime = null;
            activeEpisode = null;
            currentTmdbPlaying = null;
            subtitlesEnabled = false;
            currentSubCues = [];
            resetMediaHardware();

            // GPU Compositor Guard: ocultar grilla detrás del reproductor para liberar capas en webOS
            const viewLive = document.getElementById('viewLiveTv');
            if (viewLive) viewLive.style.visibility = 'hidden';

            const modal = document.getElementById('playerModal');
            if (modal) modal.classList.add('active');
            const titleEl = document.getElementById('playerSeriesTitle');
            const epEl = document.getElementById('playerEpTitle');
            if (titleEl) titleEl.textContent = `🔴 EN VIVO • ${ch.name}`;

            const uaQ = st.ua ? `&ua=${encodeURIComponent(st.ua)}` : '';
            const refQ = st.ref ? `&ref=${encodeURIComponent(st.ref)}` : '';

            // Enrutamiento 4-Niveles Zero-Lag (Consejo A+B+C+D + M3 JIT Codec Fix):
            // 0. M3-TRANSCODE / M3-AUDIO-FIX si el canal usa MPEG2/MP2/AC3 incompatible con Chrome 68 MSE
            // 1. Nivel 2 (Mac M3 LAN Turbo :9097) prioritario si online (0% TV CPU, DVR Trim + RAM Prefetch)
            // 2. Nivel 1 (Direct-CORS) si Mac offline y corsOk && !ua && !ref && !isDvr && !blacklisted
            // 3. Nivel 3 (TV :9099 autónomo con DVR Trim + gzip + abort-on-close)
            let targetLiveUrl = '';
            let transportMode = 'TV-PROXY';
            let streamHost = '';
            try { streamHost = new URL(st.url).hostname; } catch (eU) {}

            if (!forceTvProxy && liveTvMacTurboHost && (forceTranscode || st.needsTranscode)) {
                const tMode = (st.audioOnlyTranscode && !forceTranscode) ? 'audio' : 'full';
                targetLiveUrl = `http://${liveTvMacTurboHost}:9097/api/iptv/transcode.m3u8?url=${encodeURIComponent(st.url)}&mode=${tMode}`;
                transportMode = tMode === 'audio' ? 'M3-AUDIO-FIX' : 'M3-TRANSCODE';
            } else if (!forceTvProxy && liveTvMacTurboHost) {
                targetLiveUrl = `http://${liveTvMacTurboHost}:9097/api/iptv/live.m3u8?url=${encodeURIComponent(st.url)}${uaQ}${refQ}`;
                transportMode = 'M3-TURBO';
            } else if (!forceTvProxy && st.corsOk && !st.ua && !st.ref && !st.isDvr && streamHost && !liveTvDirectBlacklist.has(streamHost)) {
                targetLiveUrl = st.url;
                transportMode = 'DIRECT-CORS';
            } else {
                targetLiveUrl = `${PROXY_BASE}/api/iptv/live.m3u8?url=${encodeURIComponent(st.url)}${uaQ}${refQ}`;
                transportMode = 'TV-PROXY';
            }

            if (epEl) epEl.textContent = `${ch.group || ch.source || 'Live TV'} • ${transportMode} (Fuente ${streamIdx + 1}/${ch.streams.length} • CH+/CH-)`;
            showToast(`📡 Sintonizando ${ch.name}...`);

            // Watchdog dinámico (12s) cancelado solo cuando video reproduce o llega FRAG_BUFFERED (nunca en MANIFEST_PARSED)
            const cancelWatchdog = () => {
                if (liveTvWatchdogTimer) { clearTimeout(liveTvWatchdogTimer); liveTvWatchdogTimer = null; }
            };
            liveTvWatchdogTimer = setTimeout(() => {
                if (liveTvActiveIndex === chIdx && video && video.readyState < 2) {
                    if (transportMode !== 'TV-PROXY') {
                        if (transportMode === 'DIRECT-CORS' && streamHost) liveTvDirectBlacklist.add(streamHost);
                        if (transportMode === 'M3-TURBO') liveTvMacTurboHost = null;
                        playLiveTvChannel(chIdx, streamIdx, true);
                    } else if (streamIdx + 1 < ch.streams.length) {
                        playLiveTvChannel(chIdx, streamIdx + 1, false);
                    }
                }
            }, 12000);

            video.onplaying = () => cancelWatchdog();

            const isAppleWebKit = video && !window.webOS && !navigator.userAgent.includes('Web0S') && video.canPlayType('application/vnd.apple.mpegurl');
            if (isAppleWebKit) {
                video.src = targetLiveUrl;
                video.play().catch(() => {});
            } else if (typeof Hls !== 'undefined' && Hls.isSupported()) {
                const isWebOS = !!(window.webOS || /Web0S/i.test(navigator.userAgent));
                let nextChannelPrewarmed = false;
                liveTvMediaRecoveryHistory = [];
                const isM3TranscodeLive = (transportMode === 'M3-TRANSCODE' || transportMode === 'M3-AUDIO-FIX');
                hlsPlayer = new Hls({
                    lowLatencyMode: false,
                    // S1+S4 Zero-Lag IPTV: techo 12MB en webOS + liveSync=2 en transcode para no perseguir borde vivo
                    liveSyncDurationCount: isM3TranscodeLive ? 2 : 3,
                    liveMaxLatencyDurationCount: isM3TranscodeLive ? 6 : 7,
                    maxBufferLength: isWebOS ? 12 : 18,
                    maxMaxBufferLength: isWebOS ? 20 : 28,
                    maxBufferSize: (isWebOS ? 12 : 18) * 1024 * 1024,
                    backBufferLength: isWebOS ? 4 : 6,
                    frontBufferFlushThreshold: isWebOS ? 20 : 30,
                    maxBufferHole: 1.5,
                    nudgeOffset: 0.25,
                    nudgeMaxRetry: 8,
                    highBufferWatchdogPeriod: 2,
                    forceKeyFrameOnDiscontinuity: true,
                    testBandwidth: false,
                    abrBandWidthFactor: 0.78,
                    abrBandWidthUpFactor: 0.52,
                    abrEwmaFastLive: 5.0,
                    abrEwmaSlowLive: 12.0,
                    abrEwmaDefaultEstimate: 2500000,
                    fragLoadingTimeOut: 14000,
                    fragLoadingMaxRetry: 3,
                    manifestLoadingTimeOut: 10000,
                    manifestLoadingMaxRetry: 2,
                    enableWorker: !!window._canUseHlsWorker
                });
                hlsPlayer.loadSource(targetLiveUrl);
                hlsPlayer.attachMedia(video);
                hlsPlayer.on(Hls.Events.MANIFEST_PARSED, () => {
                    video.play().catch(() => {});
                });
                hlsPlayer.on(Hls.Events.FRAG_BUFFERED, () => {
                    cancelWatchdog();
                    window._liveTvM3FailCount = 0;
                    // S4: Diferir pre-warm de CH+ a 8000ms (y eliminar CH-) para 0 contienda durante el arranque del canal
                    if (!nextChannelPrewarmed && liveTvMacTurboHost && !forceTranscode && !st.needsTranscode && transportMode === 'M3-TURBO' && liveTvCurrentChannels.length > 1) {
                        nextChannelPrewarmed = true;
                        const nextIdx = (chIdx + 1) % liveTvCurrentChannels.length;
                        const nextSt = liveTvCurrentChannels[nextIdx] && liveTvCurrentChannels[nextIdx].streams && liveTvCurrentChannels[nextIdx].streams[0];
                        if (nextSt && !nextSt.needsTranscode) {
                            liveTvNextPrewarmTimer = setTimeout(() => {
                                if (liveTvActiveIndex === chIdx) prewarmLiveTvChannel(nextIdx);
                            }, 8000);
                        }
                    }
                });
                hlsPlayer.on(Hls.Events.ERROR, (event, data) => {
                    if (!data) return;
                    if (!data.fatal) {
                        if (data.details === Hls.ErrorDetails.BUFFER_FULL_ERROR || data.details === Hls.ErrorDetails.BUFFER_APPEND_ERROR) {
                            if (typeof window.handleHlsNonFatalBufferError === 'function') {
                                window.handleHlsNonFatalBufferError(hlsPlayer, video, data, true);
                            }
                            return;
                        }
                        if (data.details === Hls.ErrorDetails.BUFFER_STALLED_ERROR) {
                            try {
                                if (video && video.buffered && video.buffered.length > 0) {
                                    const cur = video.currentTime || 0;
                                    for (let bi = 0; bi < video.buffered.length; bi++) {
                                        if (video.buffered.start(bi) > cur && video.buffered.start(bi) - cur < 4.0) {
                                            video.currentTime = video.buffered.start(bi) + 0.1;
                                            break;
                                        }
                                    }
                                }
                                if (video && video.paused) video.play().catch(() => {});
                            } catch (eSt) {}
                        }
                        return;
                    }
                    // Fatal error handling: fallback de transporte, recovery SSAI (Pluto TV), o espejo siguiente
                    cancelWatchdog();
                    if (data.type === Hls.ErrorTypes.NETWORK_ERROR && transportMode !== 'TV-PROXY') {
                        if (transportMode === 'DIRECT-CORS' && streamHost) liveTvDirectBlacklist.add(streamHost);
                        if (transportMode === 'M3-TURBO') {
                            window._liveTvM3FailCount = (window._liveTvM3FailCount || 0) + 1;
                            if (window._liveTvM3FailCount >= 2) liveTvMacTurboHost = null;
                        }
                        playLiveTvChannel(chIdx, streamIdx, true);
                        return;
                    }
                    if (data.type === Hls.ErrorTypes.MEDIA_ERROR && hlsPlayer) {
                        // Si el canal tiene códec incompatible con Chrome 68 (mpeg2/mp2/ac3) y Mac M3 está activo, auto-escalar a M3-TRANSCODE
                        if (liveTvMacTurboHost && !forceTranscode && transportMode !== 'M3-TRANSCODE') {
                            showToast(`⚡ Adaptando códec en Mac M3 para ${ch.name}...`);
                            playLiveTvChannel(chIdx, streamIdx, false, true);
                            return;
                        }
                        const now = Date.now();
                        liveTvMediaRecoveryHistory = liveTvMediaRecoveryHistory.filter(ts => now - ts < 30000);
                        if (liveTvMediaRecoveryHistory.length < 2) {
                            liveTvMediaRecoveryHistory.push(now);
                            try {
                                if (liveTvMediaRecoveryHistory.length === 2) hlsPlayer.swapAudioCodec();
                                hlsPlayer.recoverMediaError();
                                return;
                            } catch (eRec) {}
                        }
                    }
                    if (streamIdx + 1 < ch.streams.length) {
                        playLiveTvChannel(chIdx, streamIdx + 1, false);
                    } else if (data.type === Hls.ErrorTypes.NETWORK_ERROR && hlsPlayer) {
                        try { hlsPlayer.startLoad(); } catch (e) {}
                    } else {
                        showToast(`⚠️ Canal fuera de línea: ${ch.name}`);
                    }
                });
            } else {
                video.src = targetLiveUrl;
                video.play().catch(() => {});
            }
        }

        function zapLiveTvChannel(delta) {
            if (liveTvActiveIndex < 0 || !liveTvCurrentChannels || liveTvCurrentChannels.length < 2) return;
            const nextIdx = (liveTvActiveIndex + delta + liveTvCurrentChannels.length) % liveTvCurrentChannels.length;
            playLiveTvChannel(nextIdx, 0);
        }

        // Atajos de Zapping con control remoto LG (CH+ = 427 / PageUp = 33, CH- = 428 / PageDown = 34)
        document.addEventListener('keydown', (e) => {
            const modal = document.getElementById('playerModal');
            if (!modal || !modal.classList.contains('active') || liveTvActiveIndex < 0) return;
            if (e.keyCode === 427 || e.key === 'PageUp') {
                e.preventDefault();
                zapLiveTvChannel(1);
            } else if (e.keyCode === 428 || e.key === 'PageDown') {
                e.preventDefault();
                zapLiveTvChannel(-1);
            }
        });

        async function loadMoviesView(forceRefresh = false) {
            if (moviesLoaded && !forceRefresh) return;
            moviesLoaded = true;

            if (currentSpanishOnlyFilter) {
                fetchAndRenderTmdbRow('/api/tmdb/discover/movie?with_original_language=es&sort_by=popularity.desc', 'trackMoviesTrending', 'movie');
                fetchAndRenderTmdbRow('/api/tmdb/discover/movie?with_original_language=es&sort_by=vote_average.desc&vote_count.gte=50', 'trackMoviesTop', 'movie');
                fetchAndRenderTmdbRow('/api/tmdb/discover/movie?with_original_language=es&with_genres=28&sort_by=popularity.desc', 'trackMoviesAction', 'movie');
                fetchAndRenderTmdbRow('/api/tmdb/discover/movie?with_original_language=es&with_genres=878&sort_by=popularity.desc', 'trackMoviesScifi', 'movie');
                fetchAndRenderTmdbRow('/api/tmdb/discover/movie?with_original_language=es&primary_release_date.gte=2024-01-01&sort_by=popularity.desc', 'trackMoviesCartelera', 'movie');
                fetchAndRenderTmdbRow('/api/tmdb/discover/movie?with_original_language=es&with_genres=27&sort_by=popularity.desc', 'trackMoviesHorror', 'movie');
                fetchAndRenderTmdbRow('/api/tmdb/discover/movie?with_original_language=es&with_genres=53&sort_by=popularity.desc', 'trackMoviesThriller', 'movie');
                fetchAndRenderTmdbRow('/api/tmdb/discover/movie?with_original_language=es&with_genres=16&sort_by=popularity.desc', 'trackMoviesAnimation', 'movie');
                fetchAndRenderTmdbRow('/api/tmdb/discover/movie?with_original_language=es&with_genres=35&sort_by=popularity.desc', 'trackMoviesComedy', 'movie');
            } else {
                fetchAndRenderTmdbRow('/api/tmdb/trending/movie/day', 'trackMoviesTrending', 'movie');
                fetchAndRenderTmdbRow('/api/tmdb/movie/top_rated', 'trackMoviesTop', 'movie');
                fetchAndRenderTmdbRow('/api/tmdb/discover/movie?with_genres=28', 'trackMoviesAction', 'movie');
                fetchAndRenderTmdbRow('/api/tmdb/discover/movie?with_genres=878', 'trackMoviesScifi', 'movie');
                fetchAndRenderTmdbRow('/api/tmdb/movie/now_playing', 'trackMoviesCartelera', 'movie');
                fetchAndRenderTmdbRow('/api/tmdb/discover/movie?with_genres=27', 'trackMoviesHorror', 'movie');
                fetchAndRenderTmdbRow('/api/tmdb/discover/movie?with_genres=53', 'trackMoviesThriller', 'movie');
                fetchAndRenderTmdbRow('/api/tmdb/discover/movie?with_genres=16', 'trackMoviesAnimation', 'movie');
                fetchAndRenderTmdbRow('/api/tmdb/discover/movie?with_genres=35', 'trackMoviesComedy', 'movie');
            }
        }

        async function loadSeriesView(forceRefresh = false) {
            if (seriesLoaded && !forceRefresh) return;
            seriesLoaded = true;

            if (currentSpanishOnlyFilter) {
                fetchAndRenderTmdbRow('/api/tmdb/discover/tv?with_original_language=es&sort_by=popularity.desc', 'trackSeriesTrending', 'tv');
                fetchAndRenderTmdbRow('/api/tmdb/discover/tv?with_original_language=es&sort_by=vote_count.desc', 'trackSeriesPopular', 'tv');
                fetchAndRenderTmdbRow('/api/tmdb/discover/tv?with_original_language=es&sort_by=vote_average.desc&vote_count.gte=30', 'trackSeriesTop', 'tv');
                fetchAndRenderTmdbRow('/api/tmdb/discover/tv?with_original_language=es&air_date.gte=2024-01-01&sort_by=popularity.desc', 'trackSeriesOnAir', 'tv');
                fetchAndRenderTmdbRow('/api/tmdb/discover/tv?with_original_language=es&with_genres=18&sort_by=popularity.desc', 'trackSeriesDrama', 'tv');
            } else {
                fetchAndRenderTmdbRow('/api/tmdb/trending/tv/day', 'trackSeriesTrending', 'tv');
                fetchAndRenderTmdbRow('/api/tmdb/tv/popular', 'trackSeriesPopular', 'tv');
                fetchAndRenderTmdbRow('/api/tmdb/tv/top_rated', 'trackSeriesTop', 'tv');
                fetchAndRenderTmdbRow('/api/tmdb/tv/on_the_air', 'trackSeriesOnAir', 'tv');
                fetchAndRenderTmdbRow('/api/tmdb/discover/tv?with_genres=18', 'trackSeriesDrama', 'tv');
            }
        }

