        // ========================================================
        // AUTORREPRODUCCIÓN INTELIGENTE DE EPISODIOS (APPLE TV HIG)
        // ========================================================
        let autoPlayNextEnabled = localStorage.getItem('soberano_autoplay_next') !== 'false';
        let nextEpCountdownTimer = null;
        let nextEpCountdownSeconds = 5;
        let nextEpAutoTriggered = false;
        let nextEpCancelledForThisEpisode = false;
        let nextEpPrewarmedForCurrent = false;

        function getEffectiveVideoDuration() {
            if (video) {
                if (video.duration && isFinite(video.duration) && video.duration > 0) {
                    return video.duration;
                }
                if (video.seekable && video.seekable.length > 0) {
                    const end = video.seekable.end(video.seekable.length - 1);
                    if (isFinite(end) && end > 0) return end;
                }
            }
            if (hlsPlayer && hlsPlayer.levels && hlsPlayer.currentLevel >= 0 && hlsPlayer.levels[hlsPlayer.currentLevel] && hlsPlayer.levels[hlsPlayer.currentLevel].details) {
                const hlsDur = hlsPlayer.levels[hlsPlayer.currentLevel].details.totalduration;
                if (isFinite(hlsDur) && hlsDur > 0) return hlsDur;
            }
            return 0;
        }

        function toggleAutoPlayNext() {
            autoPlayNextEnabled = !autoPlayNextEnabled;
            localStorage.setItem('soberano_autoplay_next', autoPlayNextEnabled ? 'true' : 'false');
            updateAutoPlayButtonUI();
            showToast(autoPlayNextEnabled ? '⚡ Auto-reproducir siguiente episodio: ACTIVADO' : '⏸️ Auto-reproducir siguiente episodio: DESACTIVADO');
        }

        function updateAutoPlayButtonUI() {
            const btn = document.getElementById('btnAutoPlayNext');
            const txt = document.getElementById('autoPlayText');
            const icon = document.getElementById('autoPlayIcon');
            if (!btn || !txt) return;
            if (autoPlayNextEnabled) {
                btn.classList.add('btn-autoplay-active');
                txt.textContent = 'Auto';
                if (icon) icon.style.color = '#30d158';
            } else {
                btn.classList.remove('btn-autoplay-active');
                txt.textContent = 'Auto Off';
                if (icon) icon.style.color = '#888888';
            }
        }

        function isCurrentPlaybackSeries() {
            if (activeAnime) return true;
            if (currentTmdbPlaying) {
                if (currentTmdbPlaying.season) return true;
                const item = currentTmdbPlaying.item;
                if (item && (item.media_type === 'tv' || item.type === 'tv' || item.first_air_date)) return true;
            }
            return false;
        }

        function updatePlayerSeriesControlsVisibility() {
            const isSeries = isCurrentPlaybackSeries();
            document.querySelectorAll('.series-only-ctrl').forEach(el => {
                el.style.display = isSeries ? 'inline-flex' : 'none';
            });
            updateAutoPlayButtonUI();
        }

        function getNextEpisodeInfo() {
            if (activeAnime && activeEpisode) {
                const curNum = activeEpisode.episode || 1;
                const targetEpNum = curNum + 1;
                const eps = activeAnime.episodes || [];
                if (eps.length > 0 && !eps.some(e => e.episode === targetEpNum)) {
                    return null; // Último episodio alcanzado
                }
                const seriesTitle = activeAnime.title || activeAnime.name || 'Anime';
                return { seriesTitle, nextEpNum: targetEpNum, epTitle: `Episodio ${targetEpNum}` };
            }
            if (currentTmdbPlaying && currentTmdbPlaying.item) {
                const cItem = currentTmdbPlaying.item;
                const isTv = currentTmdbPlaying.season || cItem.media_type === 'tv' || cItem.first_air_date;
                if (isTv) {
                    const curSeason = currentTmdbPlaying.season || 1;
                    const nextEpNum = (currentTmdbPlaying.episode || 1) + 1;
                    const seriesTitle = cItem.name || cItem.title || 'Serie';
                    return { seriesTitle, nextEpNum, epTitle: `T${curSeason} • Episodio ${nextEpNum}` };
                }
            }
            return null;
        }

        function startNextEpisodeCountdown(seconds = 5) {
            if (nextEpCountdownTimer) return;
            if (!autoPlayNextEnabled || !isCurrentPlaybackSeries() || nextEpAutoTriggered || nextEpCancelledForThisEpisode) return;

            const nextInfo = getNextEpisodeInfo();
            if (!nextInfo) return;

            const card = document.getElementById('nextEpCard');
            const seriesEl = document.getElementById('nextEpCardSeries');
            const titleEl = document.getElementById('nextEpCardTitle');
            const secDisp = document.getElementById('nextEpSecDisplay');
            const fill = document.getElementById('nextEpProgressFill');

            if (!card) return;

            if (seriesEl) seriesEl.textContent = nextInfo.seriesTitle || 'Serie';
            if (titleEl) titleEl.textContent = nextInfo.epTitle || `Episodio ${nextInfo.nextEpNum}`;
            const initSec = Math.max(1, Math.round(seconds));
            if (secDisp) secDisp.textContent = String(initSec);
            if (fill) fill.style.width = '0%';

            card.style.display = 'block';

            const btnNow = document.getElementById('btnNextNow');
            if (btnNow && typeof SpatialNav !== 'undefined') {
                SpatialNav.focusElement(btnNow);
            }

            const startTime = Date.now();
            const totalDuration = initSec * 1000;

            nextEpCountdownTimer = setInterval(() => {
                const elapsed = Date.now() - startTime;
                const remaining = Math.max(0, totalDuration - elapsed);
                const remSec = Math.ceil(remaining / 1000);

                if (secDisp) secDisp.textContent = String(remSec);
                if (fill) fill.style.width = `${((totalDuration - remaining) / totalDuration) * 100}%`;

                if (remaining <= 0) {
                    cancelNextEpisodeCountdown();
                    triggerNextEpisodeNow();
                }
            }, 100);
        }

        function cancelNextEpisodeCountdown(userCancelled = false) {
            if (nextEpCountdownTimer) {
                clearInterval(nextEpCountdownTimer);
                nextEpCountdownTimer = null;
            }
            if (userCancelled) {
                nextEpCancelledForThisEpisode = true;
            }
            const card = document.getElementById('nextEpCard');
            if (card) card.style.display = 'none';
        }

        function triggerNextEpisodeNow() {
            if (nextEpAutoTriggered) return;
            nextEpAutoTriggered = true;
            cancelNextEpisodeCountdown();
            playAdjacentEpisode(1);
        }

        async function autoPlayNextTorrentEpisode(item, season, episode) {
            showToast(`⚡ Conectando al enjambre para T${season} • Episodio ${episode}...`);
            try {
                const id = item.id || item.tmdb_id;
                const resp = await fetch(`${PROXY_BASE}/api/soberano/streams?id=${encodeURIComponent(id)}&type=tv&s=${season}&e=${episode}`);
                const data = await resp.json();
                const streams = (data && Array.isArray(data.streams)) ? data.streams : [];
                if (streams.length > 0) {
                    activeSoberanoItem = { ...item, mediaType: 'tv' };
                    activeSoberanoStreams = streams;
                    currentSoberanoSeason = season;
                    currentSoberanoEpisode = episode;
                    let bestIdx = 0;
                    const match1080 = streams.findIndex(s => (s.quality || '').includes('1080') && (s.seeds || 0) > 2);
                    if (match1080 !== -1) bestIdx = match1080;

                    showToast(`🍿 Auto-reproduciendo T${season} • Episodio ${episode} (${streams[bestIdx].quality} • ${streams[bestIdx].seeds} seeds)`);
                    playSoberanoTorrent(bestIdx);
                } else {
                    showToast(`⚠️ No se encontraron torrents automáticos para T${season} • E${episode}. Abriendo selector...`);
                    openSoberanoSwarmModal(item, 'tv', season, episode);
                }
            } catch (err) {
                console.warn('Error en auto-play de torrent:', err);
                openSoberanoSwarmModal(item, 'tv', season, episode);
            }
        }

        // Navegación de Episodios Estilo Apple TV (Siguiente / Anterior)
        function playAdjacentEpisode(offset) {
            cancelNextEpisodeCountdown();
            if (!activeAnime && currentTmdbPlaying && currentTmdbPlaying.item) {
                const cItem = currentTmdbPlaying.item;
                const isTv = currentTmdbPlaying.season || cItem.media_type === 'tv' || cItem.first_air_date;
                if (isTv) {
                    const nextEpNum = (currentTmdbPlaying.episode || 1) + offset;
                    if (nextEpNum >= 1) {
                        const curSeason = currentTmdbPlaying.season || 1;
                        currentTmdbPlaying.episode = nextEpNum;
                        if (currentTmdbPlaying.server === 'torrent_p2p') {
                            currentSoberanoSeason = curSeason;
                            currentSoberanoEpisode = nextEpNum;
                            showToast(`${offset > 0 ? 'Siguiente' : 'Anterior'}: T${curSeason} • Episodio ${nextEpNum}`);
                            if (offset > 0) {
                                autoPlayNextTorrentEpisode(cItem, curSeason, nextEpNum);
                            } else {
                                openSoberanoSwarmModal(cItem, 'tv', curSeason, nextEpNum);
                            }
                        } else if (typeof launchTmdbPlayback === 'function') {
                            showToast(`${offset > 0 ? 'Siguiente' : 'Anterior'}: T${curSeason} • Episodio ${nextEpNum}`);
                            launchTmdbPlayback(cItem, curSeason, nextEpNum, 'direct_native');
                        }
                    } else {
                        showToast('Ya estás en el primer episodio');
                    }
                }
                return;
            }
            if (!activeAnime || !activeEpisode) return;
            let currentEpNum = activeEpisode.episode;
            let targetEpNum = currentEpNum + offset;

            // 1. Si la serie tiene lista local de episodios en temporadas
            if (activeAnime.seasons && activeAnime.seasons.length > 0) {
                let allEps = [];
                activeAnime.seasons.forEach(s => allEps.push(...(s.episodes || [])));
                let nextEp = allEps.find(ep => ep.episode === targetEpNum);
                if (nextEp) {
                    showToast(`${offset > 0 ? 'Siguiente' : 'Anterior'}: Episodio ${targetEpNum}`);
                    launchEpisodePlayback(activeAnime, nextEp);
                    return;
                }
            }

            // 2. Si es una serie scrapeada online (catálogo global)
            if (activeAnime.slug) {
                let maxEp = activeAnime.episodes_count || 200;
                if (targetEpNum >= 1 && targetEpNum <= maxEp) {
                    const epObj = {
                        episode: targetEpNum,
                        title: `Episodio ${targetEpNum}`,
                        duration_sec: 1440,
                        servers: [{ url: `https://jkanime.net/${activeAnime.slug}/${targetEpNum}/`, type: "scrape" }]
                    };
                    showToast(`${offset > 0 ? 'Siguiente' : 'Anterior'}: Episodio ${targetEpNum}`);
                    launchEpisodePlayback(activeAnime, epObj);
                    return;
                }
            }

            showToast(offset > 0 ? 'Has llegado al último episodio emitido' : 'Ya estás en el primer episodio');
        }

        function openEpisodesFromPlayer() {
            FocusManager.push(document.getElementById('btnListEps') || document.getElementById('btnPlayPause'));
            const overlay = document.getElementById('sheetOverlay');
            if (overlay) overlay.classList.add('above-player');
            if (currentTmdbPlaying && currentTmdbPlaying.item) {
                const targetItem = { ...currentTmdbPlaying.item };
                if (!targetItem.id && currentTmdbPlaying.item.tmdb_id) targetItem.id = currentTmdbPlaying.item.tmdb_id;
                openTmdbDetailsSheet(targetItem, currentTmdbPlaying.item.media_type || 'tv');
            } else if (activeAnime) {
                openDetailsSheet(activeAnime);
            }
        }

        function closePlayer() {
            window._playingTorrentInFlight = false;
            nextEpAutoTriggered = false;
            nextEpCancelledForThisEpisode = false;
            if (typeof liveTvWatchdogTimer !== 'undefined' && liveTvWatchdogTimer) {
                clearTimeout(liveTvWatchdogTimer);
                liveTvWatchdogTimer = null;
            }
            if (typeof liveTvActiveIndex !== 'undefined') liveTvActiveIndex = -1;
            const viewLiveEl = document.getElementById('viewLiveTv');
            if (viewLiveEl) viewLiveEl.style.visibility = 'visible';
            if (typeof stopSoberanoStallWatchdog === 'function') stopSoberanoStallWatchdog();
            cancelNextEpisodeCountdown();
            stopAlignmentPolling();
            if (window._growingSubPollTimer) {
                clearInterval(window._growingSubPollTimer);
                window._growingSubPollTimer = null;
            }
            window._activeSubIsEmbeddedMkv = false;
            currentCustomSub = null;
            currentTmdbPlaying = null;
            activeAnime = null;
            activeEpisode = null;
            resetMediaHardware();
            currentSubCues = [];
            const subOverlay = document.getElementById('soberanoSubOverlay');
            if (subOverlay) {
                subOverlay.style.display = 'none';
                subOverlay.style.visibility = 'hidden';
                subOverlay.removeAttribute('data-active-text');
            }
            _lastSubCueText = '';
            _subCueCursor = 0;
            _lastSavedHistorySec = -15;
            const hardsubMask = document.getElementById('soberanoHardsubMask');
            if (hardsubMask) hardsubMask.classList.remove('active');
            const audioWrap = document.getElementById('audioLangDropdownWrap');
            if (audioWrap) audioWrap.style.display = 'none';
            const audioMenu = document.getElementById('audioLangMenu');
            if (audioMenu) audioMenu.classList.remove('open');
            clearInterval(statsInterval);
            document.getElementById('playerModal').classList.remove('active');
            document.body.classList.remove('player-active');
            if (typeof window._prePlayerScrollY === 'number') {
                try { window.scrollTo(0, window._prePlayerScrollY); } catch (eSc) {}
            }
            if (window._continueRowDirty) {
                window._continueRowDirty = false;
                try { renderContinueWatchingRow(); } catch (eCw) {}
            }
            FocusManager.popAndRestore();
        }

        // [Zero-Lag] Sincronizar automáticamente body.player-active en TODOS los entrypoints de #playerModal
        (function initPlayerPerfModeObserver() {
            function attachObserver() {
                var pm = document.getElementById('playerModal');
                if (!pm || typeof MutationObserver === 'undefined') return;
                var mo = new MutationObserver(function () {
                    var active = pm.classList.contains('active');
                    if (active && !document.body.classList.contains('player-active')) {
                        window._prePlayerScrollY = window.scrollY || window.pageYOffset || 0;
                        document.body.classList.add('player-active');
                    } else if (!active && document.body.classList.contains('player-active')) {
                        document.body.classList.remove('player-active');
                    }
                });
                mo.observe(pm, { attributes: true, attributeFilter: ['class'] });
            }
            if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', attachObserver);
            else attachObserver();
        })();

        // Polling sutil de Telemetría RAM (/stats) — Zero-Lag: skip si OSD está oculto + null-guards
        function startStatsPolling() {
            clearInterval(statsInterval);
            statsInterval = setInterval(async () => {
                try {
                    const osd = document.getElementById('playerOSD');
                    const ramEl = document.getElementById('ramTextValue');
                    const ramFill = document.getElementById('ramScrubberFill');
                    if (osd && !osd.classList.contains('hidden') && (ramEl || ramFill)) {
                        const resp = await fetch('/stats');
                        const data = await resp.json();
                        const mb = data.buffered_mb || 0;
                        if (ramEl) ramEl.textContent = `RAM: ${mb} MB`;
                        const ramPct = data.buffer_pct || 0;
                        if (ramFill) ramFill.style.transform = `scaleX(${(Math.min(100, ramPct) / 100).toFixed(4)})`;
                    }
                } catch(e) {}

                // AutoPlay Heartbeat Guard: Solo para streams VOD terminados con duración real comprobada
                if (video && autoPlayNextEnabled && isCurrentPlaybackSeries() && !nextEpAutoTriggered && !nextEpCancelledForThisEpisode) {
                    const isGrowing = typeof isGrowingLiveStream === 'function' ? isGrowingLiveStream() : false;
                    if (!isGrowing) {
                        const cur = video.currentTime || 0;
                        const dur = getEffectiveVideoDuration();
                        if (dur >= 600 && cur >= 480) {
                            const rem = dur - cur;
                            if (rem <= 2.0 && !video.paused) {
                                console.log(`[AUTOPLAY HEARTBEAT] Video VOD finalizado (rem=${rem.toFixed(1)}s). Avanzando al siguiente episodio...`);
                                triggerNextEpisodeNow();
                            }
                        }
                    }
                }
            }, 1000);
        }

        // Auto-hide de Controles OSD en inactividad (Apple TV Style)
        function handlePlayerUserActivity() {
            const osd = document.getElementById('playerOSD');
            if (!osd) return;
            osd.classList.remove('hidden');
            if (video && typeof getEffectiveVideoDuration === 'function') {
                updateScrubberUi(video.currentTime || 0, getEffectiveVideoDuration(), true);
            }
            clearTimeout(activityTimeout);
            activityTimeout = setTimeout(() => {
                const isPlayer = document.getElementById('playerModal').classList.contains('active');
                if (isPlayer && !video.paused) {
                    osd.classList.add('hidden');
                    // Retirar el foco activo para no dejar una caja de selección flotando
                    if (document.activeElement && document.activeElement.closest('#playerModal')) {
                        document.activeElement.blur();
                    }
                }
            }, 3000);
        }

        function resetPlayerControls() {
            var _pf = document.getElementById('playScrubberFill');
            if (_pf) _pf.style.transform = 'scaleX(0)';
            var _rf = document.getElementById('ramScrubberFill');
            if (_rf) _rf.style.transform = 'scaleX(0)';
            var _tr = document.getElementById('scrubberThumbRail');
            if (_tr) _tr.style.transform = 'translate3d(0%, 0, 0)';
            document.getElementById('timeDisplay').textContent = '0:00 / 0:00';
            document.getElementById('playerOSD').classList.remove('hidden');
        }

