        // ========================================================
        // 2D SPATIAL NAVIGATION ENGINE (tvOS / Apple TV & Netflix)
        // High-Performance Euclidean Nearest-Neighbor for Smart TVs
        // ========================================================
        const SpatialNav = {
            focusableSelector: '.nav-item, .tv-card, .tv-poster-card, .catalog-card, .ep-row-card, .soberano-torrent-item, .btn-apple-primary, .btn-apple-secondary, .btn-ctrl, .season-tab, .filter-pill, .type-pill, .genre-chip, .btn-page-nav, .sheet-close-btn, .search-close-x, button, input, textarea, [tabindex="0"]',

            getActiveContext() {
                const swarmModal = document.getElementById('soberanoSwarmModal');
                const sheetOverlay = document.getElementById('sheetOverlay');
                const playerModal = document.getElementById('playerModal');
                const searchModal = document.getElementById('searchModal');

                if (swarmModal && swarmModal.classList.contains('active')) return swarmModal;
                if (sheetOverlay && sheetOverlay.classList.contains('active')) return sheetOverlay;
                if (playerModal && playerModal.classList.contains('active')) return playerModal;
                if (searchModal && searchModal.classList.contains('active')) return searchModal;
                return document.body;
            },

            getFocusableElements() {
                const root = this.getActiveContext();
                let elements = [];
                if (root === document.body) {
                    const hdr = document.querySelector('header');
                    if (hdr) elements.push(...hdr.querySelectorAll(this.focusableSelector));
                    const secCont = document.getElementById('sectionContinue');
                    if (secCont && secCont.style.display !== 'none') elements.push(...secCont.querySelectorAll(this.focusableSelector));
                    const secHero = document.getElementById('heroShowcaseSection');
                    if (secHero && secHero.style.display !== 'none') elements.push(...secHero.querySelectorAll(this.focusableSelector));
                    const views = ['viewAnime', 'viewMovies', 'viewSeries', 'viewSoberano', 'viewLiveTv'];
                    for (let i = 0; i < views.length; i++) {
                        const v = document.getElementById(views[i]);
                        if (v && v.style.display !== 'none') {
                            elements.push(...v.querySelectorAll(this.focusableSelector));
                        }
                    }
                } else {
                    elements = Array.from(root.querySelectorAll(this.focusableSelector));
                }
                const out = [];
                for (let i = 0; i < elements.length; i++) {
                    const el = elements[i];
                    if (el.disabled || el.getAttribute('aria-hidden') === 'true') continue;
                    if (el.offsetParent === null && el !== document.activeElement) continue;
                    if (el.parentElement && el.parentElement.closest('.tv-card, .tv-poster-card, .catalog-card, .ep-row-card, .soberano-torrent-item, .livetv-card')) continue;
                    const rect = el.getBoundingClientRect();
                    if (rect.width > 5 && rect.height > 5) {
                        el._navRect = rect;
                        out.push(el);
                    }
                }
                return out;
            },

            getCenter(rect) {
                return {
                    x: rect.left + rect.width / 2,
                    y: rect.top + rect.height / 2
                };
            },

            navigate(direction) {
                const candidates = this.getFocusableElements();
                if (!candidates.length) return;

                const active = document.activeElement;
                if (!active || !candidates.includes(active)) {
                    const first = candidates.find(el => 
                        el.classList.contains('tv-poster-card') ||
                        el.classList.contains('tv-card') || 
                        el.classList.contains('catalog-card') || 
                        el.classList.contains('ep-row-card') ||
                        el.classList.contains('soberano-torrent-item') ||
                        el.classList.contains('season-tab') || 
                        el.classList.contains('btn-apple-primary')
                    ) || candidates.find(el => el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA') || candidates[0];
                    if (first) this.focusElement(first);
                    return;
                }

                const currentRect = active._navRect || active.getBoundingClientRect();
                const currentCenter = this.getCenter(currentRect);
                const isVert = (direction === 'down' || direction === 'up');

                const pickBest = (pool, strictAxis) => {
                    let best = null;
                    let bestScore = Infinity;
                    for (let i = 0; i < pool.length; i++) {
                        const cand = pool[i];
                        if (cand === active) continue;
                        const rect = cand._navRect || cand.getBoundingClientRect();
                        const center = this.getCenter(rect);
                        const dx = center.x - currentCenter.x;
                        const dy = center.y - currentCenter.y;

                        let ok = false;
                        let primaryDist = 0;
                        let secondaryDist = 0;

                        if (direction === 'right') {
                            const sameRow = Math.min(rect.bottom, currentRect.bottom) - Math.max(rect.top, currentRect.top) > -10;
                            ok = (strictAxis ? (sameRow && center.x > currentCenter.x + 8) : dx > 12);
                            primaryDist = dx;
                            secondaryDist = Math.abs(dy);
                        } else if (direction === 'left') {
                            const sameRow = Math.min(rect.bottom, currentRect.bottom) - Math.max(rect.top, currentRect.top) > -10;
                            ok = (strictAxis ? (sameRow && center.x < currentCenter.x - 8) : dx < -12);
                            primaryDist = Math.abs(dx);
                            secondaryDist = Math.abs(dy);
                        } else if (direction === 'down') {
                            ok = strictAxis ? (rect.top >= currentRect.bottom - 14 && dy > 10) : (dy > 16);
                            primaryDist = dy;
                            secondaryDist = Math.abs(dx);
                        } else if (direction === 'up') {
                            ok = strictAxis ? (rect.bottom <= currentRect.top + 14 && dy < -10) : (dy < -16);
                            primaryDist = Math.abs(dy);
                            secondaryDist = Math.abs(dx);
                        }

                        if (ok) {
                            const score = isVert
                                ? (primaryDist * 1.0 + secondaryDist * 1.6)
                                : (primaryDist * 1.0 + secondaryDist * 2.5);
                            if (score < bestScore) {
                                bestScore = score;
                                best = cand;
                            }
                        }
                    }
                    return best;
                };

                // Pasada 1: estricta por fila/columna (jamás salta de lado al bajar, ni de fila al ir a los lados)
                let bestCandidate = pickBest(candidates, true);
                // Pasada 2 (solo vertical): si no hay nada en la misma columna estricta, buscar en la fila siguiente/anterior
                if (!bestCandidate && isVert) {
                    bestCandidate = pickBest(candidates, false);
                }

                if (bestCandidate) {
                    this.focusElement(bestCandidate);
                }
            },

            focusElement(el, forceScroll = false) {
                if (!el) return;
                
                // Limpiar clase anterior en el DOM
                document.querySelectorAll('.tv-focused').forEach(node => {
                    if (node !== el) node.classList.remove('tv-focused');
                });

                el.classList.add('tv-focused');
                try {
                    el.focus({ preventScroll: true });
                } catch(e) {}

                // Desplazamiento y centrado fluido sin doble animación (evita tirones en webOS)
                if (!FocusManager.isPointerMode || forceScroll) {
                    const isTvDevice = !!(window.webOS || navigator.userAgent.includes('Web0S'));
                    const scrollMode = isTvDevice ? 'auto' : 'smooth';
                    const shelf = el.closest('.shelf-track, .shelf-scroll, .genres-track, .catalog-filter-bar, .season-tabs-row');
                    if (shelf) {
                        const shelfRect = shelf.getBoundingClientRect();
                        const elRect = el.getBoundingClientRect();
                        const targetLeft = shelf.scrollLeft + (elRect.left - shelfRect.left) - (shelfRect.width / 2) + (elRect.width / 2);
                        shelf.scrollTo({ left: targetLeft, behavior: scrollMode });
                    }

                    const scrollParent = el.closest('.search-results-grid, .episodes-list, #soberanoTorrentList, .sheet-body');
                    if (scrollParent) {
                        const pRect = scrollParent.getBoundingClientRect();
                        const eRect = el.getBoundingClientRect();
                        if (eRect.top < pRect.top + 16 || eRect.bottom > pRect.bottom - 16) {
                            const delta = (eRect.top - pRect.top) - (pRect.height / 2) + (eRect.height / 2);
                            scrollParent.scrollBy({ top: delta, behavior: scrollMode });
                        }
                    } else {
                        const rect = el.getBoundingClientRect();
                        const vh = window.innerHeight || document.documentElement.clientHeight;
                        if (rect.top < 100 || rect.bottom > vh - 100) {
                            const deltaY = rect.top - (vh / 2) + (rect.height / 2);
                            window.scrollBy({ top: deltaY, behavior: scrollMode });
                        }
                    }
                }
            }
        };

        // Teclado Magic Keyboard / Apple Remote / Smart TV D-Pad & Magic Remote Pointer
        function initKeyboardShortcuts() {
            if (window.webOS || navigator.userAgent.includes('Web0S')) {
                document.body.classList.add('webos-tv');
            }
            let lastRealMouseMove = 0;
            window.addEventListener('mousemove', () => { lastRealMouseMove = Date.now(); }, { passive: true });
            // Soporte Híbrido: Magic Remote Pointer solo si el usuario movió activamente el puntero (< 250ms)
            document.addEventListener('mouseover', (e) => {
                if (Date.now() - lastRealMouseMove > 250) return;
                const target = e.target.closest(SpatialNav.focusableSelector);
                if (target && target !== document.activeElement) {
                    FocusManager.isPointerMode = true;
                    document.querySelectorAll('.tv-focused').forEach(node => {
                        if (node !== target) node.classList.remove('tv-focused');
                    });
                    target.classList.add('tv-focused');
                    try { target.focus({ preventScroll: true }); } catch(err) {}
                }
            }, { passive: true });

            // Inicializar foco al arrancar
            setTimeout(() => {
                const initial = document.querySelector('#trackContinue .tv-card, .genre-chip.active, .genre-chip, .nav-item.active');
                if (initial) SpatialNav.focusElement(initial);
            }, 600);

            // webOS Platform Back Handler nativo
            if (window.webOS && window.webOS.platformBack) {
                window.webOS.platformBack = function() {
                    const nextCard = document.getElementById('nextEpCard');
                    if (nextCard && nextCard.style.display !== 'none') {
                        cancelNextEpisodeCountdown();
                        return true;
                    }
                    const isSwarm = document.getElementById('soberanoSwarmModal') && document.getElementById('soberanoSwarmModal').classList.contains('active');
                    if (isSwarm) {
                        closeSoberanoSwarmModal();
                        return true;
                    }
                    const isSheet = document.getElementById('sheetOverlay').classList.contains('active');
                    if (isSheet && document.getElementById('sheetOverlay').classList.contains('above-player')) {
                        closeSheet();
                        const playBtn = document.getElementById('btnPlayPause');
                        if (playBtn) SpatialNav.focusElement(playBtn, true);
                        return true;
                    }
                    const isPlayer = document.getElementById('playerModal').classList.contains('active');
                    const isSearch = document.getElementById('searchModal').classList.contains('active');
                    if (isPlayer) {
                        closePlayer();
                        return true;
                    } else if (isSheet) {
                        closeSheet();
                        return true;
                    } else if (isSearch) {
                        closeSearchModal();
                        return true;
                    }
                    return false; // Permite al sistema webOS manejar la salida si está en el home
                };
            }

            document.addEventListener('keydown', (e) => {
                const activeTag = (document.activeElement && document.activeElement.tagName) ? document.activeElement.tagName.toUpperCase() : '';
                const isInputActive = (activeTag === 'INPUT' || activeTag === 'TEXTAREA');

                // Si el usuario está interactuando con un campo de texto (Buscador Soberano o Búsqueda Universal)
                if (isInputActive) {
                    // Botón Back de LG webOS (461 / GoBack / Escape): desenfocar campo y cerrar teclado virtual
                    if (e.key === 'Escape' || e.key === 'GoBack' || e.keyCode === 461) {
                        e.preventDefault();
                        document.activeElement.blur();
                        return;
                    }
                    // Enter / OK: Ejecutar búsqueda o confirmar
                    if (e.keyCode === 13 || e.key === 'Enter') {
                        e.preventDefault();
                        if (document.activeElement.id === 'soberanoSearchInput') {
                            const val = document.activeElement.value ? document.activeElement.value.trim() : '';
                            if (val.length > 0) {
                                document.activeElement.blur();
                                executeSoberanoSearch();
                            } else {
                                document.activeElement.focus();
                            }
                        } else if (document.activeElement.id === 'universalSearchInput') {
                            document.activeElement.blur();
                            const firstCard = document.querySelector('#searchResultsGrid .tv-poster-card, #searchResultsGrid .tv-card, #searchResultsGrid [tabindex="0"]');
                            if (firstCard && typeof SpatialNav !== 'undefined') {
                                SpatialNav.focusElement(firstCard);
                            }
                        }
                        return;
                    }
                    // Flecha arriba: navegar sin blur destructivo de coordenadas
                    if (e.keyCode === 38) {
                        e.preventDefault();
                        SpatialNav.navigate('up');
                        return;
                    }
                    // Flecha abajo: saltar directamente hacia el contenido / resultados
                    if (e.keyCode === 40) {
                        e.preventDefault();
                        if (document.activeElement.id === 'universalSearchInput') {
                            document.activeElement.blur();
                            const firstCard = document.querySelector('#searchResultsGrid .tv-poster-card, #searchResultsGrid .tv-card, #searchResultsGrid [tabindex="0"]');
                            if (firstCard && typeof SpatialNav !== 'undefined') {
                                SpatialNav.focusElement(firstCard);
                            } else {
                                SpatialNav.navigate('down');
                            }
                            return;
                        }
                        if (document.activeElement.id === 'soberanoSearchInput') {
                            document.activeElement.blur();
                            const firstTarget = document.querySelector('#chipSoberanoSpanish, #gridSoberanoResults .tv-card, #gridSoberanoResults .tv-poster-card');
                            if (firstTarget && typeof SpatialNav !== 'undefined') {
                                SpatialNav.focusElement(firstTarget);
                            } else {
                                SpatialNav.navigate('down');
                            }
                            return;
                        }
                        document.activeElement.blur();
                        SpatialNav.navigate('down');
                        return;
                    }
                    // IMPORTANTE: Permitir paso libre total a todas las letras, números, símbolos, espacios, backspace y flechas izq/der
                    return;
                }

                const isPlayer = document.getElementById('playerModal').classList.contains('active');
                const isSheet = document.getElementById('sheetOverlay').classList.contains('active');
                const isSearch = document.getElementById('searchModal').classList.contains('active');
                const isSwarm = document.getElementById('soberanoSwarmModal') && document.getElementById('soberanoSwarmModal').classList.contains('active');

                // Botón Back de LG webOS (461 / GoBack / Escape)
                if (e.key === 'Escape' || e.key === 'GoBack' || e.keyCode === 461) {
                    e.preventDefault();
                    const nextCard = document.getElementById('nextEpCard');
                    if (nextCard && nextCard.style.display !== 'none') {
                        cancelNextEpisodeCountdown();
                        return;
                    }
                    if (isSwarm) {
                        closeSoberanoSwarmModal();
                        return;
                    }
                    if (isSheet && document.getElementById('sheetOverlay').classList.contains('above-player')) {
                        closeSheet();
                        const playBtn = document.getElementById('btnPlayPause');
                        if (playBtn) SpatialNav.focusElement(playBtn, true);
                        return;
                    }
                    if (isPlayer) {
                        closePlayer();
                    } else if (isSheet) {
                        closeSheet();
                    } else if (isSearch) {
                        closeSearchModal();
                    }
                    return;
                }

                // Controles en el reproductor de vídeo
                if (isPlayer) {
                    const osd = document.getElementById('playerOSD');
                    const isOsdHidden = osd && osd.classList.contains('hidden');

                    // Teclas multimedia dedicadas de webOS / LG Magic Remote
                    if (e.keyCode === 412) { // MediaRewind (<<)
                        e.preventDefault();
                        seekRelative(-10);
                        showToast('⏪ -10s');
                        handlePlayerUserActivity();
                        return;
                    } else if (e.keyCode === 417) { // MediaFastForward (>>)
                        e.preventDefault();
                        seekRelative(10);
                        showToast('⏩ +10s');
                        handlePlayerUserActivity();
                        return;
                    } else if (e.keyCode === 415) { // MediaPlay
                        e.preventDefault();
                        if (video) video.play();
                        handlePlayerUserActivity();
                        return;
                    } else if (e.keyCode === 19) { // MediaPause
                        e.preventDefault();
                        if (video) video.pause();
                        handlePlayerUserActivity();
                        return;
                    } else if (e.keyCode === 413) { // MediaStop
                        e.preventDefault();
                        closePlayer();
                        return;
                    }

                    // Canales Ch+ / Ch- en el control remoto (Zapping en Live TV o episodio en Series/Anime)
                    if (e.keyCode === 33) {
                        e.preventDefault();
                        if (typeof liveTvActiveIndex === 'number' && liveTvActiveIndex >= 0) zapLiveTvChannel(1);
                        else playAdjacentEpisode(-1);
                        return;
                    } else if (e.keyCode === 34) {
                        e.preventDefault();
                        if (typeof liveTvActiveIndex === 'number' && liveTvActiveIndex >= 0) zapLiveTvChannel(-1);
                        else playAdjacentEpisode(1);
                        return;
                    }

                    // Si el OSD está oculto y se pulsa una tecla de navegación o Enter:
                    if (isOsdHidden) {
                        e.preventDefault();
                        if (e.keyCode === 37) { // Flecha izquierda: retroceder 10s
                            seekRelative(-10);
                            showToast('⏪ -10s');
                            handlePlayerUserActivity();
                            const rBtn = document.getElementById('btnRewind10');
                            if (rBtn) SpatialNav.focusElement(rBtn);
                            return;
                        } else if (e.keyCode === 39) { // Flecha derecha: avanzar 10s
                            seekRelative(10);
                            showToast('⏩ +10s');
                            handlePlayerUserActivity();
                            const fBtn = document.getElementById('btnForward10');
                            if (fBtn) SpatialNav.focusElement(fBtn);
                            return;
                        } else if (e.keyCode === 13 || e.key === ' ') { // OK / PlayPause
                            togglePlayPause();
                            handlePlayerUserActivity();
                            const pBtn = document.getElementById('btnPlayPause');
                            if (pBtn) SpatialNav.focusElement(pBtn);
                            return;
                        } else if (e.keyCode === 38 || e.keyCode === 40) {
                            handlePlayerUserActivity();
                            const pBtn = document.getElementById('btnPlayPause');
                            if (pBtn) SpatialNav.focusElement(pBtn);
                            return;
                        }
                    }

                    // Si el OSD está visible, reiniciar el temporizador de auto-ocultación
                    handlePlayerUserActivity();

                    // Si la barra de progreso (scrubber) está enfocada:
                    if (document.activeElement && document.activeElement.id === 'scrubberContainer') {
                        if (e.keyCode === 37) { // Flecha izquierda: retroceder 15s
                            e.preventDefault();
                            seekRelative(-15);
                            showToast('⏪ -15s');
                            return;
                        } else if (e.keyCode === 39) { // Flecha derecha: avanzar 15s
                            e.preventDefault();
                            seekRelative(15);
                            showToast('⏩ +15s');
                            return;
                        } else if (e.keyCode === 40) { // Flecha abajo: bajar al botón Play
                            e.preventDefault();
                            const pBtn = document.getElementById('btnPlayPause');
                            if (pBtn) SpatialNav.focusElement(pBtn);
                            return;
                        }
                    }

                    // Si el foco está en un botón interactivo del reproductor, permitir navegar entre ellos
                    const playerControls = Array.from(document.querySelectorAll('#playerModal .btn-ctrl, #playerModal .btn-close-player, #playerModal .scrubber-container'));
                    const isControlFocused = playerControls.includes(document.activeElement);

                    if (isControlFocused) {
                        if (e.keyCode === 37) { // Flecha izquierda: mover foco a botón izquierdo
                            e.preventDefault();
                            SpatialNav.navigate('left');
                            return;
                        } else if (e.keyCode === 39) { // Flecha derecha: mover foco a botón derecho
                            e.preventDefault();
                            SpatialNav.navigate('right');
                            return;
                        } else if (e.keyCode === 38) { // Flecha arriba: subir al scrubber o al botón cerrar
                            e.preventDefault();
                            SpatialNav.navigate('up');
                            return;
                        } else if (e.keyCode === 40) { // Flecha abajo: bajar a la barra de controles
                            e.preventDefault();
                            SpatialNav.navigate('down');
                            return;
                        } else if (e.keyCode === 13 || e.key === ' ') { // Enter/OK sobre el botón
                            e.preventDefault();
                            if (document.activeElement && typeof document.activeElement.click === 'function') {
                                document.activeElement.click();
                            }
                            return;
                        }
                    } else {
                        // Si no hay botón enfocado, enfocar btnPlayPause por defecto
                        const defaultBtn = document.getElementById('btnPlayPause');
                        if (defaultBtn) SpatialNav.focusElement(defaultBtn);
                        return;
                    }
                }

                // D-Pad Spatial Navigation general y botones del Magic Remote
                switch (e.keyCode || e.which) {
                    case 37: // Left
                        e.preventDefault();
                        if (document.activeElement && document.activeElement.classList && document.activeElement.classList.contains('hero-btn-play') && typeof HeroController !== 'undefined') {
                            HeroController.step(-1);
                            break;
                        }
                        SpatialNav.navigate('left');
                        break;
                    case 38: // Up
                        e.preventDefault();
                        SpatialNav.navigate('up');
                        break;
                    case 39: // Right
                        e.preventDefault();
                        if (document.activeElement && document.activeElement.classList && document.activeElement.classList.contains('hero-btn-details') && typeof HeroController !== 'undefined') {
                            HeroController.step(1);
                            break;
                        }
                        SpatialNav.navigate('right');
                        break;
                    case 40: // Down
                        e.preventDefault();
                        SpatialNav.navigate('down');
                        break;
                    case 13: // Enter / OK
                        e.preventDefault();
                        if (document.activeElement && typeof document.activeElement.click === 'function') {
                            document.activeElement.click();
                        }
                        break;
                    case 412: // MediaRewind (<<) en control remoto LG
                        e.preventDefault();
                        if (isPlayer) {
                            seekRelative(-10);
                            showToast('⏪ -10s');
                            handlePlayerUserActivity();
                        }
                        break;
                    case 417: // MediaFastForward (>>) en control remoto LG
                        e.preventDefault();
                        if (isPlayer) {
                            seekRelative(10);
                            showToast('⏩ +10s');
                            handlePlayerUserActivity();
                        }
                        break;
                    case 415: // MediaPlay
                        if (isPlayer && video) video.play();
                        break;
                    case 19: // MediaPause
                        if (isPlayer && video) video.pause();
                        break;
                    case 413: // MediaStop
                        if (isPlayer) closePlayer();
                        break;
                    case 403: // Botón Rojo webOS: Atrasar subtítulos -0.5s
                        e.preventDefault();
                        if (isPlayer) adjustSubSync(-0.5);
                        break;
                    case 404: // Botón Verde webOS: Resetear Sincronización a 0s
                        e.preventDefault();
                        if (isPlayer) setSubSyncOffset(0.0);
                        break;
                    case 405: // Botón Amarillo webOS: Alternar Subtítulos ON/OFF
                        e.preventDefault();
                        if (isPlayer) toggleSubtitles();
                        break;
                    case 406: // Botón Azul webOS: Adelantar subtítulos +0.5s
                        e.preventDefault();
                        if (isPlayer) adjustSubSync(0.5);
                        break;
                }
            });
        }

