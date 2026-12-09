        // ==============================================================================
        // SOBERANO 3-STAGE SELF-HEALING RUNTIME WATCHDOG (N9×N7)
        // 1.8s -> PTS nudge (0 red) | 3.6s -> stopLoad/startLoad | 6.0s -> failover exacto
        // ==============================================================================
        let soberanoLastGoodTime = 0;
        let soberanoStallTimer = null;
        let soberanoStallAnchorTime = -1;
        let soberanoStallSince = 0;
        let soberanoStallStage = 0;

        function getSafeResumeTime(fallbackStart) {
            const cur = (video && !isNaN(video.currentTime) && video.currentTime > 2) ? video.currentTime : 0;
            return Math.max(cur, soberanoLastGoodTime || 0, fallbackStart || 0);
        }

        function stopSoberanoStallWatchdog() {
            if (soberanoStallTimer) {
                clearInterval(soberanoStallTimer);
                soberanoStallTimer = null;
            }
            soberanoStallSince = 0;
            soberanoStallStage = 0;
        }

        function startSoberanoStallWatchdog(initialStart) {
            stopSoberanoStallWatchdog();
            if (!initialStart || initialStart <= 0) {
                soberanoLastGoodTime = 0;
            } else {
                soberanoLastGoodTime = Math.max(soberanoLastGoodTime || 0, initialStart);
            }
            soberanoStallAnchorTime = -1;
            soberanoStallSince = 0;
            soberanoStallStage = 0;

            soberanoStallTimer = setInterval(() => {
                const modal = document.getElementById('playerModal');
                if (!modal || !modal.classList.contains('active') || !video) {
                    stopSoberanoStallWatchdog();
                    return;
                }
                if (video.paused || video.seeking || video.ended) {
                    soberanoStallSince = 0;
                    soberanoStallStage = 0;
                    return;
                }
                const cur = video.currentTime || 0;
                if (cur > 2) soberanoLastGoodTime = Math.max(soberanoLastGoodTime, cur);

                if (Math.abs(cur - soberanoStallAnchorTime) > 0.08) {
                    soberanoStallAnchorTime = cur;
                    soberanoStallSince = 0;
                    soberanoStallStage = 0;
                    return;
                }

                const now = Date.now();
                if (!soberanoStallSince) {
                    soberanoStallSince = now;
                    return;
                }
                const stalledMs = now - soberanoStallSince;
                const isTorrentP2P = !!(currentTmdbPlaying && currentTmdbPlaying.server === 'torrent_p2p');

                // Etapa 1 (4.5s): PTS nudge SOLO tras dar margen al watchdog nativo de hls.js (evita colisión y micro-pausas)
                if (stalledMs >= 4500 && soberanoStallStage < 1) {
                    soberanoStallStage = 1;
                    try {
                        for (let i = 0; i < video.buffered.length; i++) {
                            const bStart = video.buffered.start(i);
                            const bEnd = video.buffered.end(i);
                            if (bStart > cur + 0.15 && bStart <= cur + 2.5 && (bEnd - bStart) >= 0.5) {
                                video.currentTime = bStart + 0.05;
                                video.play().catch(() => {});
                                return;
                            }
                        }
                    } catch (eNudge) {}
                }

                // Etapa 2 (7.5s VOD / 12.0s Torrent): Reinicio rápido de socket XHR en hls.js preservando segundo exacto
                const e2Ms = isTorrentP2P ? 12000 : 7500;
                if (stalledMs >= e2Ms && soberanoStallStage < 2) {
                    soberanoStallStage = 2;
                    if (hlsPlayer) {
                        const resumeAt = getSafeResumeTime(0);
                        console.warn('[WATCHDOG E2] Reanudando carga HLS en', resumeAt.toFixed(1) + 's');
                        try {
                            hlsPlayer.stopLoad();
                            hlsPlayer.startLoad(resumeAt > 0 ? resumeAt : -1);
                            video.play().catch(() => {});
                        } catch (eR) {}
                    }
                    if (isTorrentP2P) {
                        // Sin failover en Torrent P2P: rearmar ventana E2
                        soberanoStallSince = now;
                        soberanoStallStage = 1;
                    }
                    return;
                }

                // Etapa 3 (11.5s VOD, sin failover en Torrent): Failover limpio al siguiente servidor en mismo segundo exacto
                if (!isTorrentP2P && stalledMs >= 11500 && soberanoStallStage < 3) {
                    soberanoStallStage = 3;
                    const resumeAt = getSafeResumeTime(0);
                    if (typeof directServersQueue !== 'undefined' && directServersQueue.length > currentServerIndex + 1) {
                        console.warn('[WATCHDOG E3] Failover automático de servidor preservando', resumeAt.toFixed(1) + 's');
                        stopSoberanoStallWatchdog();
                        if (currentTmdbPlaying && typeof executeTmdbDirectPlayback === 'function') {
                            executeTmdbDirectPlayback(currentServerIndex + 1, resumeAt);
                        } else if (activeAnime && typeof executeDirectPlayback === 'function') {
                            executeDirectPlayback(currentServerIndex + 1, resumeAt);
                        }
                    }
                }
            }, 1000);
        }

        function renderActiveSubCueNow() {
            if (isBurnedTorrent() || !subtitlesEnabled || !currentSubCues || currentSubCues.length === 0) {
                _setSubOverlayCue(null);
                return;
            }
            // En Apple WebKit (iOS Safari/iPadOS/macOS) o durante AirPlay inalámbrico, AVPlayer nativo
            // renderiza directamente la pista WebVTT en el lienzo de video y en el televisor.
            const isAppleWebKit = video && !window.webOS && !navigator.userAgent.includes('Web0S') && video.canPlayType('application/vnd.apple.mpegurl');
            if (isAppleWebKit || (video && video.webkitCurrentPlaybackTargetIsWireless)) {
                _setSubOverlayCue(null);
                return;
            }
            const cur = video ? (video.currentTime || 0) : 0;
            const activeCue = _findActiveSubCue(cur);
            _setSubOverlayCue(activeCue);
        }

        let lastRawBaseHlsUrl = null;

        function attachNativeSpanishTrack(vttText, serverVttUrl = null) {
            if (!video || !vttText) return;
            try {
                Array.from(video.querySelectorAll('track')).forEach(t => t.remove());
                if (currentSubBlobUrl) {
                    try { URL.revokeObjectURL(currentSubBlobUrl); } catch(e) {}
                    currentSubBlobUrl = null;
                }
                // Usar SIEMPRE una URL HTTP/HTTPS real del servidor (jamás blob://) para que
                // el receptor remoto AirPlay 2 (TV / Apple TV) pueda descargar la pista WebVTT por red.
                const resolvedHttpUrl = serverVttUrl || currentCustomSub || `${PROXY_BASE || window.location.origin}/subtitles/active_es.vtt?t=${Date.now()}`;
                currentCustomSub = resolvedHttpUrl;

                const tr = document.createElement('track');
                tr.id = 'soberanoNativeEsTrack';
                tr.kind = 'subtitles';
                tr.srclang = 'es';
                tr.label = 'Español';
                tr.default = true;
                tr.src = resolvedHttpUrl;
                video.appendChild(tr);

                enforceSpanishTracks(video);
                setTimeout(() => {
                    enforceSpanishTracks(video);
                    syncAirPlayHlsSubtitleManifest(resolvedHttpUrl);
                    if (video.webkitCurrentPlaybackTargetIsWireless) scheduleAirPlaySubtitleRebind(video);
                }, 50);
            } catch(e) {}
        }

        async function autoSearchAndAnchorSpanishSub(targetTrackIdx = null) {
            if (isSearchingAutoSub) return;
            isSearchingAutoSub = true;
            updateSubButtonsUI('loading');
            showToast('🔍 Buscando y anclando subtítulo en español...');

            try {
                let id = '';
                let type = 'tv';
                let s = 1;
                let e = 1;
                let title = '';
                let slug = '';

                if (currentTmdbPlaying && currentTmdbPlaying.item) {
                    const it = currentTmdbPlaying.item;
                    id = String(it.tmdb_id || it.id || '');
                    type = it.media_type || (currentTmdbPlaying.season ? 'tv' : (it.title ? 'movie' : 'tv'));
                    s = currentTmdbPlaying.season || 1;
                    e = currentTmdbPlaying.episode || 1;
                    title = it.title || it.name || it.original_title || it.original_name || '';
                } else if (activeAnime) {
                    id = '';
                    type = 'tv';
                    s = (activeEpisode && activeEpisode.season) ? activeEpisode.season : 1;
                    e = (activeEpisode && activeEpisode.episode) ? activeEpisode.episode : 1;
                    title = activeAnime.title || activeAnime.slug || '';
                    slug = activeAnime.slug || activeAnime.id || '';
                }

                const reqTrack = (targetTrackIdx !== null && targetTrackIdx !== undefined) ? targetTrackIdx : 0;
                let detectedHash = (currentTmdbPlaying && currentTmdbPlaying.hash) ? String(currentTmdbPlaying.hash).toLowerCase() : '';
                if (!detectedHash && tmdbDirectStreamUrl) {
                    const mHash = tmdbDirectStreamUrl.match(/[?&]hash=([a-f0-9]{40})/i) || tmdbDirectStreamUrl.match(/\/hls\/([a-f0-9]{40})\//i);
                    if (mHash && mHash[1]) detectedHash = mHash[1].toLowerCase();
                }
                let hashParam = '';
                if (detectedHash && /^[a-f0-9]{40}$/.test(detectedHash)) {
                    hashParam = `&hash=${encodeURIComponent(detectedHash)}`;
                }

                // 1. Consultar API unificada /api/subtitles/auto del servidor Soberano
                if (PROXY_BASE) {
                    const qUrl = `${PROXY_BASE}/api/subtitles/auto?id=${encodeURIComponent(id)}&type=${encodeURIComponent(type)}&s=${s}&e=${e}&title=${encodeURIComponent(title)}&slug=${encodeURIComponent(slug)}&track=${reqTrack}${hashParam}`;
                    const ctrl = new AbortController();
                    const timer = setTimeout(() => ctrl.abort(), 15000);
                    const resp = await fetch(qUrl, { signal: ctrl.signal, cache: 'no-store' });
                    clearTimeout(timer);
                    if (resp.ok) {
                        const data = await resp.json();
                        if (data && data.status === 'ok' && data.vtt_content) {
                            const parsed = parseVTT(data.vtt_content);
                            if (parsed && (parsed.length >= 1 || data.is_growing_embedded)) {
                                currentSubCues = parsed;
                                if (currentSubSyncOffset !== 0.0 && currentSubCues.length > 0) {
                                    currentSubCues.forEach(c => {
                                        c.start = Math.max(0, c.rawStart + currentSubSyncOffset);
                                        c.end = Math.max(0, c.rawEnd + currentSubSyncOffset);
                                    });
                                }
                                if (Array.isArray(data.tracks) && data.tracks.length > 0) {
                                    availableSpanishSubs = data.tracks;
                                }
                                currentSpanishSubIndex = typeof data.selected_index === 'number' ? data.selected_index : 0;
                                currentCustomSub = data.vtt_url || null;
                                window._activeSubIsEmbeddedMkv = !!(data.label && data.label.indexOf('Embebido') !== -1);
                                subtitlesEnabled = true;
                                setUserSubtitlePreference(true);
                                if (parsed.length >= 1) {
                                    attachNativeSpanishTrack(data.vtt_content, data.vtt_url);
                                }
                                updateSubButtonsUI('on');
                                renderActiveSubCueNow();
                                showToast(parsed.length >= 1
                                    ? `✅ Subtítulo Español anclado: ${data.label || 'Español'} (${parsed.length} líneas)`
                                    : `⏳ Extrayendo subtítulo oficial del MKV...`);
                                if (data.is_growing_embedded && detectedHash) {
                                    if (window._growingSubPollTimer) clearInterval(window._growingSubPollTimer);
                                    const _vttSigOf = (s) => {
                                        const t = String(s || '');
                                        return t.length + ':' + t.slice(0, 48) + ':' + t.slice(Math.max(0, t.length - 48));
                                    };
                                    let lastVttSig = _vttSigOf(data && data.vtt_content);
                                    let growPollInFlight = false;
                                    let stableTicks = 0;
                                    let emptyTicks = 0;
                                    window._growingSubPollTimer = setInterval(async () => {
                                        if (!subtitlesEnabled || !currentTmdbPlaying) {
                                            clearInterval(window._growingSubPollTimer);
                                            window._growingSubPollTimer = null;
                                            return;
                                        }
                                        if (growPollInFlight) return;
                                        growPollInFlight = true;
                                        try {
                                            const rGrow = await fetch(qUrl, { cache: 'no-store' });
                                            if (rGrow.ok) {
                                                const dGrow = await rGrow.json();
                                                if (dGrow && dGrow.status === 'ok' && dGrow.vtt_content) {
                                                    const sig = _vttSigOf(dGrow.vtt_content);
                                                    if (sig !== lastVttSig) {
                                                        lastVttSig = sig;
                                                        stableTicks = 0;
                                                        emptyTicks = 0;
                                                        const pGrow = parseVTT(dGrow.vtt_content);
                                                        let hasChanges = !!(pGrow && pGrow.length > currentSubCues.length);
                                                        if (!hasChanges && pGrow && pGrow.length === currentSubCues.length) {
                                                            for (let ci = 0; ci < pGrow.length; ci++) {
                                                                if (pGrow[ci].text !== currentSubCues[ci].text) {
                                                                    hasChanges = true;
                                                                    break;
                                                                }
                                                            }
                                                        }
                                                        if (pGrow && pGrow.length > 0 && hasChanges) {
                                                            const wasEmpty = currentSubCues.length === 0;
                                                            if (currentSubSyncOffset !== 0.0) {
                                                                pGrow.forEach(c => {
                                                                    c.start = Math.max(0, c.rawStart + currentSubSyncOffset);
                                                                    c.end = Math.max(0, c.rawEnd + currentSubSyncOffset);
                                                                });
                                                            }
                                                            currentSubCues = pGrow;
                                                            _subCueIdx = 0;
                                                            if (wasEmpty) {
                                                                attachNativeSpanishTrack(dGrow.vtt_content, dGrow.vtt_url);
                                                                showToast(`✅ Subtítulo Español anclado: ${dGrow.label || 'Español'} (${pGrow.length} líneas)`);
                                                            }
                                                            renderActiveSubCueNow();
                                                        }
                                                    } else {
                                                        if (currentSubCues.length > 0) stableTicks++;
                                                        else emptyTicks++;
                                                    }
                                                    if (!dGrow.is_growing_embedded || stableTicks >= 2 || emptyTicks >= 5) {
                                                        clearInterval(window._growingSubPollTimer);
                                                        window._growingSubPollTimer = null;
                                                    }
                                                }
                                            }
                                        } catch (eG) {
                                        } finally {
                                            growPollInFlight = false;
                                        }
                                    }, 12000);
                                }
                                isSearchingAutoSub = false;
                                return true;
                            }
                        }
                    }
                }

                // 2. Fallback en cascada con las pistas candidatas locales/cliente si existen
                const subCandidates = [];
                if (availableSpanishSubs && availableSpanishSubs.length > 0) {
                    for (let k = 0; k < availableSpanishSubs.length; k++) {
                        const idx = (reqTrack + k) % availableSpanishSubs.length;
                        const sObj = availableSpanishSubs[idx];
                        if (sObj && sObj.url) {
                            subCandidates.push({ url: sObj.url, label: sObj.label || `Español #${idx + 1}`, index: idx });
                        }
                    }
                } else if (currentCustomSub) {
                    subCandidates.push({ url: currentCustomSub, label: 'Español', index: 0 });
                }

                for (let i = 0; i < subCandidates.length; i++) {
                    const cand = subCandidates[i];
                    try {
                        let targetSubUrl = cand.url;
                        if (PROXY_BASE && !targetSubUrl.includes('/api/sub_proxy') && !targetSubUrl.includes('/api/sub_translate') && !targetSubUrl.includes('/subtitles/')) {
                            targetSubUrl = `${PROXY_BASE}/api/sub_proxy?url=${encodeURIComponent(targetSubUrl)}`;
                        }
                        const ctrl2 = new AbortController();
                        const timer2 = setTimeout(() => ctrl2.abort(), 5000);
                        const r = await fetch(targetSubUrl, { signal: ctrl2.signal });
                        clearTimeout(timer2);
                        if (!r.ok) continue;
                        const vttText = await r.text();
                        const parsed = parseVTT(vttText);
                        if (parsed && parsed.length >= 3) {
                            currentSubCues = parsed;
                            currentSpanishSubIndex = cand.index || 0;
                            if (currentSubSyncOffset !== 0.0) {
                                currentSubCues.forEach(c => {
                                    c.start = Math.max(0, c.rawStart + currentSubSyncOffset);
                                    c.end = Math.max(0, c.rawEnd + currentSubSyncOffset);
                                });
                            }
                            subtitlesEnabled = true;
                            setUserSubtitlePreference(true);
                            attachNativeSpanishTrack(vttText, targetSubUrl);
                            updateSubButtonsUI('on');
                            renderActiveSubCueNow();
                            showToast(`✅ Subtítulo Español anclado (${parsed.length} líneas)`);
                            isSearchingAutoSub = false;
                            return true;
                        }
                    } catch(eSub) {}
                }

                subtitlesEnabled = false;
                updateSubButtonsUI('off');
                showToast('⚠️ No se encontraron subtítulos externos en español para este título');
            } catch (err) {
                console.warn('[AUTO_SUB_ANCHOR] Error:', err);
                const activeHashRetry = (currentTmdbPlaying && currentTmdbPlaying.hash) ? String(currentTmdbPlaying.hash) : '';
                if (activeHashRetry && (!currentSubCues || currentSubCues.length === 0) && !window._subRetryScheduled) {
                    window._subRetryScheduled = true;
                    setTimeout(() => {
                        window._subRetryScheduled = false;
                        if (currentTmdbPlaying && currentTmdbPlaying.hash === activeHashRetry && subtitlesEnabled && (!currentSubCues || currentSubCues.length === 0)) {
                            autoSearchAndAnchorSpanishSub(0);
                        }
                    }, 2500);
                } else {
                    subtitlesEnabled = false;
                    updateSubButtonsUI('off');
                    showToast('⚠️ Error buscando subtítulos en español');
                }
            }
            isSearchingAutoSub = false;
            return false;
        }

        function isLocalDomSubModeForTorrent() {
            return !!(window.webOS || navigator.userAgent.includes('Web0S') || (video && !video.canPlayType('application/vnd.apple.mpegurl')));
        }

        function onAutoSubPillClick() {
            if (isSoberanoTorrentPlaying()) {
                if (isBurnedTorrent()) { reloadSoberanoVariant(false, 'toggle'); return; }
                if (!isLocalDomSubModeForTorrent() && !subtitlesEnabled) { reloadSoberanoVariant(true, 'toggle'); return; }
            }
            if (!subtitlesEnabled) {
                if (currentSubCues && currentSubCues.length > 0) {
                    subtitlesEnabled = true;
                    updateSubButtonsUI('on');
                    renderActiveSubCueNow();
                    if (video) enforceSpanishTracks(video);
                    syncAirPlayHlsSubtitleManifest();
                    showToast(`✅ Subtítulo en español anclado (${currentSubCues.length} líneas)`);
                } else {
                    autoSearchAndAnchorSpanishSub(0);
                }
            } else {
                // Si ya están activos y el usuario vuelve a tocar el botón +Sub ES, si hay más pistas cambia a la siguiente; si no, los desactiva
                if (availableSpanishSubs && availableSpanishSubs.length > 1) {
                    autoSearchAndAnchorSpanishSub((currentSpanishSubIndex + 1) % availableSpanishSubs.length);
                } else {
                    toggleSubtitles();
                }
            }
        }

        function toggleSubtitles() {
            if (isSoberanoTorrentPlaying()) {
                if (isBurnedTorrent()) { reloadSoberanoVariant(false, 'toggle'); return; }
                if (!isLocalDomSubModeForTorrent() && !subtitlesEnabled) { reloadSoberanoVariant(true, 'toggle'); return; }
            }
            if (!subtitlesEnabled) {
                // El usuario presionó el botón para ACTIVAR subtítulos:
                setUserSubtitlePreference(true);
                // Si aún no se han descargado, buscarlos y anclarlos automáticamente en español
                if (!currentSubCues || currentSubCues.length === 0) {
                    autoSearchAndAnchorSpanishSub(0);
                    return;
                }
                subtitlesEnabled = true;
                updateSubButtonsUI('on');
                renderActiveSubCueNow();
                if (video && video.textTracks) enforceSpanishTracks(video);
                syncAirPlayHlsSubtitleManifest();
                showToast(`✅ Subtítulos en español anclados (${currentSubCues.length} líneas)`);
            } else {
                // El usuario presionó el botón para DESACTIVAR subtítulos
                setUserSubtitlePreference(false);
                subtitlesEnabled = false;
                updateSubButtonsUI('off');
                renderActiveSubCueNow();
                if (video && video.textTracks) {
                    for (let i = 0; i < video.textTracks.length; i++) {
                        video.textTracks[i].mode = 'disabled';
                    }
                }
                showToast('💬 Subtítulos desactivados');
            }
        }

        function cleanSubText(t) {
            if (!t) return '';
            var cleaned = t
                .replace(/\\N/g, ' ')
                .replace(/\\n/g, ' ')
                .replace(/\\h/g, ' ')
                .replace(/<[^>]+>/g, '')
                .replace(/&nbsp;/gi, ' ')
                .replace(/&amp;/gi, '&')
                .replace(/&quot;/gi, '"')
                .replace(/&#39;|&apos;/gi, "'")
                .replace(/\[\s*(?:cite|cita)\s*[:：]?\s*\d+\s*\]/gi, '')
                .replace(/\b(?:cite|cita)\s*[:：]?\s*\d+\b/gi, '')
                .replace(/\{\\[^}]*\}/g, '')
                .replace(/\[\s*\]/g, '')
                .replace(/[ \t]+/g, ' ')
                .trim();
            if (!cleaned) return '';
            // Descartar comandos de dibujo vectorial ASS residuales (ej. "m 0 0 l 100 0 100 100")
            if (/^m\s+-?\d+(?:\.\d+)?\s+-?\d+(?:\.\d+)?\s+[lbspc]\s+[0-9.\s-]+$/i.test(cleaned)) {
                return '';
            }
            // Purgar firmas de fansubs, spam web y marcas de agua de redes sociales
            if (/(?:subtitulos\.es|subdivx|opensubtitles|hoofoot\.ru|difunde la palabra|traducci[oó]n\s*por|sincronizado\s*por|edici[oó]n\s*audio\s*video|@\w+\.\w+|\bx\s*:\s*@\w+|www\.\S+\.(?:com|es|org|net|ru))/i.test(cleaned)) {
                return '';
            }
            return cleaned;
        }

        function normalizeCueSignature(txt) {
            return String(txt || '')
                .toLowerCase()
                .replace(/[¡!¿?.,;:"'«»()\[\]\-—…]/g, '')
                .replace(/\s+/g, ' ')
                .trim();
        }

        function sanitizeAndDeduplicateCues(rawCues) {
            if (!rawCues || !rawCues.length) return [];
            var cleaned = [];
            for (var i = 0; i < rawCues.length; i++) {
                var c = rawCues[i];
                // Deduplicar líneas repetidas dentro del mismo bloque de subtítulo (ej. "Hola\nHola")
                var rawLines = String(c.text || '').split('\n');
                var uniqueLines = [];
                var seenLineSigs = {};
                for (var k = 0; k < rawLines.length; k++) {
                    var ln = cleanSubText(rawLines[k]);
                    if (!ln) continue;
                    var sig = normalizeCueSignature(ln);
                    if (sig && !seenLineSigs[sig]) {
                        seenLineSigs[sig] = true;
                        uniqueLines.push(ln);
                    }
                }
                var txt = uniqueLines.join('\n');
                if (txt && c.end > c.start) {
                    cleaned.push({
                        start: c.start,
                        end: c.end,
                        rawStart: c.rawStart !== undefined ? c.rawStart : c.start,
                        rawEnd: c.rawEnd !== undefined ? c.rawEnd : c.end,
                        text: txt
                    });
                }
            }
            cleaned.sort(function(a, b) { return a.start - b.start || a.end - b.end; });

            var result = [];
            for (var j = 0; j < cleaned.length; j++) {
                var cur = cleaned[j];
                if (result.length > 0) {
                    var prev = result[result.length - 1];
                    var prevSig = normalizeCueSignature(prev.text);
                    var curSig = normalizeCueSignature(cur.text);

                    // 1. Si dos subtítulos consecutivos dicen exactamente lo mismo (o uno contiene al otro) con < 2.5s de separación, fusionarlos en uno solo sin parpadeo ni eco
                    if (prevSig && curSig && (prevSig === curSig || (prevSig.length > 8 && curSig.indexOf(prevSig) !== -1) || (curSig.length > 8 && prevSig.indexOf(curSig) !== -1)) && (cur.start - prev.end <= 2.5)) {
                        prev.end = Math.max(prev.end, cur.end);
                        prev.rawEnd = Math.max(prev.rawEnd, cur.rawEnd);
                        if (cur.text.length > prev.text.length) prev.text = cur.text;
                        continue;
                    }

                    // 2. Si se solapan en el tiempo siendo textos distintos, recortar limpiamente el anterior
                    if (prev.end > cur.start) {
                        var safeEnd = cur.start - 0.04;
                        if (safeEnd <= prev.start + 0.25) {
                            // Si estaban prácticamente en el mismo instante (bilingüe o doble pista interna), combinar en 2 líneas si son cortos o priorizar el más completo
                            if (prev.text.indexOf(cur.text) === -1 && cur.text.indexOf(prev.text) === -1 && (prev.text.length + cur.text.length < 90)) {
                                prev.text = prev.text + '\n' + cur.text;
                                prev.end = Math.max(prev.end, cur.end);
                                prev.rawEnd = Math.max(prev.rawEnd, cur.rawEnd);
                                continue;
                            }
                            safeEnd = prev.start + 0.25;
                            cur.start = safeEnd + 0.04;
                            cur.rawStart = safeEnd + 0.04;
                        }
                        prev.end = safeEnd;
                        prev.rawEnd = safeEnd;
                    }
                }
                if (cur.end - cur.start >= 0.2) {
                    result.push(cur);
                }
            }
            return result;
        }

        function parseVTT(vttText) {
            var raw = [];
            if (!vttText) return raw;
            var lines = vttText.replace(/^\uFEFF/, '').replace(/\r/g, '').split('\n');
            var i = 0;
            while (i < lines.length) {
                var line = lines[i].trim();
                if (line.indexOf('-->') !== -1) {
                    var parts = line.split('-->');
                    var start = parseTimestamp(parts[0].trim());
                    var end = parseTimestamp(parts[1].trim().split(' ')[0]);
                    i++;
                    var textLines = [];
                    while (i < lines.length && lines[i].trim() !== '') {
                        var rawLine = lines[i].trim();
                        if (/^\d+$/.test(rawLine) && (i + 1 < lines.length) && lines[i + 1].indexOf('-->') !== -1) {
                            break;
                        }
                        var t = cleanSubText(rawLine);
                        if (t) textLines.push(t);
                        i++;
                    }
                    var text = textLines.join('\n');
                    if (start !== null && end !== null && text) {
                        raw.push({ start: start, end: end, rawStart: start, rawEnd: end, text: text });
                    }
                } else {
                    i++;
                }
            }
            return sanitizeAndDeduplicateCues(raw);
        }

        function parseTimestamp(ts) {
            if (!ts) return null;
            ts = ts.replace(',', '.').trim();
            const parts = ts.split(':');
            try {
                if (parts.length === 3) {
                    const h = parseFloat(parts[0]);
                    const m = parseFloat(parts[1]);
                    const s = parseFloat(parts[2]);
                    return h * 3600 + m * 60 + s;
                } else if (parts.length === 2) {
                    const m = parseFloat(parts[0]);
                    const s = parseFloat(parts[1]);
                    return m * 60 + s;
                }
            } catch(e) {}
            return null;
        }

        function escapeHtml(str) {
            return str
                .replace(/&/g, "&amp;")
                .replace(/</g, "&lt;")
                .replace(/>/g, "&gt;")
                .replace(/"/g, "&quot;")
                .replace(/'/g, "&#039;");
        }

        async function launchEpisodePlayback(anime, episode, resumeTime = 0) {
            resetMediaHardware();
            if (window._growingSubPollTimer) {
                clearInterval(window._growingSubPollTimer);
                window._growingSubPollTimer = null;
            }
            window._activeSubIsEmbeddedMkv = false;
            nextEpAutoTriggered = false;
            nextEpCancelledForThisEpisode = false;
            cancelNextEpisodeCountdown();
            currentTmdbPlaying = null;
            activeAnime = anime;
            activeEpisode = episode;
            _lastSavedHistorySec = -15;
            currentSubCues = [];
            _subCueIdx = 0;
            currentCustomSub = null;
            availableSpanishSubs = [];
            currentSpanishSubIndex = 0;

            let savedAnimeOffset = 0.0;
            try {
                const svA = parseFloat(localStorage.getItem('sub_offset_anime_' + (anime.id || anime.slug || 'default')));
                if (!isNaN(svA)) savedAnimeOffset = svA;
            } catch (eOff) {}
            currentSubSyncOffset = savedAnimeOffset;
            const badgeA = document.getElementById('subSyncBadge');
            if (badgeA) badgeA.textContent = (currentSubSyncOffset >= 0 ? '+' : '') + currentSubSyncOffset.toFixed(1) + 's';

            let slug = getCanonicalSlug(anime.slug || anime.id, anime.title);
            if ((anime.id === 'black_clover' || slug === 'black-clover-tv') && (episode.season === '2026' || (episode.title && (episode.title.includes('2nd Season') || episode.title.includes('2026'))))) {
                slug = 'black-clover-2nd-season';
            }
            const epNum = episode.episode;

            // REGLA HARDSUB JKANIME: Los streams del catálogo Anime (JKAnime) ya traen subtítulos en español quemados
            // de origen en el video (salvo 'ninku' que viene en inglés desde Archive.org).
            // Desactivar la superposición automática de subtítulos externos en JKAnime para evitar doble subtítulo o desfase S01.
            const isEnglishHardsubAnime = (slug === 'ninku' || (anime.id && String(anime.id).includes('ninku')));
            const wantSubs = isEnglishHardsubAnime ? shouldAutoEnableSubtitles() : false;
            subtitlesEnabled = wantSubs;
            updateSubButtonsUI(wantSubs ? 'loading' : 'off');
            updatePlayerSeriesControlsVisibility();

            const modal = document.getElementById('playerModal');
            document.getElementById('playerSeriesTitle').textContent = anime.title;
            document.getElementById('playerEpTitle').textContent = episode.title || `Episodio ${episode.episode}`;
            enterPlayerPerfMode();
            modal.classList.add('active');
            setTimeout(() => {
                const btnPlay = document.getElementById('btnPlayPause');
                if (btnPlay && typeof SpatialNav !== 'undefined') SpatialNav.focusElement(btnPlay);
            }, 100);

            // Reset player visual state
            resetPlayerControls();
            startStatsPolling();

            showToast('Conectando con servidor de alta velocidad...');

            directServersQueue = [];
            currentServerIndex = 0;
            let fallbackUrl = '';

            try {
                const resp = await fetch(`${PROXY_BASE}/api/stream_info?slug=${encodeURIComponent(slug)}&ep=${epNum}`);
                const info = await resp.json();
                if (info.servers && info.servers.length > 0) {
                    // Capa 1 y 2: Servidores directos HLS/MP4
                    directServersQueue = info.servers.filter(s => s.type === 'direct' && (s.format === 'm3u8' || s.format === 'mp4'));
                    
                    // Fallback iframe
                    const ifrSrv = info.servers.find(s => s.type === 'iframe') || info.servers.find(s => s.embed_url);
                    if (ifrSrv) {
                        fallbackUrl = ifrSrv.embed_url || ifrSrv.url;
                    }
                }
                if (directServersQueue.length === 0 && info.m3u8_url) {
                    directServersQueue.push({
                        name: '⚡ Desu HD (RAM)',
                        url: info.m3u8_url,
                        type: 'direct',
                        format: 'm3u8'
                    });
                }

                // Gestión de Subtítulos con Inferencia de Preferencia del Usuario
                currentSubCues = [];
                subtitlesEnabled = wantSubs;
                const subOverlay = document.getElementById('soberanoSubOverlay');
                if (subOverlay && !wantSubs) {
                    subOverlay.style.display = 'none';
                    subOverlay.removeAttribute('data-active-text');
                    subOverlay.innerHTML = '';
                }
                Array.from(video.querySelectorAll('track')).forEach(t => t.remove());
                let subUrlToLoad = null;
                let subLabel = 'Español';
                if (info && info.subtitles && info.subtitles.length > 0) {
                    subUrlToLoad = info.subtitles[0].src;
                    subLabel = info.subtitles[0].label || 'Español';
                } else if (slug === 'ninku') {
                    subUrlToLoad = `${PROXY_BASE}/subtitles/ninku_ep${String(epNum).padStart(2, '0')}_es.vtt`;
                }

                if (subUrlToLoad) {
                    availableSpanishSubs = [{ index: 0, label: subLabel, url: subUrlToLoad }];
                    currentCustomSub = subUrlToLoad;
                }
                updateSubButtonsUI(wantSubs ? 'loading' : 'off');
            } catch(e) {
                console.warn('Error resolviendo stream_info:', e);
            }

            // Si no hay proxy local, consultar directamente el extractor FrameX para Anime
            if (directServersQueue.length === 0) {
                try {
                    let aTitle = anime.title || slug;
                    const cMetaResp = await fetch(`https://v3-cinemeta.strem.io/catalog/series/top/search=${encodeURIComponent(aTitle)}.json`);
                    const cMetaData = await cMetaResp.json();
                    if (cMetaData.metas && cMetaData.metas.length > 0) {
                        const mId = cMetaData.metas[0].id;
                        const cDetResp = await fetch(`https://v3-cinemeta.strem.io/meta/series/${mId}.json`);
                        const cDetData = await cDetResp.json();
                        const tmdbId = cDetData.meta ? cDetData.meta.moviedb_id : null;
                        if (tmdbId) {
                            const fTarget = `https://api.framextv.tech/api/stream?type=tv&id=${tmdbId}&season=1&episode=${epNum}`;
                            const fCtrl = new AbortController();
                            const fTimer = setTimeout(() => fCtrl.abort(), 600);
                            const fResp = await fetch(`https://api.allorigins.win/raw?url=${encodeURIComponent(fTarget)}`, { signal: fCtrl.signal });
                            clearTimeout(fTimer);
                            const fData = await fResp.json();
                            if (fData.success && fData.sources && fData.sources.length > 0) {
                                directServersQueue.push({
                                    name: '⚡ Stream Nativo HD (0 Anuncios)',
                                    url: fData.sources[0].url,
                                    type: 'direct',
                                    format: 'm3u8'
                                });
                            }
                        }
                    }
                } catch(errA) {
                    console.warn('Error resolviendo anime en FrameX:', errA);
                }
            }

            // Si no obtuvimos servidores de la API, revisar los del objeto episode
            if (directServersQueue.length === 0 && episode.servers && episode.servers.length > 0) {
                episode.servers.forEach(s => {
                    // Si no hay proxy local, solo aceptar streams que sean m3u8 o mp4 directos reales (no páginas intermedias HTML de jkplayer)
                    const isRealStream = s.url && (s.url.includes('.m3u8') || s.url.includes('.mp4'));
                    if (isRealStream) {
                        directServersQueue.push({
                            name: s.name || '⚡ Stream Directo',
                            url: s.url,
                            type: 'direct',
                            format: s.url.includes('.mp4') ? 'mp4' : 'm3u8'
                        });
                    }
                });
            }

            if (!fallbackUrl) {
                let aTitle = (anime.title || slug).replace(/season|temporada/gi, '').trim();
                try {
                    const cMeta = await fetch(`https://v3-cinemeta.strem.io/catalog/series/top/search=${encodeURIComponent(aTitle)}.json`).then(r => r.json());
                    if (cMeta.metas && cMeta.metas.length > 0) {
                        const mId = cMeta.metas[0].id;
                        const cDet = await fetch(`https://v3-cinemeta.strem.io/meta/series/${mId}.json`).then(r => r.json());
                        const tId = cDet.meta ? cDet.meta.moviedb_id : null;
                        if (tId) {
                            // 0 Anuncios: No fallback to videasy
                        }
                    }
                } catch(e){}
                // 0 Anuncios
            }

            currentFallbackUrl = fallbackUrl;

            // Iniciar flujo con aceleración por hardware en iPadOS
            if (directServersQueue.length > 0) {
                executeDirectPlayback(0, resumeTime);
                if (wantSubs) {
                    autoSearchAndAnchorSpanishSub(0);
                }
            } else {
                triggerIframeFallback();
            }
        }

        // [Zero-Lag] Feature-detect real de Web Worker para sacar TSDemuxer/MP4Remuxer del Main Thread ARMv7
        window._canUseHlsWorker = (function () {
            try {
                if (typeof Worker === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined') return false;
                var b = new Blob(['self.close();'], { type: 'application/javascript' });
                var u = URL.createObjectURL(b);
                var w = new Worker(u);
                w.terminate();
                URL.revokeObjectURL(u);
                return true;
            } catch (e) {
                return false;
            }
        })();

        // [HyperBuffer v4 · S1+S2+S9] Config hls.js VOD bajo techo estricto MSE Chrome 68 (12 MB en webOS = 0 QUOTA_EXCEEDED_ERR).
        // Invariante §4.4 (Chromium 68): JAMÁS progressive:true junto a startFragPrefetch:true; nunca liveDurationInfinity.
        window._hlsBufferTelemetry = { fullEvents: 0, appendEvents: 0, lastTrimTs: 0 };

        window.handleHlsBufferFull = function (hlsInst, vidEl) {
            try {
                window._hlsBufferTelemetry.fullEvents++;
                window._hlsBufferTelemetry.lastTrimTs = Date.now();
                if (!hlsInst || !hlsInst.config) return;
                // S1: Reducir techo dinámico para salir inmediatamente de QUOTA_EXCEEDED_ERR sin vaciar todo el buffer
                hlsInst.config.maxBufferLength = Math.max(8, Math.floor((hlsInst.config.maxBufferLength || 14) * 0.75));
                hlsInst.config.maxMaxBufferLength = Math.max(14, Math.floor((hlsInst.config.maxMaxBufferLength || 24) * 0.75));
                hlsInst.config.maxBufferSize = Math.max(6 * 1024 * 1024, Math.floor((hlsInst.config.maxBufferSize || (12 * 1024 * 1024)) * 0.75));
                hlsInst.config.backBufferLength = 3;
                if (vidEl && vidEl.currentTime > 6 && typeof hlsInst.trigger === 'function' && Hls.Events.BUFFER_FLUSHING) {
                    var flushEnd = Math.max(0, vidEl.currentTime - 3);
                    if (flushEnd > 1) {
                        hlsInst.trigger(Hls.Events.BUFFER_FLUSHING, { startOffset: 0, endOffset: flushEnd, type: null });
                    }
                }
            } catch (eFull) {}
        };

        window.handleHlsNonFatalBufferError = function (hlsInst, vidEl, data, playingFlag) {
            if (!data || !data.details) return;
            if (data.details === Hls.ErrorDetails.BUFFER_FULL_ERROR) {
                window.handleHlsBufferFull(hlsInst, vidEl);
                return;
            }
            if (data.details === Hls.ErrorDetails.BUFFER_APPEND_ERROR) {
                var now = Date.now();
                window._hlsBufferTelemetry.appendEvents++;
                if (!hlsInst._appendErrTs) hlsInst._appendErrTs = [];
                hlsInst._appendErrTs = hlsInst._appendErrTs.filter(function (t) { return now - t < 10000; });
                hlsInst._appendErrTs.push(now);
                if (hlsInst._appendErrTs.length >= 2) {
                    window.handleHlsBufferFull(hlsInst, vidEl);
                }
                return;
            }
            if (data.details === Hls.ErrorDetails.BUFFER_STALLED_ERROR) {
                if (vidEl && vidEl.paused && playingFlag) {
                    vidEl.play().catch(function () {});
                }
            }
        };

        window.buildVodHlsConfig = function (isLanOffload, startTime, overrides) {
            var isWebOS = !!(window.webOS || /Web0S|WebOS/i.test(navigator.userAgent));
            var lan = !!isLanOffload;
            var cfg = isWebOS ? {
                startPosition: startTime > 0 ? startTime : 0,
                maxBufferLength: 14,
                maxMaxBufferLength: 24,
                maxBufferSize: 12 * 1024 * 1024,
                backBufferLength: 6,
                frontBufferFlushThreshold: 24,
                startFragPrefetch: false,
                progressive: false,
                testBandwidth: false,
                abrBandWidthFactor: 0.78,
                abrBandWidthUpFactor: 0.52,
                abrEwmaDefaultEstimate: lan ? 8000000 : 4500000,
                fragLoadingTimeOut: 15000,
                fragLoadingMaxRetry: 3,
                fragLoadingRetryDelay: 400,
                fragLoadingMaxRetryTimeout: 2000,
                manifestLoadingTimeOut: 10000,
                manifestLoadingMaxRetry: 2,
                maxBufferHole: 0.8,
                highBufferWatchdogPeriod: 2,
                nudgeOffset: 0.2,
                nudgeMaxRetry: 6,
                lowLatencyMode: false,
                enableWorker: !!window._canUseHlsWorker
            } : {
                startPosition: startTime > 0 ? startTime : 0,
                maxBufferLength: lan ? 30 : 22,
                maxMaxBufferLength: lan ? 60 : 40,
                maxBufferSize: (lan ? 32 : 24) * 1024 * 1024,
                backBufferLength: lan ? 16 : 10,
                frontBufferFlushThreshold: 60,
                startFragPrefetch: true,
                progressive: false,
                testBandwidth: false,
                abrBandWidthFactor: 0.78,
                abrBandWidthUpFactor: 0.52,
                abrEwmaDefaultEstimate: lan ? 12000000 : 6000000,
                fragLoadingTimeOut: 15000,
                fragLoadingMaxRetry: 3,
                fragLoadingRetryDelay: 350,
                fragLoadingMaxRetryTimeout: 1500,
                manifestLoadingTimeOut: 10000,
                manifestLoadingMaxRetry: 2,
                maxBufferHole: 0.8,
                highBufferWatchdogPeriod: 2,
                nudgeOffset: 0.2,
                nudgeMaxRetry: 6,
                lowLatencyMode: false,
                enableWorker: !!window._canUseHlsWorker
            };
            if (overrides) {
                for (var k in overrides) {
                    if (Object.prototype.hasOwnProperty.call(overrides, k)) cfg[k] = overrides[k];
                }
            }
            if (isWebOS) {
                cfg.maxBufferSize = Math.min(cfg.maxBufferSize || (12 * 1024 * 1024), 12 * 1024 * 1024);
                cfg.maxBufferLength = Math.min(cfg.maxBufferLength || 14, 14);
                cfg.maxMaxBufferLength = Math.min(cfg.maxMaxBufferLength || 24, 24);
                cfg.backBufferLength = Math.min(cfg.backBufferLength || 6, 6);
                cfg.frontBufferFlushThreshold = Math.min(cfg.frontBufferFlushThreshold || 24, 24);
            }
            if (cfg.progressive && cfg.startFragPrefetch) cfg.progressive = false;
            if ('liveDurationInfinity' in cfg) delete cfg.liveDurationInfinity;
            window._lastVodHlsMode = isWebOS ? 'WEBOS_SAFE_12MB' : (lan ? 'LAN_OFFLOAD_32MB' : 'DESKTOP_24MB');
            return cfg;
        };

        function executeDirectPlayback(serverIndex, startTime = 0) {
            clearTimeout(playbackWatchdog);
            currentServerIndex = serverIndex;
            if (serverIndex === 0) nextEpPrewarmedForCurrent = false;

            const curPos = (video && video.currentTime > 2) ? video.currentTime : (startTime || 0);

            if (serverIndex >= directServersQueue.length) {
                if (activeAnime && activeEpisode && !activeEpisode._retriedFresh) {
                    activeEpisode._retriedFresh = true;
                    console.warn('[SOBERANO] Servidores agotados, solicitando tokens frescos del CDN...');
                    const slug = getCanonicalSlug(activeAnime.slug || activeAnime.id, activeAnime.title);
                    const epNum = activeEpisode.episode;
                    fetch(`${PROXY_BASE}/api/stream_info?slug=${encodeURIComponent(slug)}&ep=${epNum}&fresh=1&_=${Date.now()}`)
                        .then(r => r.json())
                        .then(freshData => {
                            if (freshData && freshData.servers && freshData.servers.length > 0) {
                                directServersQueue = freshData.servers;
                                executeDirectPlayback(0, curPos);
                            } else {
                                triggerIframeFallback();
                            }
                        })
                        .catch(() => triggerIframeFallback());
                    return;
                }
                console.warn('Todos los servidores directos agotados, activando Capa 3 Iframe Fail-Safe...');
                triggerIframeFallback();
                return;
            }

            const currentSrv = directServersQueue[serverIndex];
            currentDirectStreamUrl = currentSrv.url;
            serverMode = 'native';

            const cleanName = currentSrv.name.replace(/⚡\s*/, '').split('(')[0].trim() || 'Nativo';
            const srvTextEl = document.getElementById('serverModeText');
            if (srvTextEl) srvTextEl.textContent = cleanName;
            fallbackIframe.style.display = 'none';
            fallbackIframe.src = 'about:blank';
            video.style.display = 'block';

            const slug = activeAnime ? getCanonicalSlug(activeAnime.slug || activeAnime.id, activeAnime.title) : '';
            const epNum = activeEpisode ? activeEpisode.episode : 1;
            const isDirectMp4 = currentSrv.format === 'mp4' || (currentSrv.url && currentSrv.url.toLowerCase().includes('.mp4'));
            const targetUrl = (!PROXY_BASE || isDirectMp4) ? currentSrv.url : `${PROXY_BASE}/stream.m3u8?url=${encodeURIComponent(currentSrv.url)}&slug=${encodeURIComponent(slug)}&ep=${epNum}`;

            // Control inteligente de máscara anti-subtítulos en inglés (Ninku / Hardsubs)
            const hardsubMask = document.getElementById('soberanoHardsubMask');
            const isHardsubSource = (targetUrl && (targetUrl.includes('archive.org') || targetUrl.includes('English%20Sub')) && (slug.includes('ninku') || (activeAnime && (activeAnime.id || '').includes('ninku'))));
            if (hardsubMask) {
                if (isHardsubSource) {
                    hardsubMask.classList.add('active');
                } else {
                    hardsubMask.classList.remove('active');
                }
            }

            // Desactivar de forma contundente cualquier pista de subtítulos en inglés / nativa
            if (video && video.textTracks) {
                for (let i = 0; i < video.textTracks.length; i++) {
                    const t = video.textTracks[i];
                    const lang = (t.language || '').toLowerCase();
                    const lbl = (t.label || '').toLowerCase();
                    const isEs = lang.startsWith('es') || lang === 'spa' || lbl.includes('español') || lbl.includes('spanish');
                    if (!isEs) {
                        t.mode = 'disabled';
                    }
                }
            }

            // Detección de motor de reproducción:
            // 1. MP4 directo -> src nativo en video
            // 2. Safari / iOS (AVPlayer nativo con HLS) -> src nativo
            // 3. webOS SmartTV / Chromium -> Hls.js (motor MSE acelerado por hardware en webOS)
            const isNativeHlsSupported = !window.webOS && !navigator.userAgent.includes('Web0S') && video.canPlayType('application/vnd.apple.mpegurl');

            if (isDirectMp4 || (isNativeHlsSupported && !isDirectMp4)) {
                // AVPlayer Nativo para iPadOS / Safari (Hardware HLS / MP4)
                video.automaticallyWaitsToMinimizeStalling = true;
                if ('preferredForwardBufferDuration' in video) {
                    video.preferredForwardBufferDuration = 24.0;
                }
                let initialAnimeUrl = targetUrl;
                if (subtitlesEnabled && currentCustomSub && (targetUrl.includes('.m3u8') || targetUrl.includes('/stream.m3u8'))) {
                    initialAnimeUrl = `${PROXY_BASE}/api/hls_sub_master.m3u8?stream=${encodeURIComponent(targetUrl)}&sub=${encodeURIComponent(currentCustomSub)}`;
                }
                video.src = initialAnimeUrl;

                const onMeta = () => {
                    video.removeEventListener('loadedmetadata', onMeta);
                    clearTimeout(playbackWatchdog);
                    if (startTime > 0) video.currentTime = startTime;
                    video.play().catch(e => console.log('Auto-play gesture wait'));
                };
                video.addEventListener('loadedmetadata', onMeta);

                video.onerror = (e) => {
                    const resumePos = (video && video.currentTime > 2) ? video.currentTime : (startTime || 0);
                    console.warn(`AVPlayer error en servidor [${cleanName}], pasando al siguiente en pos ${resumePos.toFixed(1)}s...`, e);
                    video.removeEventListener('loadedmetadata', onMeta);
                    executeDirectPlayback(serverIndex + 1, resumePos);
                };
            } else if (typeof Hls !== 'undefined' && Hls.isSupported()) {
                // Motor Hls.js optimizado para Apple TV / LG webOS (liberar UMS previo completamente antes de nuevo stream)
                if (hlsPlayer) {
                    try { hlsPlayer.stopLoad(); } catch (e) {}
                    try { hlsPlayer.detachMedia(); } catch (e) {}
                    try { hlsPlayer.destroy(); } catch (e) {}
                    hlsPlayer = null;
                }
                try {
                    if ('srcObject' in video) video.srcObject = null;
                    video.removeAttribute('src');
                    video.src = '';
                    video.load();
                } catch (eRstV) {}
                const isLanOffloadAnime = /:9097\//.test(targetUrl) || !!window._activeMacTurboHost;
                hlsPlayer = new Hls(window.buildVodHlsConfig(isLanOffloadAnime, startTime));
                if (typeof startSoberanoStallWatchdog === 'function') startSoberanoStallWatchdog(startTime);
                try {
                    Object.defineProperty(hlsPlayer, 'liveSyncPosition', {
                        get: () => null,
                        configurable: true
                    });
                } catch (eLs) {}
                hlsPlayer.loadSource(targetUrl);
                hlsPlayer.attachMedia(video);
                hlsPlayer.on(Hls.Events.LEVEL_LOADED, (event, data) => {
                    if (data && data.details && !data.details.endList) {
                        data.details.startTimeOffset = startTime > 0 ? startTime : 0;
                    }
                });
                hlsPlayer.on(Hls.Events.MANIFEST_PARSED, () => {
                    clearTimeout(playbackWatchdog);
                    if (startTime > 0) {
                        try { video.currentTime = startTime; } catch(e) {}
                    }
                    video.play().catch(e => console.log('HLS play waiting for interaction:', e));
                });
                hlsPlayer.on(Hls.Events.ERROR, (event, data) => {
                    if (!data.fatal) {
                        if (typeof window.handleHlsNonFatalBufferError === 'function') {
                            window.handleHlsNonFatalBufferError(hlsPlayer, video, data, isPlaying);
                        }
                        return;
                    }
                    if (data.fatal) {
                        const resumePos = typeof getSafeResumeTime === 'function' ? getSafeResumeTime(startTime || 0) : ((video && video.currentTime > 2) ? video.currentTime : (startTime || 0));
                        console.warn(`[HLS ERROR] Fatal en servidor [${cleanName}] pos ${resumePos.toFixed(1)}s: type=${data.type}, details=${data.details}`);
                        
                        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && hlsPlayer && (hlsPlayer._netRetries || 0) < 3) {
                            hlsPlayer._netRetries = (hlsPlayer._netRetries || 0) + 1;
                            console.warn(`[HLS ERROR] Network error recuperable (${hlsPlayer._netRetries}/3), reanudando carga...`, data.details);
                            setTimeout(() => {
                                if (hlsPlayer) hlsPlayer.startLoad(resumePos > 0 ? resumePos : -1);
                            }, 1200);
                            return;
                        }
                        
                        if (data.type === Hls.ErrorTypes.MEDIA_ERROR && hlsPlayer && !hlsPlayer._mediaRecovered) {
                            hlsPlayer._mediaRecovered = true;
                            console.warn('[HLS ERROR] Media error recuperable en webOS, ejecutando recoverMediaError()...', data.details);
                            hlsPlayer.recoverMediaError();
                            return;
                        }

                        console.warn(`[HLS ERROR] Error no recuperable, pasando al siguiente servidor en pos ${resumePos.toFixed(1)}s...`, data);
                        executeDirectPlayback(serverIndex + 1, resumePos);
                    }
                });
            } else {
                let initialAnimeUrl = targetUrl;
                if (subtitlesEnabled && currentCustomSub && (targetUrl.includes('.m3u8') || targetUrl.includes('/stream.m3u8'))) {
                    initialAnimeUrl = `${PROXY_BASE}/api/hls_sub_master.m3u8?stream=${encodeURIComponent(targetUrl)}&sub=${encodeURIComponent(currentCustomSub)}`;
                }
                video.src = initialAnimeUrl;
                video.play().catch(() => {
                    const resumePos = (video && video.currentTime > 2) ? video.currentTime : (startTime || 0);
                    executeDirectPlayback(serverIndex + 1, resumePos);
                });
            }

            // Watchdog de 12 segundos (tiempo prudente para resolución en webOS)
            playbackWatchdog = setTimeout(() => {
                if (video.readyState === 0 && serverMode === 'native') {
                    const resumePos = (video && video.currentTime > 2) ? video.currentTime : (startTime || 0);
                    console.warn(`Watchdog 12s activado para [${cleanName}], intentando siguiente capa en pos ${resumePos.toFixed(1)}s...`);
                    executeDirectPlayback(serverIndex + 1, resumePos);
                }
            }, 12000);
        }

        // Fallback blindado 0 Anuncios: NUNCA monta un iframe
        // Guardia Soberano Anti-Redirección sin romper el reproductor
        window.addEventListener('beforeunload', function(e) {
            if (serverMode === 'iframe') {
                console.warn('[SOBERANO] Intento de navegación externa neutralizado.');
            }
        });

        function triggerIframeFallback() {
            clearTimeout(playbackWatchdog);
            if (hlsPlayer) {
                hlsPlayer.destroy();
                hlsPlayer = null;
            }
            if (currentFallbackUrl) {
                video.pause();
                video.style.display = 'none';
                fallbackIframe.src = currentFallbackUrl;
                fallbackIframe.style.display = 'block';
                serverMode = 'iframe';
                const srvTextEl = document.getElementById('serverModeText');
                if (srvTextEl) srvTextEl.textContent = 'REPRODUCTOR ALTERNATIVO';
                showToast('📺 Reproduciendo en reproductor alternativo...');
                return;
            }
            
            // Reintento directo en AVPlayer con fuente alternativa si existe (solo anime)
            if (directServersQueue.length > 1 && currentServerIndex === 0) {
                const resumePos = (video && video.currentTime > 2) ? video.currentTime : 0;
                executeDirectPlayback(1, resumePos);
            } else {
                showToast('⚠️ No se pudo obtener la fuente del video');
            }
        }

        function toggleServerMode() {
            executeDirectPlayback(0, video.currentTime || 0);
            showToast('⚡ Reproductor Nativo AVPlayer (0 Anuncios)');
        }

        // Controles de Reproducción
        function togglePlayPause() {
            if (serverMode === 'iframe') {
                showToast('Control directo activo en reproductor de respaldo');
                return;
            }
            if (video.paused) {
                video.play();
            } else {
                video.pause();
            }
        }

        video.addEventListener('play', () => {
            isPlaying = true;
            document.getElementById('playIcon').className = 'fa fa-pause';
            document.getElementById('playBtnText').textContent = 'Pausar';
            handlePlayerUserActivity();
        });

        video.addEventListener('pause', () => {
            isPlaying = false;
            document.getElementById('playIcon').className = 'fa fa-play';
            document.getElementById('playBtnText').textContent = 'Reproducir';
            handlePlayerUserActivity();

            function isGrowingLiveStream() {
                if (typeof hlsPlayer !== 'undefined' && hlsPlayer && hlsPlayer.levels && hlsPlayer.levels[0] && hlsPlayer.levels[0].details) {
                    const d = hlsPlayer.levels[0].details;
                    if (d.type === 'EVENT' || d.live || !d.endList) return true;
                }
                return false;
            }

            // SOBERANO EOF GUARD: Solo para streams VOD terminados que no sean en directo ni HLS live/event
            if (autoPlayNextEnabled && isCurrentPlaybackSeries() && !nextEpAutoTriggered && !nextEpCancelledForThisEpisode) {
                if (!isGrowingLiveStream()) {
                    const cur = video ? (video.currentTime || 0) : 0;
                    const dur = getEffectiveVideoDuration();
                    if (dur >= 600 && cur >= 480 && (dur - cur <= 3.0 || cur >= dur - 1.0)) {
                        console.log(`[AUTOPLAY] Stream pausado al final (EOF sin ended: cur=${cur.toFixed(1)}, dur=${dur.toFixed(1)}). Avanzando automáticamente...`);
                        triggerNextEpisodeNow();
                    }
                }
            }
        });

        // [Zero-Lag] Refs DOM cacheadas + cursor O(1) de subtítulos + throttle real de historial
        let _scrubberOsdEl = null;
        let _scrubberFillEl = null;
        let _scrubberThumbEl = null;
        let _scrubberTimeEl = null;
        let _lastScrubberSec = -1;
        _lastSavedHistorySec = -15;
        let _subCueCursor = 0;
        let _subOverlayEl = null;
        let _subCuePillEl = null;
        let _lastSubCueText = '';

        function updateScrubberUi(cur, dur, forceVisible) {
            if (!dur || dur <= 0 || !isFinite(dur)) return;
            if (!_scrubberOsdEl) _scrubberOsdEl = document.getElementById('playerOSD');
            if (!forceVisible && _scrubberOsdEl && _scrubberOsdEl.classList.contains('hidden')) return;
            const pct = Math.max(0, Math.min(100, (cur / dur) * 100));
            if (!_scrubberFillEl) _scrubberFillEl = document.getElementById('playScrubberFill');
            if (_scrubberFillEl) _scrubberFillEl.style.transform = `scaleX(${(pct / 100).toFixed(4)})`;
            if (!_scrubberThumbEl) _scrubberThumbEl = document.getElementById('scrubberThumbRail');
            if (_scrubberThumbEl) _scrubberThumbEl.style.transform = `translate3d(${pct.toFixed(2)}%, 0, 0)`;
            const curSecInt = Math.floor(cur);
            if (forceVisible || curSecInt !== _lastScrubberSec) {
                _lastScrubberSec = curSecInt;
                if (!_scrubberTimeEl) _scrubberTimeEl = document.getElementById('timeDisplay');
                if (_scrubberTimeEl) _scrubberTimeEl.textContent = `${formatTime(cur)} / ${formatTime(dur)}`;
            }
        }

        function findActiveSubtitleCueFast(cues, cur) {
            const len = cues.length;
            if (len === 0) return null;
            if (_subCueCursor >= len) _subCueCursor = 0;
            let c = cues[_subCueCursor];
            if (c && cur >= c.start && cur <= c.end) return c;
            // Avance secuencial O(1) amortizado
            if (c && cur > c.end) {
                while (_subCueCursor + 1 < len && cues[_subCueCursor].end < cur) {
                    _subCueCursor++;
                }
                c = cues[_subCueCursor];
                return (c && cur >= c.start && cur <= c.end) ? c : null;
            }
            // Retroceso/seek: búsqueda binaria O(log N)
            let lo = 0, hi = len - 1, ans = 0;
            while (lo <= hi) {
                const mid = (lo + hi) >> 1;
                if (cues[mid].start <= cur) {
                    ans = mid;
                    lo = mid + 1;
                } else {
                    hi = mid - 1;
                }
            }
            _subCueCursor = ans;
            c = cues[ans];
            return (c && cur >= c.start && cur <= c.end) ? c : null;
        }

        video.addEventListener('timeupdate', () => {
            if (typeof liveTvActiveIndex === 'number' && liveTvActiveIndex >= 0) return;
            const cur = video ? (video.currentTime || 0) : 0;
            const dur = getEffectiveVideoDuration();
            if (dur > 0) {
                updateScrubberUi(cur, dur, false);
            }

            // [Zero-Lag] Guardar progreso cada 15s reales (evita ráfagas de 4x localStorage.setItem por segundo)
            const curSecHist = Math.floor(cur);
            if (activeAnime && activeEpisode && dur > 0 && (curSecHist < _lastSavedHistorySec || (curSecHist - _lastSavedHistorySec) >= 15)) {
                _lastSavedHistorySec = curSecHist;
                recordEpisodeHistory(activeAnime, activeEpisode, cur, dur);
            }

            // [HyperBuffer v3 · Módulo C] Precarga T-45s del siguiente episodio (Anime / TMDB Direct / Torrent P2P)
            if (autoPlayNextEnabled && isCurrentPlaybackSeries() && !nextEpPrewarmedForCurrent) {
                const isGrowingPre = typeof isGrowingLiveStream === 'function' ? isGrowingLiveStream() : false;
                const remPre = dur - cur;
                if (!isGrowingPre && dur >= 600 && remPre <= 45.0 && remPre > 15.0) {
                    const fwdBuf = getForwardBufferSec(video);
                    if (fwdBuf >= 25 || remPre <= 28) {
                        nextEpPrewarmedForCurrent = true;
                        if (activeAnime && activeEpisode) {
                            const nextAnimeSlug = getCanonicalSlug(activeAnime.slug || activeAnime.id, activeAnime.title);
                            const nextAnimeEp = (Number(activeEpisode.episode) || 1) + 1;
                            if (nextAnimeSlug && nextAnimeSlug !== 'ninku') {
                                console.log('[HyperBuffer C] T-' + remPre.toFixed(0) + 's prewarm Anime ' + nextAnimeSlug + ' E' + nextAnimeEp);
                                triggerSoberanoPrebuffer({ kind: 'anime', slug: nextAnimeSlug, ep: nextAnimeEp });
                            }
                        } else if (currentTmdbPlaying && currentTmdbPlaying.item) {
                            const cItem = currentTmdbPlaying.item;
                            const curSeason = Number(currentTmdbPlaying.season) || 1;
                            const nextEpNum = (Number(currentTmdbPlaying.episode) || 1) + 1;
                            const tmdbId = cItem.id || cItem.tmdb_id;
                            if (currentTmdbPlaying.server === 'torrent_p2p') {
                                if (PROXY_BASE && tmdbId) {
                                    console.log('[HyperBuffer C] T-' + remPre.toFixed(0) + 's prewarm Torrent P2P S' + curSeason + 'E' + nextEpNum);
                                    fetch(PROXY_BASE + '/api/soberano/streams?id=' + encodeURIComponent(tmdbId) + '&type=tv&s=' + curSeason + '&e=' + nextEpNum)
                                        .then(function(r) { return r.json(); })
                                        .then(function(data) {
                                            if (data && data.mac_turbo_host) {
                                                window._activeMacTurboHost = data.mac_turbo_host;
                                            }
                                            const streams = (data && Array.isArray(data.streams)) ? data.streams : [];
                                            if (streams.length > 0) {
                                                window._prewarmedNextTorrent = { id: tmdbId, s: curSeason, e: nextEpNum, streams: streams, ts: Date.now() };
                                                let bestIdx = 0;
                                                const match1080 = streams.findIndex(function(st) { return (st.quality || '').indexOf('1080') !== -1 && (st.seeds || 0) > 2; });
                                                if (match1080 !== -1) bestIdx = match1080;
                                                const bestHash = (streams[bestIdx] && streams[bestIdx].infoHash) ? streams[bestIdx].infoHash : '';
                                                const macHost = window._activeMacTurboHost || (typeof liveTvMacTurboHost !== 'undefined' ? liveTvMacTurboHost : null);
                                                if (bestHash && macHost) {
                                                    fetch('http://' + macHost + ':9097/api/torrent/warm?hash=' + encodeURIComponent(bestHash)).catch(function() {});
                                                }
                                            }
                                        }).catch(function() {});
                                }
                            } else if (tmdbId) {
                                const nextTitle = cItem.title || cItem.name || '';
                                const nextOrigTitle = cItem.original_title || cItem.original_name || '';
                                const nextLang = cItem.original_language || 'en';
                                console.log('[HyperBuffer C] T-' + remPre.toFixed(0) + 's prewarm TMDB S' + curSeason + 'E' + nextEpNum);
                                triggerSoberanoPrebuffer({ kind: 'tmdb', id: tmdbId, type: 'tv', s: curSeason, e: nextEpNum, orig_lang: nextLang, title: nextTitle, orig_title: nextOrigTitle });
                                if (PROXY_BASE) {
                                    fetch(PROXY_BASE + '/api/subtitles/auto?id=' + encodeURIComponent(tmdbId) + '&type=tv&s=' + curSeason + '&e=' + nextEpNum + '&title=' + encodeURIComponent(nextTitle) + '&track=0').catch(function() {});
                                }
                            }
                        }
                    }
                }
            }

            // SOBERANO AUTOPLAY INTELIGENTE (Apple TV / Netflix): Detección proactiva de créditos y avance continuo
            // Restringido estrictamente a streams VOD no crecientes con duración real comprobada (>= 10 min) y tras haber visto al menos 8 min
            if (autoPlayNextEnabled && isCurrentPlaybackSeries() && !nextEpAutoTriggered && !nextEpCancelledForThisEpisode) {
                const isGrowing = typeof isGrowingLiveStream === 'function' ? isGrowingLiveStream() : false;
                if (!isGrowing && dur >= 600 && cur >= 480) {
                    const remaining = dur - cur;
                    // Créditos finales: si faltan 15 segundos o menos para el final, mostrar la cuenta regresiva Apple TV
                    if (remaining <= 15.0 && remaining > 2.0) {
                        if (!nextEpCountdownTimer) {
                            console.log(`[AUTOPLAY] Créditos finales detectados (restan ${remaining.toFixed(1)}s). Iniciando tarjeta Apple TV...`);
                            startNextEpisodeCountdown(Math.min(5, Math.max(2, Math.floor(remaining))));
                        }
                    } else if (remaining <= 2.0 && remaining >= 0) {
                        // Fin absoluto alcanzado: avanzar de inmediato
                        console.log(`[AUTOPLAY] Fin del episodio alcanzado (restan ${remaining.toFixed(1)}s). Avanzando ya...`);
                        triggerNextEpisodeNow();
                    }
                }
            }

            // SOBERANO SUBTITLES ENGINE (Zero-Lag): O(1) cursor + nodo persistente sin innerHTML ni layout reflow
            if (!_subOverlayEl) _subOverlayEl = document.getElementById('soberanoSubOverlay');
            const subOverlay = _subOverlayEl;
            if (!subtitlesEnabled || isBurnedTorrent() || !currentSubCues || currentSubCues.length === 0) {
                if (subOverlay && _lastSubCueText !== '') {
                    _lastSubCueText = '';
                    subOverlay.style.visibility = 'hidden';
                }
            } else if (subOverlay) {
                const activeCue = findActiveSubtitleCueFast(currentSubCues, cur);
                if (activeCue) {
                    if (_lastSubCueText !== activeCue.text) {
                        _lastSubCueText = activeCue.text;
                        if (!_subCuePillEl || !_subCuePillEl.parentNode) {
                            subOverlay.innerHTML = '';
                            _subCuePillEl = document.createElement('span');
                            _subCuePillEl.id = 'soberanoCuePill';
                            _subCuePillEl.className = 'cue-pill';
                            subOverlay.appendChild(_subCuePillEl);
                        }
                        _subCuePillEl.textContent = activeCue.text;
                        subOverlay.style.display = 'flex';
                        subOverlay.style.visibility = 'visible';
                    }
                } else if (_lastSubCueText !== '') {
                    _lastSubCueText = '';
                    subOverlay.style.visibility = 'hidden';
                }
            }
        });

        function seekScrubber(e) {
            if (serverMode === 'iframe' || !video) return;
            const dur = getEffectiveVideoDuration();
            if (!dur || dur <= 0) return;
            const rect = document.getElementById('scrubberContainer').getBoundingClientRect();
            const clickPos = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
            const target = clickPos * dur;
            video.currentTime = target;
            updateScrubberUi(target, dur);
            if (nextEpCountdownTimer && dur > 0 && (dur - target > 20)) {
                cancelNextEpisodeCountdown();
                nextEpAutoTriggered = false;
            }
        }

        function seekRelative(seconds) {
            if (serverMode === 'iframe' || !video) return;
            const dur = getEffectiveVideoDuration();
            const cur = video.currentTime || 0;
            const target = dur > 0 ? Math.max(0, Math.min(dur, cur + seconds)) : Math.max(0, cur + seconds);
            video.currentTime = target;
            if (dur > 0) updateScrubberUi(target, dur);
            if (nextEpCountdownTimer && dur > 0 && (dur - target > 20)) {
                cancelNextEpisodeCountdown();
                nextEpAutoTriggered = false;
            }
        }

        function formatTime(sec) {
            const s = Math.floor(sec || 0);
            const m = Math.floor(s / 60);
            const remS = s % 60;
            return `${m}:${String(remS).padStart(2, '0')}`;
        }

