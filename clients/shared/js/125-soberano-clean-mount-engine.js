        // =====================================================================
        // SOBERANO CLEAN MOUNT ENGINE (Consenso Gemini 4 Argon • Paso a Paso)
        // Evita SecurityError en WebKit/iPadOS (localStorage / indexedDB para Dune)
        // =====================================================================
        let tmdbSandboxActive = false; // Por defecto Sandbox OFF para compatibilidad total con Dune

        function mountMovieEmbed(embedUrl, useSandbox = false) {
            console.warn('[SOBERANO] Montaje de iframe cancelado. Modo ad-free estricto activo.');
            return null;
        }

        function toggleTmdbSandbox() {
            showToast('⚡ Reproductor Nativo AVPlayer (0 Anuncios)');
        }

        let tmdbDirectStreamUrl = null;

                function scoreTmdbSourceClient(s, originalLang) {
            originalLang = (originalLang || 'en').toLowerCase();
            const server = (s.server || '').toLowerCase();
            const quality = (s.quality || '').toLowerCase();
            const label = `${server} ${quality}`;

            // REGLA DE ORO LINGÜÍSTICA:
            // Descartar/penalizar severamente doblajes indios (Hindi, Telugu, Tamil, etc.) si la obra no es india
            const indicLangs = ['hindi', 'telugu', 'tamil', 'malayalam', 'kannada', 'bengali', 'marathi', 'punjabi', 'urdu'];
            const isIndic = indicLangs.some(w => label.includes(w));
            if (isIndic && !['hi', 'te', 'ta', 'ml', 'kn', 'bn', 'mr', 'pa', 'ur'].includes(originalLang)) {
                return -1000;
            }

            let score = 0;
            // 1. Audio doblado en Español (prioridad máxima si existe)
            const hasSpanishAudio = ['spanish', 'español', 'castellano', 'latino', 'es-es', 'es-mx'].some(w => label.includes(w));
            if (hasSpanishAudio) {
                score += currentSpanishOnlyFilter ? 5000 : 500;
            } else if (currentSpanishOnlyFilter) {
                score -= 1000;
            }
            // 2. Audio en su idioma original (Inglés / VO / Original)
            if (['english', 'inglés', 'eng', 'original', 'org', 'vo'].some(w => label.includes(w))) {
                score += 300;
            } else if (!isIndic) {
                score += 200; // Servidores limpios globales (PrimeVids, FastCloud, Titan, etc.)
            }

            if (label.includes('1080') || quality.includes('1080')) score += 50;
            else if (label.includes('720') || quality.includes('720')) score += 20;

            if (s.type === 'mp4') score += 15;
            return score;
        }

        async function launchTmdbPlayback(item, season = null, episode = null, server = 'direct_native', customSub = null) {
            nextEpAutoTriggered = false;
            nextEpCancelledForThisEpisode = false;
            cancelNextEpisodeCountdown();
            activeAnime = null;
            activeEpisode = null;
            currentTmdbPlaying = { item, season, episode, server };
            currentSubCues = [];
            const wantSubs = shouldAutoEnableSubtitles();
            subtitlesEnabled = wantSubs;
            updateSubButtonsUI(wantSubs ? 'loading' : 'off');
            updatePlayerSeriesControlsVisibility();
            const type = item.media_type || (season ? 'tv' : (item.title ? 'movie' : 'tv'));
            const s = season || 1;
            const e = episode || 1;

            tmdbDirectStreamUrl = null;
            currentFallbackUrl = null;
            currentSubAligned = false;
            tmdbAligning = false;
            alignPollKey = null;
            clearTimeout(alignPollTimer);

            // PURGA DE SEGURIDAD ESTRICTA: Erradicar colas residuales de animes anteriores
            resetMediaHardware();
            directServersQueue = [];
            currentServerIndex = 0;

            if (customSub) {
                currentCustomSub = customSub;
            } else {
                currentCustomSub = null;
            }

            const modal = document.getElementById('playerModal');
            const title = item.title || item.name || 'Sin título';
            const epLabel = season ? `T${season} : E${episode}` : 'Película Completa';
            
            document.getElementById('playerSeriesTitle').textContent = title;
            document.getElementById('playerEpTitle').textContent = `${epLabel} • Conectando Stream...`;
            modal.classList.add('active');
            setTimeout(() => {
                const btnPlay = document.getElementById('btnPlayPause');
                if (btnPlay && typeof SpatialNav !== 'undefined') SpatialNav.focusElement(btnPlay);
            }, 100);
            startStatsPolling();
            if (window._growingSubPollTimer) {
                clearInterval(window._growingSubPollTimer);
                window._growingSubPollTimer = null;
            }

            // Actualizar botones de servidor en el reproductor
            document.querySelectorAll('.player-server-pills .server-pill-btn').forEach(btn => {
                btn.classList.remove('active');
                if (btn.getAttribute('data-srv') === server) btn.classList.add('active');
            });

            recordTmdbHistory(item, type, season, episode);

            let resolvedDataObj = null;
            try {
                showToast('⚡ Conectando stream nativo en RAM (0 Anuncios)...');
                availableSpanishSubs = [];
                currentSpanishSubIndex = 0;
                if (PROXY_BASE) {
                    const qTitle = encodeURIComponent(item.title || item.name || '');
                    const qOrigTitle = encodeURIComponent(item.original_title || item.original_name || '');
                    const esParam = currentSpanishOnlyFilter ? '&spanish_only=1' : '';
                    const resResp = await fetch(`${PROXY_BASE}/api/resolve_tmdb?id=${item.id}&type=${type}&s=${s}&e=${e}&orig_lang=${encodeURIComponent(item.original_language || 'en')}&title=${qTitle}&orig_title=${qOrigTitle}${esParam}`);
                    if (resResp.ok) {
                        const resData = await resResp.json();
                        resolvedDataObj = resData;
                        if (resData.status === 'cinema_exclusive') {
                            showToast('🎬 ' + (resData.message || 'Película exclusiva de cines. No disponible en digital aún.'));
                            alert('🎬 Exclusiva en Cines:\n\n' + resData.message);
                            closePlayer();
                            return;
                        }
                        if (resData.status === 'ok' && resData.direct_stream_url) {
                            tmdbDirectStreamUrl = resData.direct_stream_url;
                            if (resData.servers && resData.servers.length > 0) {
                                let srvList = resData.servers.slice();
                                if (currentSpanishOnlyFilter) {
                                    const spanishOnlySrvs = srvList.filter(s => s.audio_es);
                                    if (spanishOnlySrvs.length > 0) {
                                        srvList = spanishOnlySrvs;
                                    }
                                }
                                directServersQueue = srvList;
                            } else {
                                directServersQueue = [{
                                    name: resData.server || 'Stream Nativo HD',
                                    url: resData.direct_stream_url,
                                    quality: resData.quality || '1080p',
                                    is_sub: resData.is_sub,
                                    audio_es: resData.audio_es
                                }];
                            }
                            currentServerIndex = 0;
                            if (resData.subtitles) {
                                const seenClientUrls = new Set();
                                availableSpanishSubs = resData.subtitles.filter(sub => {
                                    const code = ((sub.lang || '') + ' ' + (sub.language || '') + ' ' + (sub.label || '')).toLowerCase();
                                    const isEs = /(?:^|[^a-z])(?:spa|spl|spn|es(?:-[a-z0-9]+)?|espa[ñn]ol|spanish|castellano|latino)(?:$|[^a-z])/i.test(code);
                                    const key = sub.raw_url || sub.url;
                                    if (!isEs || !key || seenClientUrls.has(key)) return false;
                                    seenClientUrls.add(key);
                                    return true;
                                });
                            }
                            if (resData.sub_es && !currentCustomSub) {
                                currentCustomSub = resData.sub_es;
                            }
                            currentSubAligned = !!resData.aligned;
                            tmdbAligning = !!resData.aligning && !resData.aligned;
                        }
                    }
                }
                
                // Fallback directo a la API cloud en caso de respuesta vacía
                if (!tmdbDirectStreamUrl) {
                    let targetTmdbId = item.tmdb_id || item.id;
                    const framexRaw = `https://api.framextv.tech/api/stream?type=${type}&id=${targetTmdbId}${type === 'tv' ? `&season=${s}&episode=${e}` : ''}`;
                    const tmCtrl = new AbortController();
                    const tmTimer = setTimeout(() => tmCtrl.abort(), 6000);
                    const fResp = await fetch(framexRaw, { signal: tmCtrl.signal });
                    clearTimeout(tmTimer);
                    if (fResp.ok) {
                        const fData = await fResp.json();
                        if (fData.success && fData.sources && fData.sources.length > 0) {
                            const origL = (item.original_language || 'en').toLowerCase();
                            const sortedSources = fData.sources.slice().sort((a, b) => scoreTmdbSourceClient(b, origL) - scoreTmdbSourceClient(a, origL));
                            const bestSource = sortedSources[0];
                            tmdbDirectStreamUrl = bestSource.url;
                            console.log('[SOBERANO CLIENT] Fuente seleccionada con curaduría de audio:', bestSource.server, bestSource.quality);
                            const esSubs = (fData.subtitles || []).filter(sub => {
                                const l = ((sub.lang || '') + ' ' + (sub.language || '') + ' ' + (sub.label || '')).toLowerCase();
                                return l.includes('es') || l.includes('spa') || l.includes('spl') || l.includes('spn') || l.includes('castellano') || l.includes('español') || l.includes('spanish');
                            });
                            if (esSubs.length > 0) {
                                availableSpanishSubs = esSubs;
                                if (!currentCustomSub) currentCustomSub = esSubs[0].url;
                            }
                        }
                    }
                }
            } catch(err) {
                console.warn('[RESOLVE-TMDB] Error consultando stream directo:', err);
            }

            // MODO NATIVO 0 ANUNCIOS: 100% AVPlayer
            if (tmdbDirectStreamUrl) {
                document.getElementById('playerEpTitle').textContent = `${epLabel} • Subtítulos en Español`;
                serverMode = 'native';
                const srvTextEl = document.getElementById('serverModeText');
                if (srvTextEl) srvTextEl.textContent = 'STREAM NATIVO (0 ANUNCIOS)';

                if (fallbackIframe) {
                    fallbackIframe.style.display = 'none';
                    fallbackIframe.src = 'about:blank';
                }

                // SOBERANO SUBTITLES ENGINE:
                // Si el stream no tiene audio español doblado (!audio_es), o el usuario tiene activa la preferencia de subtítulos,
                // activar y anclar subtítulos en español automáticamente (priorizando subtítulo oficial embebido en el MKV).
                const firstSrv = (directServersQueue && directServersQueue[0]) ? directServersQueue[0] : null;
                const mHashUrl = tmdbDirectStreamUrl.match(/[?&]hash=([a-f0-9]{40})/i) || tmdbDirectStreamUrl.match(/\/hls\/([a-f0-9]{40})\//i);
                if (mHashUrl && mHashUrl[1] && currentTmdbPlaying) {
                    currentTmdbPlaying.hash = mHashUrl[1].toLowerCase();
                }
                const isCuevanaHardsub = !!(firstSrv && /cuevana3c/i.test(firstSrv.name || '') && firstSrv.is_sub);
                const hasSpanishAudio = !!(firstSrv && firstSrv.audio_es);
                const effectiveWantSubs = (!hasSpanishAudio && !isCuevanaHardsub) && (wantSubs || !!(firstSrv && !firstSrv.audio_es));

                if (window._growingSubPollTimer) {
                    clearInterval(window._growingSubPollTimer);
                    window._growingSubPollTimer = null;
                }
                Array.from(video.querySelectorAll('track')).forEach(t => t.remove());
                currentSubCues = [];
                subtitlesEnabled = effectiveWantSubs;
                
                // Recuperar ajuste manual guardado
                let savedOffset = 0.0;
                try {
                    const sv = parseFloat(localStorage.getItem((currentSubAligned ? 'sub_offset_al_tmdb_' : 'sub_offset_tmdb_') + item.id));
                    if (!isNaN(sv)) savedOffset = sv;
                } catch(e) {}
                currentSubSyncOffset = savedOffset;
                const badge = document.getElementById('subSyncBadge');
                if (badge) badge.textContent = (currentSubSyncOffset >= 0 ? '+' : '') + currentSubSyncOffset.toFixed(1) + 's';

                const subOverlayEl = document.getElementById('soberanoSubOverlay');
                if (subOverlayEl && !effectiveWantSubs) {
                    subOverlayEl.style.display = 'none';
                    subOverlayEl.removeAttribute('data-active-text');
                    subOverlayEl.innerHTML = '';
                }
                updateSubButtonsUI(effectiveWantSubs ? 'loading' : 'off');

                // Si el usuario subió manualmente un archivo propio antes de reproducir, anclarlo
                if (window.isUserUploadedSub && customSub) {
                    window.isUserUploadedSub = false;
                    fetch(customSub)
                        .then(r => r.text())
                        .then(vttText => {
                            const parsed = parseVTT(vttText);
                            if (parsed && parsed.length > 0) {
                                currentSubCues = parsed;
                                subtitlesEnabled = true;
                                attachNativeSpanishTrack(vttText);
                                updateSubButtonsUI('on', 'Subido ES');
                                renderActiveSubCueNow();
                            }
                        })
                        .catch(() => {});
                }

                window._activeSubIsEmbeddedMkv = false;
                executeTmdbDirectPlayback(0, 0);
                if (effectiveWantSubs && !customSub && !(currentTmdbPlaying && currentTmdbPlaying.hash)) {
                    autoSearchAndAnchorSpanishSub(0);
                }
                return;
            }

            // FALLBACK ALTERNATIVO EN CASO DE NO HABER FUENTE DIRECTA
            if (type === 'tv' || season || episode) {
                console.log(`[TMDB FALLBACK] Sin stream directo para T${s}•E${e}, consultando enjambre P2P...`);
                const id = item.id || item.tmdb_id;
                try {
                    const resp = await fetch(`${PROXY_BASE}/api/soberano/streams?id=${encodeURIComponent(id)}&type=tv&s=${s}&e=${e}`);
                    const data = await resp.json();
                    const streams = (data && Array.isArray(data.streams)) ? data.streams : [];
                    if (streams.length > 0) {
                        showToast(`🍿 Encontrado en Enjambre Torrent (${streams[0].quality} • ${streams[0].seeds} seeds)`);
                        autoPlayNextTorrentEpisode(item, s, e);
                        return;
                    }
                } catch(eSob) {
                    console.warn('[TMDB FALLBACK] Error en fallback torrent:', eSob);
                }
            }

            let targetTmdbId = item.tmdb_id || item.id;
            const embedBackup = buildEmbedUrl(targetTmdbId, type, season, episode, 'framex', currentCustomSub);
            currentFallbackUrl = embedBackup;
            triggerIframeFallback();
        }

        function updateTmdbServerPills(activeIdx = 0) {
            const pillsContainer = document.getElementById('playerServerPills');
            if (!pillsContainer) return;
            if (!directServersQueue || directServersQueue.length <= 1) {
                pillsContainer.innerHTML = '';
                pillsContainer.style.display = 'none';
                return;
            }

            pillsContainer.style.display = 'flex';
            // Minimalismo Funcional: máximo 4 opciones principales limpias
            const maxPills = 4;
            const topServers = directServersQueue.slice(0, maxPills);
            let html = '';
            topServers.forEach((srv, idx) => {
                const isAct = idx === activeIdx ? 'active' : '';
                let label = '';
                if (srv.audio_es) {
                    label = '🇲🇽 Audio Latino';
                } else if ((srv.name || '').toLowerCase().includes('castellano')) {
                    label = '🇪🇸 Castellano';
                } else if (srv.server && srv.server.includes('Torrent')) {
                    const qTag = (srv.quality || '').includes('1080') ? '1080p' : (srv.quality || 'HD');
                    label = `⚡ Torrent (${qTag})`;
                } else {
                    const shortName = (srv.name || ('Servidor ' + (idx + 1)))
                        .replace(/^Framex\s*/i, '')
                        .replace(/^Cuevana3c\s*/i, '')
                        .replace(/^Gnula\s*/i, '')
                        .split('(')[0].trim() || ('Opción ' + (idx + 1));
                    const qTag = (srv.quality || '').includes('1080') ? '1080p' : 'HD';
                    label = `⚡ ${shortName} (${qTag})`;
                }
                html += `<button class="server-pill-btn ${isAct}" onclick="executeTmdbDirectPlayback(${idx}, video.currentTime || 0)">${label}</button>`;
            });

            if (directServersQueue.length > maxPills) {
                const nextIdx = (activeIdx + 1) % directServersQueue.length;
                html += `<button class="server-pill-btn" onclick="executeTmdbDirectPlayback(${nextIdx}, video.currentTime || 0)" title="Alternar entre todos los servidores disponibles"><i class="fa fa-shuffle"></i> +${directServersQueue.length - maxPills} más</button>`;
            }

            pillsContainer.innerHTML = html;
        }

        async function executeTmdbDirectPlayback(serverIndex = 0, startTime = 0) {
            clearTimeout(playbackWatchdog);
            if (serverIndex === 0) nextEpPrewarmedForCurrent = false;
            if (!currentTmdbPlaying || !directServersQueue || directServersQueue.length === 0) {
                triggerIframeFallback();
                return;
            }

            const currentCandSrv = directServersQueue[serverIndex];
            const isSoberanoTorrent = (currentTmdbPlaying && currentTmdbPlaying.server === 'torrent_p2p') ||
                (currentCandSrv && currentCandSrv.url && currentCandSrv.url.includes('/api/soberano/')) ||
                (tmdbDirectStreamUrl && tmdbDirectStreamUrl.includes('/api/soberano/'));

            if (serverIndex >= directServersQueue.length) {
                // REGLA INMUTABLE SOBERANO: Si estamos reproduciendo un Torrent P2P en RAM,
                // JAMÁS conmutar al proveedor de películas/series (Cuevana/Framex).
                // Reintentar el propio flujo HLS del Torrent mientras termina de llenar el primer segmento.
                if (isSoberanoTorrent) {
                    const resumePos = startTime || (video && video.currentTime > 5 ? video.currentTime : 0);
                    currentTmdbPlaying.torrentRetries = (currentTmdbPlaying.torrentRetries || 0) + 1;
                    if (currentTmdbPlaying.torrentRetries <= 6) {
                        showToast(`⏳ Recuperando flujo P2P en RAM (intento ${currentTmdbPlaying.torrentRetries}/6)...`);
                        setTimeout(() => {
                            if (currentTmdbPlaying && currentTmdbPlaying.server === 'torrent_p2p') {
                                executeTmdbDirectPlayback(0, resumePos);
                            }
                        }, 2500);
                    } else {
                        showToast('⚠️ El torrent seleccionado tiene pocos seeds activos. Elige otro torrent de la lista.');
                    }
                    return;
                }

                if (PROXY_BASE && currentTmdbPlaying && !currentTmdbPlaying.retriedFresh) {
                    currentTmdbPlaying.retriedFresh = true;
                    const cItem = currentTmdbPlaying.item || {};
                    const cType = cItem.media_type || (currentTmdbPlaying.season ? 'tv' : (cItem.title ? 'movie' : 'tv'));
                    const cS = currentTmdbPlaying.season || 1;
                    const cE = currentTmdbPlaying.episode || 1;
                    const qT = encodeURIComponent(cItem.title || cItem.name || '');
                    const qOT = encodeURIComponent(cItem.original_title || cItem.original_name || '');
                    showToast('🔄 Renovando llaves de stream en tiempo real...');
                    fetch(`${PROXY_BASE}/api/resolve_tmdb?id=${cItem.id}&type=${cType}&s=${cS}&e=${cE}&orig_lang=${encodeURIComponent(cItem.original_language || 'en')}&title=${qT}&orig_title=${qOT}&refresh=1${currentSpanishOnlyFilter ? '&spanish_only=1' : ''}`)
                        .then(r => r.json())
                        .then(freshData => {
                            if (freshData && freshData.status === 'ok' && freshData.servers && freshData.servers.length > 0) {
                                directServersQueue = freshData.servers;
                                executeTmdbDirectPlayback(0, startTime);
                            } else {
                                triggerIframeFallback();
                            }
                        })
                        .catch(() => triggerIframeFallback());
                    return;
                }
                console.warn('[TMDB PLAYER] Todos los servidores directos agotados, activando fallback alternativo...');
                triggerIframeFallback();
                return;
            }

            currentServerIndex = serverIndex;
            const currentSrv = directServersQueue[serverIndex];
            if (currentSrv.is_fallback_api && !isSoberanoTorrent) {
                try {
                    showToast("🌐 Conectando Espejo Web Alternativo...");
                    const fResp = await fetch(currentSrv.url);
                    const fData = await fResp.json();
                    if (fData && fData.direct_stream_url) {
                        currentSrv.url = fData.direct_stream_url;
                        if (fData.subtitles) availableSpanishSubs = fData.subtitles;
                    }
                } catch(e) {}
            }
            tmdbDirectStreamUrl = currentSrv.url;
            lastRawBaseHlsUrl = currentSrv.url;
            serverMode = 'native';
            if (currentTmdbPlaying && tmdbDirectStreamUrl) {
                const mSrvHash = tmdbDirectStreamUrl.match(/[?&]hash=([a-f0-9]{40})/i) || tmdbDirectStreamUrl.match(/\/hls\/([a-f0-9]{40})\//i);
                const newSrvHash = (mSrvHash && mSrvHash[1]) ? mSrvHash[1].toLowerCase() : '';
                if (newSrvHash && currentTmdbPlaying.hash !== newSrvHash) {
                    currentTmdbPlaying.hash = newSrvHash;
                    if (!currentSrv.audio_es || subtitlesEnabled) {
                        setTimeout(() => autoSearchAndAnchorSpanishSub(0), 600);
                    }
                }
            }

            const cleanName = (currentSrv.name || 'Stream Nativo')
                .replace(/^Framex\s*/i, '')
                .replace(/^Cuevana3c\s*/i, '')
                .replace(/^Gnula\s*/i, '')
                .trim();
            const srvTextEl = document.getElementById('serverModeText');
            if (srvTextEl) srvTextEl.textContent = `${cleanName} (0 Anuncios)`;

            if (fallbackIframe) {
                fallbackIframe.style.display = 'none';
                fallbackIframe.src = 'about:blank';
            }

            updateTmdbServerPills(serverIndex);

            video.style.display = 'block';
            video.automaticallyWaitsToMinimizeStalling = true;

            if (hlsPlayer) {
                hlsPlayer.destroy();
                hlsPlayer = null;
            }

            const isNativeAppleHls = !window.webOS && !navigator.userAgent.includes('Web0S') && video.canPlayType('application/vnd.apple.mpegurl');
            const isHls = tmdbDirectStreamUrl.includes('.m3u8') || (currentSrv && currentSrv.format === 'hls') || tmdbDirectStreamUrl.includes('/api/soberano/');

            // [HyperBuffer v3 · Módulo A.3] Enrutamiento de streams externos vía Proxy HLS / Mac M3 Fast-MP4
            if (!isSoberanoTorrent && tmdbDirectStreamUrl && /^https?:\/\//i.test(tmdbDirectStreamUrl)) {
                const isAlreadyLocalOrProxied = /(127\.0\.0\.1:|:9099\/|:9097\/)/.test(tmdbDirectStreamUrl) ||
                    (PROXY_BASE && tmdbDirectStreamUrl.indexOf(PROXY_BASE + '/stream.m3u8') === 0);
                if (!isAlreadyLocalOrProxied) {
                    const srvRef = (currentSrv && currentSrv.referer) ? currentSrv.referer : '';
                    const refParam = srvRef ? '&ref=' + encodeURIComponent(srvRef) : '';
                    if (isHls && PROXY_BASE) {
                        tmdbDirectStreamUrl = PROXY_BASE + '/stream.m3u8?url=' + encodeURIComponent(tmdbDirectStreamUrl) + refParam;
                    } else if (!isHls && window._activeMacTurboHost && /\.mp4(\?|$)/i.test(tmdbDirectStreamUrl)) {
                        tmdbDirectStreamUrl = 'http://' + window._activeMacTurboHost + ':9097/api/fast_mp4?url=' + encodeURIComponent(tmdbDirectStreamUrl) + refParam;
                    }
                }
            }

            if (video._currentOnLoadedMeta) {
                video.removeEventListener('loadedmetadata', video._currentOnLoadedMeta);
                video._currentOnLoadedMeta = null;
            }
            const onLoadedMeta = () => {
                video.removeEventListener('loadedmetadata', onLoadedMeta);
                video._currentOnLoadedMeta = null;
                clearTimeout(playbackWatchdog);
                if (startTime > 0) video.currentTime = startTime;
                else if (isSoberanoTorrent) {
                    try { video.currentTime = 0; } catch (e) {}
                }
                video.play().catch(e => console.log('TMDB play wait:', e));
            };
            video._currentOnLoadedMeta = onLoadedMeta;
            video.addEventListener('loadedmetadata', onLoadedMeta);

            video.onerror = (e) => {
                console.warn(`[TMDB PLAYER] Error en servidor [${cleanName}], intentando siguiente...`, e);
                if (video._currentOnLoadedMeta) {
                    video.removeEventListener('loadedmetadata', video._currentOnLoadedMeta);
                    video._currentOnLoadedMeta = null;
                }
                const resumePos = (video && video.currentTime > 2) ? video.currentTime : (startTime || 0);
                executeTmdbDirectPlayback(serverIndex + 1, resumePos);
            };

            if (isHls) {
                if (isNativeAppleHls) {
                    console.log('[TMDB PLAYER] AVPlayer nativo Apple WebKit / AirPlay:', tmdbDirectStreamUrl);
                    if ('preferredForwardBufferDuration' in video) {
                        video.preferredForwardBufferDuration = 24.0;
                    }
                    let initialStreamUrl = tmdbDirectStreamUrl;
                    if (!isSoberanoTorrent && subtitlesEnabled && currentCustomSub && tmdbDirectStreamUrl.includes('.m3u8')) {
                        initialStreamUrl = `${PROXY_BASE}/api/hls_sub_master.m3u8?stream=${encodeURIComponent(tmdbDirectStreamUrl)}&sub=${encodeURIComponent(currentCustomSub)}`;
                    }
                    video.src = initialStreamUrl;
                    video.play().catch(e => console.log('Native HLS play wait:', e));
                } else if (typeof Hls !== 'undefined' && Hls.isSupported()) {
                    const isTorrentP2P = isSoberanoTorrent || !!(currentTmdbPlaying && currentTmdbPlaying.server === 'torrent_p2p') || /\/api\/(?:soberano\/play_stream|torrent\/hls)\//.test(tmdbDirectStreamUrl);
                    const isLanOffloadTmdb = isTorrentP2P || /:9097\//.test(tmdbDirectStreamUrl) || !!window._activeMacTurboHost;
                    hlsPlayer = new Hls(window.buildVodHlsConfig(isLanOffloadTmdb, startTime, {
                        manifestLoadingTimeOut: isTorrentP2P ? 42000 : 12000,
                        manifestLoadingMaxRetry: 2,
                        levelLoadingTimeOut: isTorrentP2P ? 25000 : 12000,
                        fragLoadingTimeOut: isTorrentP2P ? 25000 : 15000,
                        fragLoadingMaxRetry: isTorrentP2P ? 4 : 3,
                        renderTextTracksNatively: false
                    }));
                    if (typeof startSoberanoStallWatchdog === 'function') startSoberanoStallWatchdog(startTime);
                    try {
                        Object.defineProperty(hlsPlayer, 'liveSyncPosition', {
                            get: () => null,
                            configurable: true
                        });
                    } catch (eLs) {}
                    try {
                        if ('srcObject' in video) video.srcObject = null;
                        video.removeAttribute('src');
                        video.src = '';
                        video.load();
                    } catch(e) {}
                    hlsPlayer.loadSource(tmdbDirectStreamUrl);
                    hlsPlayer.attachMedia(video);
                    hlsPlayer.on(Hls.Events.LEVEL_LOADED, (event, data) => {
                        if (data && data.details && !data.details.endList) {
                            // En transcodificaciones progresivas de video (event playlist), mantener details.live=true
                            // para que Hls.js recargue index.m3u8 cada 3s sin detenerse, pero anclar startTimeOffset=0
                            // y liveSyncPosition=null para que jamás salte al borde en directo.
                            data.details.startTimeOffset = startTime > 0 ? startTime : 0;
                        }
                    });
                    hlsPlayer.on(Hls.Events.MANIFEST_PARSED, () => {
                        clearTimeout(playbackWatchdog);
                        if (hlsPlayer) hlsPlayer.subtitleDisplay = false;
                        enforceSpanishTracks(video);
                        if (typeof refreshTmdbAudioLangDropdown === 'function') refreshTmdbAudioLangDropdown(false);
                        if (startTime > 0) video.currentTime = startTime;
                        video.play().catch(e => console.log('HLS play wait:', e));
                        if (currentTmdbPlaying && currentTmdbPlaying.hash && (subtitlesEnabled || (currentSrv && !currentSrv.audio_es))) {
                            setTimeout(() => {
                                if (!isSearchingAutoSub && (!currentSubCues || currentSubCues.length === 0 || !window._activeSubIsEmbeddedMkv)) {
                                    autoSearchAndAnchorSpanishSub(0);
                                }
                            }, 250);
                        }
                    });
                    hlsPlayer.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, () => {
                        if (hlsPlayer) {
                            hlsPlayer.subtitleDisplay = false;
                            hlsPlayer.subtitleTrack = -1;
                        }
                        enforceSpanishTracks(video);
                    });
                    hlsPlayer.on(Hls.Events.ERROR, (event, data) => {
                        if (!data.fatal) {
                            if (typeof window.handleHlsNonFatalBufferError === 'function') {
                                window.handleHlsNonFatalBufferError(hlsPlayer, video, data, isPlaying);
                            }
                            return;
                        }
                        const resumePos = typeof getSafeResumeTime === 'function' ? getSafeResumeTime(startTime || 0) : ((video && video.currentTime > 2) ? video.currentTime : (startTime || 0));
                        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && hlsPlayer && (hlsPlayer._netRetries || 0) < 3) {
                            hlsPlayer._netRetries = (hlsPlayer._netRetries || 0) + 1;
                            console.warn(`[TMDB PLAYER] HLS Network Error recuperable (${hlsPlayer._netRetries}/3) en [${cleanName}], reanudando carga...`, data.details);
                            setTimeout(() => {
                                if (hlsPlayer) hlsPlayer.startLoad(resumePos > 0 ? resumePos : -1);
                            }, 1200);
                            return;
                        }
                        if (data.type === Hls.ErrorTypes.MEDIA_ERROR && hlsPlayer && !hlsPlayer._mediaRecovered) {
                            hlsPlayer._mediaRecovered = true;
                            console.warn(`[TMDB PLAYER] HLS Media Error recuperable en [${cleanName}], ejecutando recoverMediaError()...`, data.details);
                            hlsPlayer.recoverMediaError();
                            return;
                        }
                        console.warn(`[TMDB PLAYER] HLS Fatal en servidor [${cleanName}], pasando al siguiente en pos ${resumePos.toFixed(1)}s...`, data);
                        executeTmdbDirectPlayback(serverIndex + 1, resumePos || 0);
                    });
                } else {
                    let initialStreamUrl = tmdbDirectStreamUrl;
                    if (!isSoberanoTorrent && subtitlesEnabled && currentCustomSub && tmdbDirectStreamUrl.includes('.m3u8')) {
                        initialStreamUrl = `${PROXY_BASE}/api/hls_sub_master.m3u8?stream=${encodeURIComponent(tmdbDirectStreamUrl)}&sub=${encodeURIComponent(currentCustomSub)}`;
                    }
                    video.src = initialStreamUrl;
                    video.play().catch(e => console.log('Fallback direct play wait:', e));
                }
            } else {
                video.src = tmdbDirectStreamUrl;
                video.play().catch(e => console.log('MP4 play wait:', e));
            }

            const isTorrentPlayUrl = isSoberanoTorrent || /\/api\/(?:soberano\/play_stream|torrent\/hls)\//.test(tmdbDirectStreamUrl || '');
            if (!isSoberanoTorrent) {
                const wdTimeoutMs = isTorrentPlayUrl ? 32000 : 12000;
                playbackWatchdog = setTimeout(() => {
                    if (video.readyState === 0 && serverMode === 'native') {
                        const resumePos = (video && video.currentTime > 2) ? video.currentTime : (startTime || 0);
                        if (directServersQueue.length > (serverIndex + 1)) {
                            console.warn(`[TMDB PLAYER] Watchdog (${wdTimeoutMs}ms) activado para [${cleanName}], pasando al siguiente servidor (${serverIndex + 2}/${directServersQueue.length}) en pos ${resumePos.toFixed(1)}s...`);
                            executeTmdbDirectPlayback(serverIndex + 1, resumePos);
                        } else if (currentTmdbPlaying && !currentTmdbPlaying.retriedFresh) {
                            console.warn(`[TMDB PLAYER] Watchdog (${wdTimeoutMs}ms) activado, agotados servidores, solicitando nuevos espejos en pos ${resumePos.toFixed(1)}s...`);
                            executeTmdbDirectPlayback(serverIndex + 1, resumePos);
                        }
                    }
                }, wdTimeoutMs);
            } else {
                playbackWatchdog = setTimeout(() => {
                    if (video.readyState === 0 && serverMode === 'native') {
                        console.warn(`[TORRENT WATCHDOG] Búfer P2P en RAM tardando en arrancar para [${cleanName}], reintentando carga...`);
                        if (hlsPlayer) {
                            hlsPlayer.startLoad();
                        }
                    }
                }, 25000);
            }

            showToast(`⚡ ${cleanName} (0 Anuncios • Apple TV)`);
        }

        function switchPlayerServer(newServer) {
            if (!currentTmdbPlaying || !directServersQueue || directServersQueue.length === 0) {
                showToast('Control de reproducción activo');
                return;
            }
            const nextIdx = (currentServerIndex + 1) % directServersQueue.length;
            executeTmdbDirectPlayback(nextIdx, video.currentTime || 0);
        }

        window._activeAudioLangOptions = [];

        function getIsoLangLabel(code) {
            var c = String(code || '').toLowerCase().trim();
            var map = {
                en: 'Inglés', es: 'Español', ja: 'Japonés', ko: 'Coreano',
                fr: 'Francés', de: 'Alemán', it: 'Italiano', pt: 'Portugués',
                hi: 'Hindi', ru: 'Ruso', zh: 'Chino', orig: 'Original'
            };
            return map[c] || (c ? c.toUpperCase() : 'Original');
        }

        function closeAudioLangDropdown() {
            var menu = document.getElementById('audioLangMenu');
            if (menu) menu.classList.remove('open');
        }

        function toggleAudioLangDropdown() {
            var menu = document.getElementById('audioLangMenu');
            if (!menu) return;
            var isOpen = menu.classList.contains('open');
            if (isOpen) {
                menu.classList.remove('open');
                return;
            }
            refreshTmdbAudioLangDropdown(true);
            menu.classList.add('open');
            if (typeof resetOsdTimer === 'function') resetOsdTimer();
            var firstOpt = menu.querySelector('.audio-lang-opt.active') || menu.querySelector('.audio-lang-opt');
            if (firstOpt) {
                try { firstOpt.focus(); } catch (eF) {}
            }
        }

        async function refreshTmdbAudioLangDropdown(skipRemoteFetch) {
            var wrap = document.getElementById('audioLangDropdownWrap');
            var btnTxt = document.getElementById('audioLangBtnText');
            var menu = document.getElementById('audioLangMenu');
            if (!wrap || !btnTxt || !menu) return;

            // ESTRICTO: Solo Películas y Series (TMDB) — jamás tocar Anime ni Live TV
            if (!currentTmdbPlaying || activeAnime || (typeof liveTvActiveIndex === 'number' && liveTvActiveIndex >= 0)) {
                wrap.style.display = 'none';
                menu.classList.remove('open');
                return;
            }

            wrap.style.display = 'inline-flex';
            var item = currentTmdbPlaying.item || {};
            var origLang = String(item.original_language || 'en').toLowerCase().trim() || 'en';
            var origLabel = getIsoLangLabel(origLang);
            var options = [];
            var seenKeys = {};

            // 1. Pistas embebidas detectadas por ffprobe en el Torrent activo (Mac M3)
            var daemonTracks = Array.isArray(currentTmdbPlaying.audioTracks) ? currentTmdbPlaying.audioTracks : [];
            var activeTrackIdx = typeof currentTmdbPlaying.selectedAudioIndex === 'number' ? currentTmdbPlaying.selectedAudioIndex : -1;
            if (!skipRemoteFetch && currentTmdbPlaying.hash && PROXY_BASE && daemonTracks.length === 0) {
                try {
                    var trResp = await fetch(PROXY_BASE + '/api/torrent/audio_tracks?hash=' + encodeURIComponent(currentTmdbPlaying.hash), { cache: 'no-store' });
                    if (trResp && trResp.ok) {
                        var trData = await trResp.json();
                        if (trData && Array.isArray(trData.audioTracks) && trData.audioTracks.length > 0) {
                            daemonTracks = trData.audioTracks;
                            activeTrackIdx = typeof trData.selectedAudioIndex === 'number' ? trData.selectedAudioIndex : -1;
                            currentTmdbPlaying.audioTracks = daemonTracks;
                            currentTmdbPlaying.selectedAudioIndex = activeTrackIdx;
                        }
                    }
                } catch (eTr) {}
            }

            if (daemonTracks.length > 0) {
                daemonTracks.forEach(function (t) {
                    var k = 'daemon_' + t.index;
                    if (seenKeys[k]) return;
                    seenKeys[k] = true;
                    var suffix = t.isOriginal ? ' (Original)' : '';
                    options.push({
                        kind: 'daemon_track',
                        index: t.index,
                        lang: t.lang || origLang,
                        label: (t.label || getIsoLangLabel(t.lang)) + suffix,
                        active: (activeTrackIdx === t.index) || (activeTrackIdx < 0 && t.isOriginal)
                    });
                });
            }

            // 2. Pistas nativas de hls.js si el manifiesto trae múltiples audios
            if (hlsPlayer && Array.isArray(hlsPlayer.audioTracks) && hlsPlayer.audioTracks.length > 1) {
                hlsPlayer.audioTracks.forEach(function (ht, hi) {
                    var k = 'hls_' + hi;
                    if (seenKeys[k]) return;
                    seenKeys[k] = true;
                    var hl = (ht.lang || ht.name || '').toLowerCase();
                    options.push({
                        kind: 'hls_track',
                        index: hi,
                        lang: hl || origLang,
                        label: ht.name || getIsoLangLabel(hl),
                        active: hlsPlayer.audioTrack === hi
                    });
                });
            }

            // 3. Alternativas en directServersQueue (Idioma Original vs Español si hay otros servidores)
            if (Array.isArray(directServersQueue) && directServersQueue.length > 1) {
                var origSrvIdx = directServersQueue.findIndex(function (s) { return !s.audio_es && !s.is_foreign_dub; });
                var esSrvIdx = directServersQueue.findIndex(function (s) { return !!s.audio_es && !s.is_foreign_dub; });
                if (origSrvIdx !== -1 && !options.some(function (o) { return o.lang === origLang; })) {
                    options.push({
                        kind: 'server',
                        serverIdx: origSrvIdx,
                        lang: origLang,
                        label: origLabel + ' (Original)',
                        active: currentServerIndex === origSrvIdx
                    });
                }
                if (esSrvIdx !== -1 && !options.some(function (o) { return o.lang === 'es'; })) {
                    options.push({
                        kind: 'server',
                        serverIdx: esSrvIdx,
                        lang: 'es',
                        label: 'Español (Doblaje)',
                        active: currentServerIndex === esSrvIdx
                    });
                }
            }

            if (options.length === 0) {
                var curSrv = (directServersQueue && directServersQueue[currentServerIndex]) || null;
                var curIsEs = !!(curSrv && curSrv.audio_es);
                options.push({
                    kind: 'noop',
                    lang: curIsEs ? 'es' : origLang,
                    label: curIsEs ? 'Español' : (origLabel + ' (Original)'),
                    active: true
                });
            }

            window._activeAudioLangOptions = options;
            var activeOpt = options.find(function (o) { return o.active; }) || options[0];
            btnTxt.textContent = (activeOpt && activeOpt.lang ? String(activeOpt.lang).toUpperCase().slice(0, 4) : 'ORIG');

            menu.innerHTML = '';
            options.forEach(function (opt, idx) {
                var b = document.createElement('button');
                b.type = 'button';
                b.className = 'audio-lang-opt' + (opt.active ? ' active' : '');
                b.innerHTML = '<span>' + opt.label + '</span><span>' + (opt.active ? '✓' : '') + '</span>';
                b.onclick = function (ev) {
                    if (ev) ev.stopPropagation();
                    selectAudioLangOption(idx);
                };
                menu.appendChild(b);
            });
        }

        async function selectAudioLangOption(optIdx) {
            closeAudioLangDropdown();
            var opt = window._activeAudioLangOptions && window._activeAudioLangOptions[optIdx];
            if (!opt || opt.kind === 'noop') return;
            var resumeAt = (video && video.currentTime > 2) ? video.currentTime : 0;

            if (opt.kind === 'hls_track' && hlsPlayer) {
                hlsPlayer.audioTrack = opt.index;
                refreshTmdbAudioLangDropdown(true);
                showToast('🌐 Audio cambiado a: ' + opt.label);
                return;
            }
            if (opt.kind === 'server' && typeof executeTmdbDirectPlayback === 'function') {
                if (opt.serverIdx !== currentServerIndex) {
                    executeTmdbDirectPlayback(opt.serverIdx, resumeAt);
                    showToast('🌐 Cambiando audio a: ' + opt.label);
                }
                return;
            }
            if (opt.kind === 'daemon_track' && currentTmdbPlaying && currentTmdbPlaying.hash && PROXY_BASE) {
                var item = currentTmdbPlaying.item || {};
                var origLang = String(item.original_language || 'en').toLowerCase().trim() || 'en';
                var type = item.media_type || (currentTmdbPlaying.season ? 'tv' : 'movie');
                var s = currentTmdbPlaying.season || 1;
                var e = currentTmdbPlaying.episode || 1;
                var isEsSel = opt.lang === 'es' ? '1' : '0';
                showToast('🌐 Cambiando pista de audio a ' + opt.label + '...');
                try {
                    var q = PROXY_BASE + '/api/soberano/play?id=' + encodeURIComponent(item.id || '') +
                        '&hash=' + encodeURIComponent(currentTmdbPlaying.hash) +
                        '&title=' + encodeURIComponent(item.title || item.name || '') +
                        '&type=' + encodeURIComponent(type) + '&s=' + s + '&e=' + e +
                        '&is_es=' + isEsSel + '&orig_lang=' + encodeURIComponent(origLang) +
                        '&pref_lang=' + encodeURIComponent(opt.lang || 'orig') +
                        '&audio_idx=' + encodeURIComponent(opt.index) + '&burn=0';
                    var r = await fetch(q, { cache: 'no-store' });
                    var d = await r.json();
                    if (d && d.status === 'ok' && d.direct_stream_url) {
                        currentTmdbPlaying.selectedAudioIndex = typeof d.selectedAudioIndex === 'number' ? d.selectedAudioIndex : opt.index;
                        if (Array.isArray(d.audioTracks)) currentTmdbPlaying.audioTracks = d.audioTracks;
                        if (directServersQueue && directServersQueue[currentServerIndex]) {
                            directServersQueue[currentServerIndex].url = d.direct_stream_url + (d.direct_stream_url.indexOf('?') === -1 ? '?' : '&') + '_a=' + Date.now();
                        }
                        executeTmdbDirectPlayback(currentServerIndex, resumeAt);
                        refreshTmdbAudioLangDropdown(true);
                    }
                } catch (eSw) {
                    showToast('⚠️ No se pudo cambiar la pista de audio');
                }
            }
        }

        function switchPlayerAudio(langCode) {
            const isSpanish = langCode.includes('spa') || langCode.includes('latino') || langCode.includes('castellano');

            // Si hay un servidor alternativo en la cola con el perfil de audio solicitado, conmutar directamente
            if (directServersQueue && directServersQueue.length > 1) {
                let targetIdx = -1;
                if (isSpanish) {
                    targetIdx = directServersQueue.findIndex(s => s.audio_es || (s.name || '').toLowerCase().includes('latino') || (s.name || '').toLowerCase().includes('castellano'));
                } else {
                    targetIdx = directServersQueue.findIndex(s => s.is_sub || (s.name || '').toLowerCase().includes('sub') || (s.name || '').toLowerCase().includes('framex'));
                }
                if (targetIdx !== -1 && targetIdx !== currentServerIndex) {
                    executeTmdbDirectPlayback(targetIdx, video.currentTime || 0);
                    return;
                }
            }

            document.querySelectorAll('.player-server-pills .server-pill-btn').forEach(btn => {
                btn.classList.remove('active');
            });
            const activeBtn = document.querySelector(`.player-server-pills .server-pill-btn[onclick*="${langCode}"]`);
            if (activeBtn) activeBtn.classList.add('active');

            const subOverlayEl = document.getElementById('soberanoSubOverlay');
            const btnSub = document.getElementById('btnSubToggle');
            const txtSub = document.getElementById('subStatusText');

            if (isSpanish) {
                // Con Audio en Español, subtítulos desactivados
                subtitlesEnabled = false;
                updateSubButtonsUI('off');
                renderActiveSubCueNow();
            } else {
                // Mantener el estado de subtítulos elegido manualmente por el usuario
                if (subtitlesEnabled) {
                    updateSubButtonsUI('on');
                    renderActiveSubCueNow();
                } else {
                    updateSubButtonsUI('off');
                }
            }

            // Conmutación en motor Hls.js si está activo
            if (hlsPlayer && hlsPlayer.audioTracks && hlsPlayer.audioTracks.length > 0) {
                const targetIdx = hlsPlayer.audioTracks.findIndex(t => {
                    const l = (t.lang || t.name || '').toLowerCase();
                    if (isSpanish) return l.includes('es') || l.includes('spa') || l.includes('lat') || l.includes('cast');
                    return l.includes('en') || l.includes('eng') || l.includes('orig');
                });
                if (targetIdx !== -1) {
                    hlsPlayer.audioTrack = targetIdx;
                    showToast(isSpanish ? '🇲🇽 Audio en Español Activo (Subtítulos Ocultos)' : '🇺🇸 Audio Original Activo (Subtítulos en Español)');
                    return;
                }
            }

            // Conmutación en HTML5 Video nativo
            if (video && video.audioTracks && video.audioTracks.length > 0) {
                let matched = false;
                for (let i = 0; i < video.audioTracks.length; i++) {
                    const t = video.audioTracks[i];
                    const tLang = (t.language || '').toLowerCase();
                    const tLabel = (t.label || '').toLowerCase();
                    if ((isSpanish && (tLang.includes('es') || tLang.includes('spa') || tLabel.includes('span') || tLabel.includes('cast'))) ||
                        (!isSpanish && (tLang.includes('en') || tLang.includes('eng') || tLabel.includes('engl')))) {
                        t.enabled = true;
                        matched = true;
                    } else {
                        t.enabled = false;
                    }
                }
                if (matched) {
                    showToast(isSpanish ? '🇲🇽 Audio en Español Activo (Subtítulos Ocultos)' : '🇺🇸 Audio Original Activo (Subtítulos en Español)');
                    return;
                }
            }
            showToast(isSpanish ? '🇲🇽 Modo Español (Subtítulos Desactivados)' : '🇺🇸 VO + Subtítulos en Español');
        }

        
