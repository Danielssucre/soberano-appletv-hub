        // ==========================================
        // B. INICIALIZACIÓN
        // ==========================================
        window.addEventListener('DOMContentLoaded', () => {
            initClock();
            initHeroShowcase();
            renderContinueWatchingRow();
            renderVaultRow();
            fetchPopularRow();
            fetchRecentRow();
            renderCriticaRow();
            syncFullVaultLibrary();
            initExploreCatalog();
            initAutoSyncCatalogs();
            initKeyboardShortcuts();
            initMomentumScrollEnhancers();
            applyQualityFilterUI();
            initAirPlay();
            initMobilePlayerTouchGestures();

            updateAutoPlayButtonUI();

            // [HyperBuffer v3 · B.2] Buscador Global: precarga predictiva al enfocar resultados (debounce 450ms)
            const searchGridEl = document.getElementById('searchResultsGrid');
            if (searchGridEl) {
                searchGridEl.addEventListener('focusin', function(ev) {
                    var target = ev && ev.target;
                    var card = (target && target.closest) ? target.closest('.tv-poster-card, .tv-card, .catalog-card') : null;
                    if (card && card._prebufferParams) {
                        var p = Object.assign({}, card._prebufferParams);
                        if (p.kind === 'anime' && p.slug) {
                            p.ep = resolveNextAnimePrebufferEp(p.slug);
                        }
                        scheduleIntentPrebuffer(p, 450);
                    }
                });
            }

            // Auto-play siguiente episodio al terminar video (estilo Apple TV / Netflix con cuenta regresiva interactiva)
            if (video) {
                video.addEventListener('ended', () => {
                    console.log('[AUTOPLAY] Evento video "ended" nativo recibido');
                    if (autoPlayNextEnabled && isCurrentPlaybackSeries()) {
                        triggerNextEpisodeNow();
                    } else if (isCurrentPlaybackSeries()) {
                        showToast('Episodio completado. Usa Sig para avanzar.');
                    }
                });
            }
        });

        // Reloj Apple TV
        function initClock() {
            const clockEl = document.getElementById('liveClock');
            if (!clockEl) return;
            let lastTimeStr = '';
            function update() {
                const pm = document.getElementById('playerModal');
                if (pm && pm.classList.contains('active')) return;
                const now = new Date();
                const h = String(now.getHours()).padStart(2, '0');
                const m = String(now.getMinutes()).padStart(2, '0');
                const str = `${h}:${m}`;
                if (str !== lastTimeStr) {
                    lastTimeStr = str;
                    clockEl.textContent = str;
                }
            }
            setInterval(update, 5000);
            update();
        }

