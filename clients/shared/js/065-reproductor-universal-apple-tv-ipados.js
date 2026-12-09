        // ==========================================
        // J. REPRODUCTOR UNIVERSAL APPLE TV / IPADOS (3-LAYER FAILOVER)
        // ==========================================
        let playbackWatchdog = null;
        let directServersQueue = [];
        let currentServerIndex = 0;
        let currentSubCues = [];
        let subtitlesEnabled = false;
        let isSearchingAutoSub = false;
        let currentSubBlobUrl = null;
        let _lastSavedHistorySec = -15;
        let _subCueIdx = 0;
        let _subOverlayElCache = null;
        let _subPillElCache = null;
        let _subLastText = '';
        let _subLastVisible = false;

        // Feature-detect seguro de Web Worker Blob para hls.js (Chromium 68 / webOS)
        window._canUseHlsWorker = false;
        (function detectHlsWorkerSupport() {
            try {
                if (typeof Worker !== 'undefined' && typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
                    var wb = new Blob(['self.close();'], { type: 'application/javascript' });
                    var wu = URL.createObjectURL(wb);
                    var w = new Worker(wu);
                    w.terminate();
                    URL.revokeObjectURL(wu);
                    window._canUseHlsWorker = true;
                }
            } catch (eW) {
                window._canUseHlsWorker = false;
            }
        })();

        // P0 Zero-Lag: Modo rendimiento del reproductor (oculta Home + libera capas GPU)
        function enterPlayerPerfMode() {
            if (!document.body.classList.contains('player-active')) {
                window._prePlayerScrollY = window.scrollY || 0;
                document.body.classList.add('player-active');
            }
        }

        function exitPlayerPerfMode() {
            document.body.classList.remove('player-active');
            window.scrollTo(0, window._prePlayerScrollY || 0);
            if (window._continueRowDirty) {
                window._continueRowDirty = false;
                if (typeof renderContinueWatchingRow === 'function') {
                    renderContinueWatchingRow();
                }
            }
        }

        function _findActiveSubCue(cur) {
            if (!currentSubCues || currentSubCues.length === 0) return null;
            var len = currentSubCues.length;
            if (_subCueIdx < 0 || _subCueIdx >= len) _subCueIdx = 0;
            var c = currentSubCues[_subCueIdx];
            if (cur >= c.start && cur <= c.end) return c;
            if (cur > c.end) {
                while (_subCueIdx < len && currentSubCues[_subCueIdx].end < cur) {
                    _subCueIdx++;
                }
                if (_subCueIdx < len) {
                    c = currentSubCues[_subCueIdx];
                    if (cur >= c.start && cur <= c.end) return c;
                }
                return null;
            }
            // Retroceso / seek hacia atrás: búsqueda binaria O(log n)
            var lo = 0;
            var hi = _subCueIdx;
            while (lo < hi) {
                var mid = (lo + hi) >> 1;
                if (currentSubCues[mid].end < cur) {
                    lo = mid + 1;
                } else {
                    hi = mid;
                }
            }
            _subCueIdx = lo;
            if (_subCueIdx < len) {
                c = currentSubCues[_subCueIdx];
                if (cur >= c.start && cur <= c.end) return c;
            }
            return null;
        }

        function _setSubOverlayCue(activeCue) {
            if (!_subOverlayElCache) {
                _subOverlayElCache = document.getElementById('soberanoSubOverlay');
            }
            var ov = _subOverlayElCache;
            if (!ov) return;
            if (!_subPillElCache || _subPillElCache.parentNode !== ov) {
                var existing = document.getElementById('soberanoCuePill');
                if (existing && existing.parentNode === ov) {
                    _subPillElCache = existing;
                } else {
                    while (ov.firstChild) ov.removeChild(ov.firstChild);
                    var span = document.createElement('span');
                    span.id = 'soberanoCuePill';
                    span.className = 'cue-pill';
                    ov.appendChild(span);
                    _subPillElCache = span;
                }
                ov.style.display = 'flex';
            }
            if (activeCue && activeCue.text) {
                if (_subLastText !== activeCue.text) {
                    _subPillElCache.textContent = activeCue.text;
                    _subLastText = activeCue.text;
                }
                if (!_subLastVisible) {
                    ov.style.visibility = 'visible';
                    _subLastVisible = true;
                }
            } else {
                if (_subLastVisible || ov.style.visibility !== 'hidden') {
                    ov.style.visibility = 'hidden';
                    _subLastVisible = false;
                }
                _subLastText = '';
            }
        }

        function resetMediaHardware() {
            window._playerSessionId = (window._playerSessionId || 0) + 1;
            clearTimeout(playbackWatchdog);
            if (hlsPlayer) {
                try { hlsPlayer.stopLoad(); } catch (e) {}
                try { hlsPlayer.detachMedia(); } catch (e) {}
                try { hlsPlayer.destroy(); } catch (e) {}
                hlsPlayer = null;
            }
            if (video) {
                var prevBlobUrl = '';
                try {
                    if (video.currentSrc && video.currentSrc.indexOf('blob:') === 0) prevBlobUrl = video.currentSrc;
                    else if (video.src && video.src.indexOf('blob:') === 0) prevBlobUrl = video.src;
                } catch (eB) {}
                try { video.pause(); } catch (e) {}
                if (video._currentOnLoadedMeta) {
                    try { video.removeEventListener('loadedmetadata', video._currentOnLoadedMeta); } catch (e) {}
                    video._currentOnLoadedMeta = null;
                }
                video.onerror = null;
                video.onplaying = null;
                Array.from(video.querySelectorAll('track')).forEach(t => t.remove());
                try {
                    if ('srcObject' in video) video.srcObject = null;
                    video.removeAttribute('src');
                    video.src = '';
                    video.load();
                } catch (e) {}
                if (prevBlobUrl) {
                    try { URL.revokeObjectURL(prevBlobUrl); } catch (eRev) {}
                }
            }
            if (fallbackIframe) {
                fallbackIframe.style.display = 'none';
                fallbackIframe.src = 'about:blank';
            }
            if (typeof PROXY_BASE === 'string' && PROXY_BASE) {
                try { fetch(PROXY_BASE + '/api/player/reset', { cache: 'no-store' }).catch(function () {}); } catch (eRst) {}
            }
        }

        // Persistencia e Inferencia de Subtítulos (Apple TV / Netflix)
        // Si el usuario activa subtítulos en un capítulo, persisten automáticamente en los siguientes.
        let userSubtitlePreference = localStorage.getItem('soberano_subtitles_user_pref') === 'true';

        function setUserSubtitlePreference(enabled) {
            userSubtitlePreference = !!enabled;
            try {
                localStorage.setItem('soberano_subtitles_user_pref', userSubtitlePreference ? 'true' : 'false');
            } catch(e) {}
        }

        function shouldAutoEnableSubtitles() {
            return userSubtitlePreference || (localStorage.getItem('soberano_subtitles_user_pref') === 'true');
        }

        function updateSubButtonsUI(state = 'off', customPillText = null) {
            const btn = document.getElementById('btnSubToggle');
            const txt = document.getElementById('subStatusText');
            const pill = document.getElementById('btnAutoSubPill');
            const btnTrack = document.getElementById('btnSubTrackSwitch');
            const trackText = document.getElementById('subTrackText');

            const totalTracks = (availableSpanishSubs && availableSpanishSubs.length) ? availableSpanishSubs.length : (currentSubCues && currentSubCues.length > 0 ? 1 : 0);

            if (state === 'loading') {
                if (btn) btn.classList.add('active-sub');
                if (txt) txt.textContent = '...';
                if (pill) {
                    pill.classList.add('active');
                    pill.innerHTML = `<i class="fa fa-spinner fa-spin"></i> Buscando ES...`;
                }
                return;
            }

            if (state === 'on' || subtitlesEnabled) {
                if (btn) btn.classList.add('active-sub');
                if (txt) txt.textContent = 'ES';
                if (pill) {
                    pill.classList.add('active');
                    const pillLabel = customPillText || (totalTracks > 1 ? `Sub ES (${currentSpanishSubIndex + 1}/${totalTracks})` : 'Sub ES Activo');
                    pill.innerHTML = `<i class="fa fa-check-circle"></i> ${pillLabel}`;
                }
                if (btnTrack) {
                    btnTrack.style.display = totalTracks > 1 ? 'inline-flex' : 'none';
                    if (trackText) trackText.textContent = `Pista ${currentSpanishSubIndex + 1}/${totalTracks}`;
                }
            } else {
                if (btn) btn.classList.remove('active-sub');
                if (txt) txt.textContent = 'OFF';
                if (pill) {
                    pill.classList.remove('active');
                    pill.innerHTML = `<i class="fa fa-closed-captioning"></i> +Sub ES`;
                }
                if (btnTrack) {
                    btnTrack.style.display = 'none';
                }
            }
        }

