        // ==========================================
        // C. HERO SHOWCASE DINÁMICO (APPLE TV+ / webOS 60 FPS + HYPERBUFFER v3)
        // ==========================================
        var HERO_TMDB_GENRES = {
            28: 'Acción', 12: 'Aventura', 16: 'Animación', 35: 'Comedia', 80: 'Crimen',
            99: 'Documental', 18: 'Drama', 10751: 'Familia', 14: 'Fantasía', 36: 'Historia',
            27: 'Terror', 10402: 'Música', 9648: 'Misterio', 10749: 'Romance',
            878: 'Ciencia Ficción', 53: 'Suspenso', 10752: 'Bélica', 37: 'Western',
            10759: 'Acción y Aventura', 10762: 'Infantil', 10765: 'Sci-Fi y Fantasía', 10768: 'Guerra y Política'
        };

        let heroShowcaseList = [];
        let currentTopShelfLayer = 'A';
        let topShelfDebounceTimer = null;
        let currentFeaturedAnime = null;

        function getTmdbHistoryProgress(tmdbId, mediaType) {
            try {
                var hist = (typeof getPlaybackHistory === 'function') ? (getPlaybackHistory() || []) : [];
                var strId = String(tmdbId);
                for (var i = 0; i < hist.length; i++) {
                    var h = hist[i];
                    if (!h) continue;
                    var hTmdb = h.tmdbId ? String(h.tmdbId) : '';
                    var hAnimeId = h.animeId ? String(h.animeId) : '';
                    if (hTmdb === strId || hAnimeId === ('tmdb_' + mediaType + '_' + strId) || hAnimeId === ('tmdb_' + strId)) {
                        return {
                            season: Number(h.season) || 1,
                            episode: Number(h.episode) || 1
                        };
                    }
                }
            } catch (errHist) {}
            return { season: 1, episode: 1 };
        }

        function buildHeroPrebufferParams(item) {
            if (!item) return null;
            if (item.kind === 'tmdb' && item.id) {
                var tmdbType = item.media_type === 'tv' ? 'tv' : 'movie';
                var tvProg = tmdbType === 'tv' ? getTmdbHistoryProgress(item.id, 'tv') : null;
                return {
                    kind: 'tmdb',
                    id: item.id,
                    type: tmdbType,
                    s: tmdbType === 'tv' ? (tvProg ? tvProg.season : 1) : undefined,
                    e: tmdbType === 'tv' ? (tvProg ? tvProg.episode : 1) : undefined,
                    orig_lang: item.original_language || 'en',
                    title: item.title || '',
                    orig_title: item.original_title || item.original_name || ''
                };
            }
            var slug = item.slug || (typeof getCanonicalSlug === 'function' ? getCanonicalSlug(item.id, item.title) : item.id);
            if (!slug) return null;
            var epNum = item.latest_ep ? (Number(item.latest_ep) || 1) : (typeof resolveNextAnimePrebufferEp === 'function' ? resolveNextAnimePrebufferEp(slug) : 1);
            return {
                kind: 'anime',
                slug: slug,
                ep: epNum
            };
        }

        function cancelHeroIntentPrebuffer() {
            if (typeof _soberanoIntentPrebufferTimer !== 'undefined' && _soberanoIntentPrebufferTimer) {
                clearTimeout(_soberanoIntentPrebufferTimer);
                _soberanoIntentPrebufferTimer = null;
            }
        }

        function normalizeHeroAnimeItem(item) {
            if (!item) return null;
            var cleanTitle = item.title;
            if (!cleanTitle || String(cleanTitle).toLowerCase() === 'ver ahora') {
                cleanTitle = String(item.slug || '').replace(/-/g, ' ').replace(/\b\w/g, function (l) { return l.toUpperCase(); });
            }
            return Object.assign({}, item, {
                kind: 'anime',
                title: cleanTitle || 'Panteón Streaming',
                isRecent: item.isRecent !== false && !item.seasons
            });
        }

        function normalizeHeroTmdbItem(item, fallbackType) {
            if (!item) return null;
            var mType = item.media_type || fallbackType || (item.first_air_date ? 'tv' : 'movie');
            if (mType !== 'movie' && mType !== 'tv') return null;
            var title = item.title || item.name || item.original_title || item.original_name || 'Estreno';
            var rawDate = item.release_date || item.first_air_date || '';
            var year = rawDate ? String(rawDate).substring(0, 4) : '2026';
            var genreNames = [];
            if (Array.isArray(item.genre_ids)) {
                for (var g = 0; g < item.genre_ids.length && genreNames.length < 3; g++) {
                    var gName = HERO_TMDB_GENRES[item.genre_ids[g]];
                    if (gName) genreNames.push(gName);
                }
            }
            var ratingStr = item.vote_average ? ('★ ' + Number(item.vote_average).toFixed(1)) : '';
            return {
                kind: 'tmdb',
                id: item.id,
                media_type: mType,
                title: title,
                original_title: item.original_title || '',
                original_name: item.original_name || '',
                original_language: item.original_language || 'en',
                backdrop_path: item.backdrop_path || '',
                poster_path: item.poster_path || '',
                year: year,
                rating: ratingStr,
                genres: genreNames.length > 0 ? genreNames : [mType === 'tv' ? 'Serie en Tendencia' : 'Estreno en Cine'],
                synopsis: item.overview || (title + ' en tendencia mundial disponible en streaming de alta definición.'),
                raw: Object.assign({}, item, { media_type: mType })
            };
        }

        var HeroController = {
            ROTATE_MS: 7500,
            FOCUS_RESUME_DELAY_MS: 1500,
            activeTab: 'anime',
            pools: {
                anime: [],
                movies: [],
                series: [],
                mixedTmdb: []
            },
            slides: [],
            index: 0,
            _initialized: false,
            _timer: null,
            _focusResumeTimer: null,
            _renderToken: 0,
            _isInViewport: true,
            _isFocused: false,
            _isHovered: false,
            _isPaused: false,

            init: function () {
                if (this._initialized) return;
                this._initialized = true;
                var self = this;

                var section = document.getElementById('heroShowcaseSection');
                var banner = section ? section.querySelector('.hero-banner') : null;

                // 1. IntersectionObserver (pausa 0% CPU cuando Hero sale del viewport)
                if (section && typeof IntersectionObserver === 'function') {
                    var io = new IntersectionObserver(function (entries) {
                        if (!entries || !entries.length) return;
                        self._isInViewport = entries[0].isIntersecting && entries[0].intersectionRatio >= 0.25;
                        self.evaluatePause();
                    }, { threshold: [0, 0.25, 0.5] });
                    io.observe(section);
                }

                // 2. MutationObserver en modales (pausa 0% CPU al abrir reproductor/sheet/buscador/swarm)
                if (typeof MutationObserver === 'function') {
                    var modalIds = ['playerModal', 'sheetOverlay', 'searchModal', 'soberanoSwarmModal'];
                    var mo = new MutationObserver(function () {
                        self.evaluatePause();
                    });
                    for (var i = 0; i < modalIds.length; i++) {
                        var mEl = document.getElementById(modalIds[i]);
                        if (mEl) {
                            mo.observe(mEl, { attributes: true, attributeFilter: ['class'] });
                        }
                    }
                }

                // 3. Visibilidad de pestaña del navegador / webOS
                document.addEventListener('visibilitychange', function () {
                    self.evaluatePause();
                });

                // 4. Foco y Hover + Sinergia HyperBuffer v3 (/api/prebuffer)
                if (section) {
                    section.addEventListener('focusin', function (ev) {
                        if (self._focusResumeTimer) {
                            clearTimeout(self._focusResumeTimer);
                            self._focusResumeTimer = null;
                        }
                        self._isFocused = true;
                        if (banner) banner.classList.add('is-focused');
                        self.evaluatePause();

                        var target = ev && ev.target;
                        if (target && target.classList && (target.classList.contains('hero-btn-play') || target.classList.contains('hero-btn-details'))) {
                            if (typeof scheduleIntentPrebuffer === 'function') {
                                scheduleIntentPrebuffer(buildHeroPrebufferParams(currentFeaturedAnime), 450);
                            }
                        }
                    });

                    section.addEventListener('focusout', function (ev) {
                        var nextTarget = ev && ev.relatedTarget;
                        if (nextTarget && section.contains(nextTarget)) return;
                        cancelHeroIntentPrebuffer();
                        if (banner) banner.classList.remove('is-focused');
                        if (self._focusResumeTimer) {
                            clearTimeout(self._focusResumeTimer);
                        }
                        self._focusResumeTimer = setTimeout(function () {
                            self._focusResumeTimer = null;
                            self._isFocused = false;
                            self.evaluatePause();
                        }, self.FOCUS_RESUME_DELAY_MS);
                    });

                    var actionBtns = section.querySelectorAll('.hero-btn-play, .hero-btn-details');
                    for (var b = 0; b < actionBtns.length; b++) {
                        actionBtns[b].addEventListener('mouseenter', function () {
                            if (typeof scheduleIntentPrebuffer === 'function') {
                                scheduleIntentPrebuffer(buildHeroPrebufferParams(currentFeaturedAnime), 450);
                            }
                        });
                    }
                }

                if (banner) {
                    banner.addEventListener('mouseenter', function () {
                        self._isHovered = true;
                        self.evaluatePause();
                    });
                    banner.addEventListener('mouseleave', function () {
                        self._isHovered = false;
                        self.evaluatePause();
                    });
                }

                // 5. Render inicial inmediato con fallback CORE_VAULT
                this.rebuildSlides(true);

                // 6. Fetch inicial ligero de TMDB Trending (Películas + Series) sin esperar cambio de pestaña
                this.fetchInitialTmdbTrending();
            },

            fetchInitialTmdbTrending: function () {
                if (!PROXY_BASE) return;
                var self = this;
                fetch(PROXY_BASE + '/api/tmdb/trending/all/day?language=es-MX')
                    .then(function (resp) {
                        if (!resp.ok) throw new Error('HTTP ' + resp.status);
                        return resp.json();
                    })
                    .then(function (data) {
                        var rawList = (data && Array.isArray(data.results)) ? data.results : [];
                        var valid = [];
                        var moviesInit = [];
                        var seriesInit = [];
                        for (var i = 0; i < rawList.length; i++) {
                            var it = rawList[i];
                            if (!it || !it.backdrop_path) continue;
                            if (it.media_type !== 'movie' && it.media_type !== 'tv') continue;
                            valid.push(it);
                            if (it.media_type === 'movie') moviesInit.push(it);
                            if (it.media_type === 'tv') seriesInit.push(it);
                        }
                        if (valid.length > 0) {
                            self.setPool('mixedTmdb', valid);
                        }
                        if (moviesInit.length > 0 && self.pools.movies.length === 0) {
                            self.setPool('movies', moviesInit);
                        }
                        if (seriesInit.length > 0 && self.pools.series.length === 0) {
                            self.setPool('series', seriesInit);
                        }
                    })
                    .catch(function () {});
            },

            setPool: function (poolName, items) {
                if (!this.pools.hasOwnProperty(poolName) || !Array.isArray(items)) return;
                var normalized = [];
                for (var i = 0; i < items.length; i++) {
                    var item = items[i];
                    var norm = null;
                    if (poolName === 'anime') {
                        norm = normalizeHeroAnimeItem(item);
                    } else if (poolName === 'movies') {
                        if (!item || !item.backdrop_path) continue;
                        norm = normalizeHeroTmdbItem(item, 'movie');
                    } else if (poolName === 'series') {
                        if (!item || !item.backdrop_path) continue;
                        norm = normalizeHeroTmdbItem(item, 'tv');
                    } else if (poolName === 'mixedTmdb') {
                        if (!item || !item.backdrop_path) continue;
                        norm = normalizeHeroTmdbItem(item, item.media_type);
                    }
                    if (norm) normalized.push(norm);
                }
                if (normalized.length === 0) return;
                this.pools[poolName] = normalized;

                var shouldRebuild =
                    (this.activeTab === 'anime' && (poolName === 'anime' || poolName === 'mixedTmdb')) ||
                    (this.activeTab === 'movies' && (poolName === 'movies' || poolName === 'mixedTmdb')) ||
                    (this.activeTab === 'series' && (poolName === 'series' || poolName === 'mixedTmdb'));

                if (shouldRebuild) {
                    this.rebuildSlides(false);
                }
            },

            composeSlidesForTab: function (tabName) {
                var out = [];
                if (tabName === 'movies') {
                    var mSrc = this.pools.movies.length > 0 ? this.pools.movies : this.pools.mixedTmdb.filter(function (x) { return x.media_type === 'movie'; });
                    out = mSrc.slice(0, 5);
                } else if (tabName === 'series') {
                    var sSrc = this.pools.series.length > 0 ? this.pools.series : this.pools.mixedTmdb.filter(function (x) { return x.media_type === 'tv'; });
                    out = sSrc.slice(0, 5);
                } else {
                    // Pestaña Anime: Mix Inteligente [TMDB #1, Anime #1, TMDB #2, Anime #2, TMDB #3, Anime #3]
                    var tmdbList = this.pools.mixedTmdb;
                    var animeList = this.pools.anime;
                    if (tmdbList.length > 0 && animeList.length > 0) {
                        for (var k = 0; k < 3; k++) {
                            if (tmdbList[k]) out.push(tmdbList[k]);
                            if (animeList[k]) out.push(animeList[k]);
                        }
                    } else if (animeList.length > 0) {
                        out = animeList.slice(0, 6);
                    } else if (tmdbList.length > 0) {
                        out = tmdbList.slice(0, 6);
                    }
                }
                if (out.length === 0 && Array.isArray(CORE_VAULT) && CORE_VAULT.length > 0) {
                    out = CORE_VAULT.slice(0, 5).map(function (a) {
                        return Object.assign({}, a, { kind: 'anime', isRecent: false });
                    });
                }
                return out.slice(0, 6);
            },

            rebuildSlides: function (resetIndex) {
                var nextSlides = this.composeSlidesForTab(this.activeTab);
                if (!nextSlides.length) return;

                var prevKey = currentFeaturedAnime ? (currentFeaturedAnime.kind + ':' + (currentFeaturedAnime.id || currentFeaturedAnime.slug || currentFeaturedAnime.title)) : '';
                this.slides = nextSlides;
                heroShowcaseList = nextSlides;

                var nextIdx = 0;
                if (!resetIndex && prevKey) {
                    for (var i = 0; i < nextSlides.length; i++) {
                        var k = nextSlides[i].kind + ':' + (nextSlides[i].id || nextSlides[i].slug || nextSlides[i].title);
                        if (k === prevKey) {
                            nextIdx = i;
                            break;
                        }
                    }
                }
                this.renderDots();
                this.goTo(nextIdx, false);
            },

            renderDots: function () {
                var dotsContainer = document.getElementById('heroDots');
                if (!dotsContainer) return;
                var self = this;
                dotsContainer.innerHTML = '';
                for (var i = 0; i < this.slides.length; i++) {
                    (function (idx) {
                        var dot = document.createElement('div');
                        dot.className = 'switcher-dot';
                        var fill = document.createElement('span');
                        fill.className = 'dot-fill';
                        dot.appendChild(fill);
                        dot.onclick = function () { self.goTo(idx, true); };
                        dotsContainer.appendChild(dot);
                    })(i);
                }
            },

            goTo: function (index, userTriggered) {
                if (!this.slides || this.slides.length === 0) return;
                var len = this.slides.length;
                var targetIdx = ((index % len) + len) % len;
                this.index = targetIdx;
                heroFeaturedIndex = targetIdx;
                var item = this.slides[targetIdx];
                if (!item) return;

                updateTopShelf(item);

                var dots = document.querySelectorAll('#heroDots .switcher-dot');
                for (var i = 0; i < dots.length; i++) {
                    dots[i].classList.remove('active');
                    if (i === targetIdx) {
                        // Reinicia limpiamente la animación scaleX de 7.5s en el dot activo
                        void dots[i].offsetWidth;
                        dots[i].classList.add('active');
                    }
                }

                if (userTriggered && this._isFocused && typeof scheduleIntentPrebuffer === 'function') {
                    scheduleIntentPrebuffer(buildHeroPrebufferParams(currentFeaturedAnime), 450);
                }

                this.evaluatePause();
                if (!this._isPaused) {
                    this.scheduleNext();
                }
            },

            step: function (delta) {
                if (!this.slides || this.slides.length <= 1) return;
                this.goTo(this.index + delta, true);
            },

            onTabChange: function (tabName) {
                this.activeTab = tabName || 'anime';
                var section = document.getElementById('heroShowcaseSection');
                if (this.activeTab === 'soberano' || this.activeTab === 'livetv') {
                    if (section) section.style.display = 'none';
                    cancelHeroIntentPrebuffer();
                    this.pause();
                    return;
                }
                if (section) section.style.display = '';
                this.rebuildSlides(true);
                this.evaluatePause();
            },

            isAnyModalActive: function () {
                var modalIds = ['playerModal', 'sheetOverlay', 'searchModal', 'soberanoSwarmModal'];
                for (var i = 0; i < modalIds.length; i++) {
                    var el = document.getElementById(modalIds[i]);
                    if (el && el.classList.contains('active')) return true;
                }
                return false;
            },

            shouldPause: function () {
                if (this.activeTab === 'soberano' || this.activeTab === 'livetv') return true;
                if (document.hidden) return true;
                if (this.isAnyModalActive()) return true;
                if (!this._isInViewport) return true;
                if (this._isFocused || this._isHovered) return true;
                if (!this.slides || this.slides.length <= 1) return true;
                return false;
            },

            pause: function () {
                this._isPaused = true;
                if (this._timer) {
                    clearTimeout(this._timer);
                    this._timer = null;
                }
                var banner = document.querySelector('#heroShowcaseSection .hero-banner');
                if (banner) banner.classList.add('is-paused');
            },

            scheduleNext: function () {
                if (this._timer) {
                    clearTimeout(this._timer);
                    this._timer = null;
                }
                if (this._isPaused) return;
                var self = this;
                this._timer = setTimeout(function () {
                    self._timer = null;
                    if (!self.shouldPause()) {
                        self.goTo(self.index + 1, false);
                    } else {
                        self.pause();
                    }
                }, this.ROTATE_MS);
            },

            evaluatePause: function () {
                if (this.shouldPause()) {
                    this.pause();
                } else {
                    var wasPaused = this._isPaused;
                    this._isPaused = false;
                    var banner = document.querySelector('#heroShowcaseSection .hero-banner');
                    if (banner) banner.classList.remove('is-paused');
                    if (wasPaused || !this._timer) {
                        this.scheduleNext();
                    }
                }
            }
        };
        window.HeroController = HeroController;

        function setHeroShowcaseItems(items) {
            HeroController.setPool('anime', items);
        }
        window.setHeroShowcaseItems = setHeroShowcaseItems;

        function initHeroShowcase() {
            HeroController.init();
        }

        function updateTopShelf(item) {
            if (!item) return;
            currentFeaturedAnime = item;

            var section = document.getElementById('heroShowcaseSection');
            var banner = section ? section.querySelector('.hero-banner') : null;
            var layerA = document.getElementById('heroBackdropA');
            var layerB = document.getElementById('heroBackdropB');
            var portraitImg = document.getElementById('heroPortraitImg');

            var isTmdbBackdrop = (item.kind === 'tmdb' && item.backdrop_path);
            var primaryUrl = '';
            if (isTmdbBackdrop) {
                primaryUrl = item.backdrop_path.indexOf('http') === 0
                    ? item.backdrop_path
                    : ('https://image.tmdb.org/t/p/w1280' + item.backdrop_path);
            } else {
                primaryUrl = item.banner || item.poster || getCanonicalPoster(item.id || item.slug, item.title);
            }

            var renderToken = ++HeroController._renderToken;

            function applyBackdropImage(url, usePortraitMode) {
                if (renderToken !== HeroController._renderToken) return;
                if (usePortraitMode) {
                    if (banner) banner.classList.add('is-portrait-art');
                    if (portraitImg) {
                        portraitImg.src = url;
                        portraitImg.alt = item.title || 'Poster';
                    }
                    if (layerA) layerA.classList.remove('active');
                    if (layerB) layerB.classList.remove('active');
                } else {
                    if (banner) banner.classList.remove('is-portrait-art');
                    if (layerA && layerB) {
                        if (currentTopShelfLayer === 'A') {
                            layerB.src = url;
                            layerB.classList.add('active');
                            layerA.classList.remove('active');
                            currentTopShelfLayer = 'B';
                        } else {
                            layerA.src = url;
                            layerA.classList.add('active');
                            layerB.classList.remove('active');
                            currentTopShelfLayer = 'A';
                        }
                    }
                }
            }

            if (primaryUrl) {
                var preloader = new Image();
                preloader.onload = function () {
                    if (renderToken !== HeroController._renderToken) return;
                    var isPortrait = !isTmdbBackdrop && (
                        !item.banner ||
                        (preloader.naturalHeight > preloader.naturalWidth)
                    );
                    applyBackdropImage(primaryUrl, isPortrait);
                };
                preloader.onerror = function () {
                    if (renderToken !== HeroController._renderToken) return;
                    var fallbackUrl = getCanonicalPoster(item.id || item.slug, item.title);
                    applyBackdropImage(fallbackUrl, true);
                };
                preloader.src = primaryUrl;
            }

            var titleEl = document.getElementById('heroTitle');
            if (titleEl) titleEl.textContent = item.title || 'Panteón Streaming';

            var yearEl = document.getElementById('heroYear');
            if (yearEl) {
                if (item.kind === 'tmdb') {
                    yearEl.textContent = item.year || '2026';
                } else {
                    yearEl.textContent = item.year || (item.isRecent ? 'Estreno Reciente' : '2024 - 2026');
                }
            }

            var studioEl = document.getElementById('heroStudio');
            if (studioEl) {
                if (item.kind === 'tmdb') {
                    var typeLabel = item.media_type === 'tv' ? 'Serie' : 'Película';
                    studioEl.textContent = item.rating ? (typeLabel + ' ' + item.rating) : typeLabel;
                } else {
                    studioEl.textContent = item.studio || (item.latest_ep ? ('Episodio ' + item.latest_ep) : (item.rank ? ('Top #' + item.rank) : 'Anime HD'));
                }
            }

            var genresEl = document.getElementById('heroGenres');
            if (genresEl) {
                if (Array.isArray(item.genres) && item.genres.length > 0) {
                    genresEl.textContent = item.genres.join(', ');
                } else if (item.latest_ep) {
                    genresEl.textContent = 'Último Agregado • Ep ' + item.latest_ep;
                } else {
                    genresEl.textContent = 'Acción, Aventura, Fantasía';
                }
            }

            var synopsisEl = document.getElementById('heroSynopsis');
            if (synopsisEl) {
                synopsisEl.textContent = item.synopsis || item.description || ((item.title || 'Estreno') + ' disponible en streaming de ultra alta definición sin cortes.');
            }

            var tagTextEl = document.getElementById('heroTagText');
            if (tagTextEl) {
                if (item.kind === 'tmdb') {
                    tagTextEl.textContent = item.media_type === 'tv' ? 'Tendencia Hoy • Serie 4K' : 'Tendencia Hoy • Cine 4K';
                } else if (item.isRecent || item.latest_ep) {
                    tagTextEl.textContent = item.latest_ep ? ('Último Agregado • Episodio ' + item.latest_ep) : 'Último Agregado • 4K HDR';
                } else {
                    tagTextEl.textContent = item.rank ? ('Tendencia Mundial #' + item.rank + ' • 4K HDR') : (item.rating ? ('Aclamado por la Crítica ★ ' + item.rating) : 'Colección Panteón • 4K HDR');
                }
            }
        }

        function renderHero(index) {
            HeroController.goTo(index, true);
        }

        function playHeroFeatured() {
            var item = currentFeaturedAnime || (HeroController.slides && HeroController.slides[HeroController.index]) || CORE_VAULT[0];
            if (!item) return;

            if (item.kind === 'tmdb') {
                var rawTmdb = item.raw || item;
                if (item.media_type === 'movie') {
                    launchTmdbPlayback(rawTmdb, null, null, 'direct_native');
                } else {
                    var prog = getTmdbHistoryProgress(item.id, 'tv');
                    launchTmdbPlayback(rawTmdb, prog.season || 1, prog.episode || 1, 'direct_native');
                }
                return;
            }

            if (item.seasons && item.seasons.length > 0 && item.seasons[0].episodes && item.seasons[0].episodes.length > 0) {
                var ep = item.seasons[0].episodes[0];
                launchEpisodePlayback(item, ep);
            } else if (item.slug) {
                var epNum = Number(item.latest_ep) || 1;
                launchEpisodePlayback(
                    { id: item.slug, slug: item.slug, title: item.title, poster: item.poster },
                    { episode: epNum, title: 'Episodio ' + epNum }
                );
            } else {
                openScrapedAnimeDetails(item);
            }
        }

        function openHeroDetails() {
            var item = currentFeaturedAnime || (HeroController.slides && HeroController.slides[HeroController.index]) || CORE_VAULT[0];
            if (!item) return;

            if (item.kind === 'tmdb') {
                var rawTmdb = item.raw || item;
                openTmdbDetailsSheet(rawTmdb, item.media_type === 'tv' ? 'tv' : 'movie');
                return;
            }

            if (item.seasons && item.seasons.length > 0) {
                openDetailsSheet(item);
            } else {
                openScrapedAnimeDetails(item);
            }
        }

