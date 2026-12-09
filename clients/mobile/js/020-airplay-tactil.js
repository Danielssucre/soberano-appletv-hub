        // [Panteón · solo iPad/móvil] Extraído de clients/shared; no se incluye en el build de la TV.
        // ==========================================
        // SOBERANO AIRPLAY & MOBILE ENGINE ($0 USD)
        // ==========================================
        function initAirPlay() {
            const vid = document.getElementById('nativeVideo');
            const btn = document.getElementById('btnAirPlay');
            if (!vid || !btn) return;

            // Asegurar atributos de AirPlay en WebKit
            vid.setAttribute('x-webkit-airplay', 'allow');
            vid.setAttribute('airplay', 'allow');

            // Monitorear cuando AirPlay se conecta o desconecta a un receptor inalámbrico
            vid.addEventListener('webkitcurrentplaybacktargetiswirelesschanged', () => {
                const isWireless = !!vid.webkitCurrentPlaybackTargetIsWireless;
                console.log('[AIRPLAY] Estado receptor inalámbrico cambiado:', isWireless);
                if (isWireless) {
                    showToast('📺 Transmitiendo en pantalla con AirPlay');
                    btn.classList.add('airplay-active');
                    enforceSpanishTracks(vid);
                    // Re-bind diferido: la TV LG tarda ~1-4s en enganchar la sesión AirPlay; un toggle
                    // disabled->showing ANTES de eso se pierde. Se repite cuando el receptor ya está activo.
                    scheduleAirPlaySubtitleRebind(vid);
                    if (subtitlesEnabled && !vid.src.includes('/api/torrent/hls/')) {
                        syncAirPlayHlsSubtitleManifest();
                    }
                } else {
                    btn.classList.remove('airplay-active');
                    enforceSpanishTracks(vid);
                }
            });

            if (window.WebKitPlaybackTargetAvailabilityEvent) {
                vid.addEventListener('webkitplaybacktargetavailabilitychanged', (event) => {
                    if (event.availability === 'available') {
                        btn.style.display = 'inline-flex';
                    } else {
                        btn.style.display = 'none';
                    }
                });
            } else if (typeof vid.webkitShowPlaybackTargetPicker === 'function') {
                btn.style.display = 'inline-flex';
            }
        }

        function triggerAirPlay() {
            const vid = document.getElementById('nativeVideo');
            if (vid && typeof vid.webkitShowPlaybackTargetPicker === 'function') {
                vid.webkitShowPlaybackTargetPicker();
            } else {
                showToast('AirPlay activo para Safari en iPhone, iPad y Mac');
            }
        }

        let lastTouchTime = 0;
        let lastTouchX = 0;
        function initMobilePlayerTouchGestures() {
            const playerModal = document.getElementById('playerModal');
            if (!playerModal) return;

            playerModal.addEventListener('touchstart', (e) => {
                if (e.target.closest('.player-bottom-controls') || e.target.closest('.player-header-osd') || e.target.closest('.sheet-server-picker') || e.target.closest('button')) {
                    return;
                }

                const now = Date.now();
                const tapInterval = now - lastTouchTime;
                const touch = e.changedTouches[0];
                const touchX = touch.clientX;
                const screenWidth = window.innerWidth;

                if (tapInterval < 320 && tapInterval > 0) {
                    e.preventDefault();
                    if (touchX < screenWidth * 0.38) {
                        seekRelative(-10);
                        showToast('⏪ -10s');
                    } else if (touchX > screenWidth * 0.62) {
                        seekRelative(10);
                        showToast('⏩ +10s');
                    } else {
                        togglePlayPause();
                    }
                } else {
                    handlePlayerUserActivity();
                }
                lastTouchTime = now;
                lastTouchX = touchX;
            }, { passive: false });
        }

