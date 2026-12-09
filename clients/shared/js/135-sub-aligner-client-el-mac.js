        // ==============================================================================
        // SUB-ALIGNER CLIENT: el Mac sincroniza el subtitulo con el audio real del stream (Whisper)
        // y lo publica en el TV; aqui se detecta y se aplica en caliente (sin cortar la reproduccion).
        // ==============================================================================
        let currentSubAligned = false;
        let tmdbAligning = false;
        let alignPollKey = null;
        let alignPollTimer = null;
        let alignLastVersion = 0;

        function stopAlignmentPolling() {
            alignPollKey = null;
            clearTimeout(alignPollTimer);
        }

        function startAlignmentPolling(item, type, s, e) {
            clearTimeout(alignPollTimer);
            alignLastVersion = 0;
            const myKey = `${type}_${item.id}_${s}_${e}`;
            alignPollKey = myKey;
            showToast('🎯 Sincronizando subtítulos con el audio… se activarán solos');
            const tick = async () => {
                const modal = document.getElementById('playerModal');
                if (alignPollKey !== myKey || !modal || !modal.classList.contains('active')) return;
                let again = true;
                try {
                    const r = await fetch(`${PROXY_BASE}/api/align_status?type=${type}&id=${item.id}&s=${s}&e=${e}`, { cache: 'no-store' });
                    const st = await r.json();
                    if (alignPollKey !== myKey) return;
                    if (st.pushed && st.local && st.url && (st.version || 0) > alignLastVersion) {
                        alignLastVersion = st.version || 1;
                        await applyAlignedSub(`${st.url}?v=${alignLastVersion}`, item, st.stage);
                    }
                    if (st.state === 'done') again = false;
                    if (st.state === 'error') {
                        again = false;
                        showToast('⚠️ No se pudo sincronizar automáticamente: ' + (st.note || 'error') + ' — usa 🔴/🔵 del mando para ajustar');
                    }
                    if (st.state === 'unavailable') again = false;
                } catch (err) { /* reintentar */ }
                if (again) alignPollTimer = setTimeout(tick, 15000);
            };
            alignPollTimer = setTimeout(tick, 6000);
        }

        async function applyAlignedSub(url, item, stage) {
            const r = await fetch(url, { cache: 'no-store' });
            if (!r.ok) return;
            const cues = parseVTT(await r.text());
            if (!cues.length) return;
            const hadCues = currentSubCues && currentSubCues.length > 0;
            currentSubAligned = true;
            let off = 0.0;
            try {
                const sv = parseFloat(localStorage.getItem('sub_offset_al_tmdb_' + item.id));
                if (!isNaN(sv)) off = sv;
            } catch (e0) {}
            currentSubSyncOffset = off;
            if (off !== 0.0) cues.forEach(c => { c.start = Math.max(0, c.rawStart + off); c.end = Math.max(0, c.rawEnd + off); });
            currentSubCues = cues;
            const badge = document.getElementById('subSyncBadge');
            if (badge) badge.textContent = (off >= 0 ? '+' : '') + off.toFixed(1) + 's';
            if (!hadCues) {
                subtitlesEnabled = true;
                const ov = document.getElementById('soberanoSubOverlay');
                if (ov) ov.style.display = 'flex';
                const btnSub = document.getElementById('btnSubToggle');
                if (btnSub) btnSub.classList.add('active-sub');
                const txtSub = document.getElementById('subStatusText');
                if (txtSub) txtSub.textContent = 'ES';
            }
            showToast(stage === 'final' ? '✅ Subtítulos sincronizados con el audio' : '🎯 Subtítulos pre-sincronizados — afinando…');
            console.log(`[SOBERANO ALIGN] aplicado (${stage}) ${cues.length} lineas`);
        }

        function setSubSyncOffset(offset) {
            currentSubSyncOffset = Math.round(offset * 10) / 10;
            const offsetStr = (currentSubSyncOffset >= 0 ? '+' : '') + currentSubSyncOffset.toFixed(1) + 's';
            
            const badge = document.getElementById('subSyncBadge');
            if (badge) badge.textContent = offsetStr;

            if (currentSubCues && currentSubCues.length > 0) {
                currentSubCues.forEach(c => {
                    const bStart = (typeof c.rawStart !== 'undefined') ? c.rawStart : c.start;
                    const bEnd = (typeof c.rawEnd !== 'undefined') ? c.rawEnd : c.end;
                    c.start = Math.max(0, bStart + currentSubSyncOffset);
                    c.end = Math.max(0, bEnd + currentSubSyncOffset);
                });
            }

            // Persistencia automática en el televisor
            try {
                const id = currentTmdbPlaying ? `${currentSubAligned ? 'sub_offset_al_tmdb_' : 'sub_offset_tmdb_'}${currentTmdbPlaying.item.id}` : (activeAnime ? `sub_offset_anime_${activeAnime.id}` : null);
                if (id) localStorage.setItem(id, currentSubSyncOffset);
            } catch(e){}

            showSubSyncToast(offsetStr);
            if (isBurnedTorrent()) scheduleBurnedResync();
        }

        function adjustSubSync(delta) {
            setSubSyncOffset(currentSubSyncOffset + delta);
        }

        function showSubSyncToast(offsetStr) {
            let hud = document.getElementById('soberanoSubSyncHud');
            if (!hud) {
                hud = document.createElement('div');
                hud.id = 'soberanoSubSyncHud';
                hud.style.cssText = 'position:fixed; top:36px; left:50%; transform:translateX(-50%); z-index:99999; background:rgba(22,22,26,0.92); border:1px solid rgba(255,255,255,0.18); border-radius:20px; padding:10px 24px; color:#fff; font-family:-apple-system, sans-serif; font-size:17px; font-weight:700; display:flex; align-items:center; gap:12px; box-shadow:0 8px 32px rgba(0,0,0,0.8); pointer-events:none; transition:opacity 0.25s ease; backdrop-filter:blur(16px);';
                document.body.appendChild(hud);
            }
            hud.innerHTML = `<span style="color:#30d158; font-size:20px;">⏱️</span> Sincronización Subtítulos: <span style="color:#0a84ff; font-weight:800; font-size:19px;">${offsetStr}</span> <span style="font-size:12px; color:#aaa; margin-left:8px;">(🔴 -0.5s | 🔵 +0.5s | 🟢 0s)</span>`;
            hud.style.opacity = '1';
            hud.style.display = 'flex';
            clearTimeout(window.__subSyncHudTimer);
            window.__subSyncHudTimer = setTimeout(() => {
                if (hud) hud.style.opacity = '0';
            }, 2500);
        }

        async function switchSpanishSubTrack() {
            const total = (availableSpanishSubs && availableSpanishSubs.length) ? availableSpanishSubs.length : 1;
            const nextIdx = (currentSpanishSubIndex + 1) % Math.max(1, total);
            await autoSearchAndAnchorSpanishSub(nextIdx);
        }

        function isBurnedTorrent() {
            if (!currentTmdbPlaying) return false;
            if (currentTmdbPlaying.burned) return true;
            if (directServersQueue && directServersQueue[currentServerIndex]) {
                const sUrl = directServersQueue[currentServerIndex].url || '';
                if (sUrl.includes('burn=1')) return true;
            }
            return false;
        }
        function isSoberanoTorrentPlaying() {
            return !!(currentTmdbPlaying && currentTmdbPlaying.server === 'torrent_p2p');
        }

        // Recarga el HLS del torrent con (burn=1) o sin (burn=0) subtítulos quemados en el video.
        // El texto va en los píxeles, por eso viaja por AirPlay hasta la TV (LG descarta las pistas de texto).
        let __burnReloading = false;
        async function reloadSoberanoVariant(burn, reason) {
            if (!isSoberanoTorrentPlaying() || !currentTmdbPlaying.playQuery || __burnReloading) return;
            __burnReloading = true;
            const keepT = video ? (video.currentTime || 0) : 0;
            try {
                showToast(burn ? '💬 Activando subtítulos en español…' : '💬 Desactivando subtítulos del video…');
                let baseQuery = currentTmdbPlaying.playQuery;
                if (burn) {
                    baseQuery = baseQuery.replace(/&is_es=1\b/g, '&is_es=0') + '&force_sub=1';
                }
                const url = `${baseQuery}&burn=${burn ? 1 : 0}&off=${currentSubSyncOffset || 0}`;
                const resp = await fetch(url, { cache: 'no-store' });
                const data = await resp.json();
                if (!data || data.status !== 'ok' || !data.direct_stream_url) throw new Error((data && data.message) || 'sin respuesta');
                currentTmdbPlaying.burned = !!data.burned;
                subtitlesEnabled = false;
                updateSubButtonsUI(data.burned ? 'on' : 'off');
                renderActiveSubCueNow();
                enforceSpanishTracks(video);
                directServersQueue[0].url = data.direct_stream_url;
                tmdbDirectStreamUrl = data.direct_stream_url;
                await executeTmdbDirectPlayback(0, keepT);
                if (burn && !data.burned) {
                    // Fallback limpio a overlay DOM instantáneo si no se quemaron en el video
                    autoSearchAndAnchorSpanishSub(0);
                }
            } catch (eRel) {
                console.warn('[BURN] reload falló:', eRel);
                if (burn) {
                    autoSearchAndAnchorSpanishSub(0);
                } else {
                    showToast('⚠️ No se pudo cambiar los subtítulos: ' + (eRel.message || eRel));
                }
            }
            __burnReloading = false;
        }
        let __burnResyncTimer = null;
        function scheduleBurnedResync() {
            clearTimeout(__burnResyncTimer);
            __burnResyncTimer = setTimeout(() => reloadSoberanoVariant(true, 'sync'), 1500);
        }

        let __airplayRebindTimers = [];
        function enforceSpanishTracks(videoEl) {
            // SOBERANO AIRPLAY 2 NATIVE SUBTITLE BRIDGE & ANTI-DUPLICIDAD:
            if (hlsPlayer) {
                hlsPlayer.subtitleDisplay = false;
                if (typeof hlsPlayer.subtitleTrack !== 'undefined') hlsPlayer.subtitleTrack = -1;
            }
            if (!videoEl || !videoEl.textTracks) return;

            const overlayEl = document.getElementById('soberanoSubOverlay');
            const isWirelessAirPlay = !!(videoEl.webkitCurrentPlaybackTargetIsWireless);

            if (isBurnedTorrent()) {
                // Subtítulos ya quemados en los píxeles: silenciar absolutamente toda pista de texto y overlay DOM
                for (let i = 0; i < videoEl.textTracks.length; i++) videoEl.textTracks[i].mode = 'disabled';
                if (overlayEl) {
                    overlayEl.style.display = 'none';
                    overlayEl.removeAttribute('data-active-text');
                    overlayEl.innerHTML = '';
                }
                return;
            }

            for (let i = 0; i < videoEl.textTracks.length; i++) {
                const tr = videoEl.textTracks[i];
                if (tr.language === 'es' || tr.label === 'Español' || tr.id === 'soberanoNativeEsTrack') {
                    if (subtitlesEnabled) {
                        // REGLA INMUTABLE ANTI-DUPLICIDAD:
                        // Solo 'showing' si es transmisión inalámbrica AirPlay hacia una TV externa (donde no llega el DOM).
                        // En la pantalla local (LG TV, iPad, Mac), la pista DEBE estar 'hidden' para que el motor
                        // no pinte subtítulos dobles mientras `#soberanoSubOverlay` renderiza la pastilla oficial.
                        tr.mode = isWirelessAirPlay ? 'showing' : 'hidden';
                    } else {
                        tr.mode = 'disabled';
                    }
                } else if (!isWirelessAirPlay) {
                    tr.mode = 'disabled';
                }
            }

            if (isWirelessAirPlay && subtitlesEnabled && overlayEl) {
                // Al transmitir por AirPlay, la TV remota pinta el WebVTT nativo: ocultar overlay local
                overlayEl.style.display = 'none';
                overlayEl.removeAttribute('data-active-text');
                overlayEl.innerHTML = '';
            }
        }
        if (typeof video !== 'undefined' && video) {
            video.addEventListener('loadedmetadata', () => enforceSpanishTracks(video));
            video.addEventListener('webkitbeginfullscreen', () => enforceSpanishTracks(video));
            video.addEventListener('webkitendfullscreen', () => enforceSpanishTracks(video));
            video.addEventListener('webkitcurrentplaybacktargetiswirelesschanged', () => enforceSpanishTracks(video));
            if (video.textTracks) {
                video.textTracks.addEventListener('addtrack', () => enforceSpanishTracks(video));
            }
        }
    
        function triggerSubUpload() {
            const input = document.getElementById('subFileInput');
            if (input) input.click();
        }

        async function handleSubFileSelected(e) {
            const file = e.target.files && e.target.files[0];
            if (!file) return;
            showToast(`Subiendo subtítulo: ${file.name}...`);
            try {
                const text = await file.text();
                const resp = await fetch(`${PROXY_BASE}/api/subtitles/upload`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ name: file.name, content: text })
                });
                const data = await resp.json();
                if (data.status === 'ok') {
                    const fullUrl = window.location.origin + data.url;
                    currentCustomSub = fullUrl;
                    window.isUserUploadedSub = true;
                    showToast('✅ Subtítulo en español activado');
                    if (currentTmdbPlaying) {
                        launchTmdbPlayback(currentTmdbPlaying.item, currentTmdbPlaying.season, currentTmdbPlaying.episode, currentTmdbPlaying.server, fullUrl);
                    } else if (serverMode === 'native' && video) {
                        Array.from(video.querySelectorAll('track')).forEach(t => t.remove());
                        const track = document.createElement('track');
                        track.kind = 'subtitles';
                        track.srclang = 'es';
                        track.label = 'Español (Subido)';
                        track.default = true;
                        track.src = fullUrl;
                        video.appendChild(track);
                    }
                } else {
                    showToast('Error procesando subtítulo: ' + (data.message || 'Desconocido'));
                }
            } catch(err) {
                showToast('Error subiendo archivo: ' + err.message);
            }
        }

        function recordTmdbHistory(item, type, season, episode) {
            let hist = getPlaybackHistory();
            const id = `tmdb_${type}_${item.id}`;
            hist = hist.filter(h => !(h.animeId === id && h.episode === (episode || 1)));
            const poster = item.poster_path ? (item.poster_path.startsWith('http') ? item.poster_path : `https://image.tmdb.org/t/p/w500${item.poster_path}`) : getCanonicalPoster('', item.title || item.name);
            hist.unshift({
                animeId: id,
                tmdbId: item.id,
                mediaType: type,
                title: item.title || item.name,
                epTitle: season ? `Temporada ${season} • Ep. ${episode}` : 'Película Completa',
                season: season,
                episode: episode || 1,
                thumb: poster,
                progressPct: 15,
                currentTime: 100,
                duration: 1200
            });
            if (hist.length > 8) hist = hist.slice(0, 8);
            savePlaybackHistory(hist);
            const pModalHist = document.getElementById('playerModal');
            if (pModalHist && pModalHist.classList.contains('active')) {
                window._continueRowDirty = true;
            } else {
                renderContinueWatchingRow();
            }
        }


