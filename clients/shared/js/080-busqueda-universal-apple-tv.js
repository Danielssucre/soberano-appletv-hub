        // ==========================================
        // K. BÚSQUEDA UNIVERSAL APPLE TV
        // ==========================================
        function openSearchModal() {
            FocusManager.push(document.activeElement);
            const modal = document.getElementById('searchModal');
            modal.classList.add('active');
            const inp = document.getElementById('universalSearchInput');
            inp.value = '';
            inp.focus();
            renderInitialSearchResults();
        }

        function closeSearchModal(e) {
            if (e && e.target && e.target !== document.getElementById('searchModal') && !e.target.closest('.search-close-x')) return;
            const modal = document.getElementById('searchModal');
            if (modal) modal.classList.remove('active');
            FocusManager.popAndRestore('#tabSearch');
        }

        function getMostSearchedTerms() {
            const defaults = ['Black Clover', 'Dune', 'Python Course', 'Cosmos', 'Attack on Titan', 'Solo Leveling'];
            try {
                const stored = JSON.parse(localStorage.getItem('soberano_most_searched') || '[]');
                if (Array.isArray(stored) && stored.length > 0) {
                    const merged = Array.from(new Set([...stored, ...defaults]));
                    return merged.slice(0, 8);
                }
            } catch (e) {}
            return defaults;
        }

        function recordSearchTerm(term) {
            const clean = String(term || '').trim();
            if (!clean || clean.length < 2 || clean.startsWith('magnet:') || /^[a-f0-9]{40}$/i.test(clean)) return;
            try {
                let stored = JSON.parse(localStorage.getItem('soberano_most_searched') || '[]');
                if (!Array.isArray(stored)) stored = [];
                stored = [clean, ...stored.filter(t => t.toLowerCase() !== clean.toLowerCase())].slice(0, 10);
                localStorage.setItem('soberano_most_searched', JSON.stringify(stored));
            } catch (e) {}
        }

        function renderInitialSearchResults() {
            const grid = document.getElementById('searchResultsGrid');
            grid.innerHTML = '';

            // Carril rápido de Más Buscados y Tendencias en 1 clic
            const quickWrap = document.createElement('div');
            quickWrap.style.cssText = 'grid-column: 1 / -1; display:flex; flex-wrap:wrap; align-items:center; gap:8px; margin-bottom:10px;';
            const lbl = document.createElement('span');
            lbl.style.cssText = 'font-size:12px; font-weight:700; color:#8e8e93; text-transform:uppercase; letter-spacing:0.6px; margin-right:4px;';
            lbl.textContent = 'Más buscados:';
            quickWrap.appendChild(lbl);
            getMostSearchedTerms().forEach(term => {
                const b = document.createElement('button');
                b.className = 'genre-chip';
                b.textContent = term;
                b.onclick = () => {
                    const inp = document.getElementById('universalSearchInput');
                    if (inp) { inp.value = term; onSearchInput(term); }
                };
                quickWrap.appendChild(b);
            });
            grid.appendChild(quickWrap);

            CORE_VAULT.forEach(anime => {
                grid.appendChild(createSearchResultCard(anime));
            });
        }

        function onSearchInput(query) {
            clearTimeout(searchDebounce);
            const grid = document.getElementById('searchResultsGrid');
            if (!query.trim()) {
                renderInitialSearchResults();
                return;
            }

            searchDebounce = setTimeout(async () => {
                grid.innerHTML = '<div class="apple-spinner"></div>';
                
                // 1. Filtrar en Bóveda Local
                const localMatches = activeLibrary.filter(a => 
                    a.title.toLowerCase().includes(query.toLowerCase()) || 
                    (a.synopsis && a.synopsis.toLowerCase().includes(query.toLowerCase()))
                );

                // 2. Buscar concurrentemente en API Anime y TMDB Global
                let onlineMatches = [];
                let tmdbMatches = [];
                try {
                    const [animeResp, tmdbResp] = await Promise.all([
                        fetch(`${PROXY_BASE}/api/search?q=${encodeURIComponent(query)}`).then(r => r.json()).catch(() => []),
                        fetch(`${PROXY_BASE}/api/tmdb/search/multi?query=${encodeURIComponent(query)}&language=es-ES`).then(r => r.json()).catch(() => ({ results: [] }))
                    ]);
                    onlineMatches = animeResp || [];
                    tmdbMatches = (tmdbResp.results || []).filter(item => (item.media_type === 'movie' || item.media_type === 'tv') && item.poster_path);
                } catch(e){}

                grid.innerHTML = '';
                const animeResults = [
                    ...localMatches.map(m => ({ ...m, isLocal: true })),
                    ...onlineMatches.filter(om => !localMatches.some(lm => lm.slug === om.slug))
                ];

                if (animeResults.length === 0 && tmdbMatches.length === 0) {
                    grid.innerHTML = '<p style="color:var(--text-muted); grid-column: 1/-1; text-align:center; padding:40px;">No se encontraron resultados en Anime, Películas ni Series.</p>';
                    return;
                }

                // Renderizar Películas y Series TMDB primero
                tmdbMatches.forEach(item => {
                    grid.appendChild(createTmdbCard(item, item.media_type));
                });

                // Renderizar Animes
                animeResults.forEach(item => {
                    grid.appendChild(createSearchResultCard(item));
                });
            }, 280);
        }

        function createSearchResultCard(item) {
            const card = document.createElement('div');
            card.className = 'tv-poster-card';
            card.setAttribute('tabindex', '0');
            const preSlugSearch = getCanonicalSlug(item.slug || item.id, item.title);
            if (preSlugSearch && preSlugSearch !== 'ninku') {
                card._prebufferParams = { kind: 'anime', slug: preSlugSearch, ep: 1 };
            }
            card.onclick = () => {
                const sModal = document.getElementById('searchModal');
                if (sModal) sModal.classList.remove('active');
                if (item.isLocal || item.seasons) {
                    openDetailsSheet(item);
                } else {
                    openScrapedAnimeDetails(item);
                }
            };
            card.onkeydown = (e) => {
                if (e.key === 'Enter' || e.keyCode === 13) {
                    e.preventDefault();
                    card.onclick();
                }
            };
            const title = (item.title && item.title.toLowerCase() !== 'ver ahora') ? item.title : (item.slug || '').replace(/-/g, ' ');
            const safeId = (item.id || item.slug || '').replace(/'/g, '');
            const safeTitle = title.replace(/'/g, '');
            card.innerHTML = `
                <div class="poster-wrap">
                    <img class="poster-img" src="${item.poster || item.banner}" alt="${title}" loading="lazy" decoding="async" onerror="handleImageError(this, '${safeId}', '${safeTitle}')">
                    <span class="card-pill-tag">${item.isLocal ? 'Bóveda' : 'Online'}</span>
                    <div class="card-play-hover-icon"><i class="fa fa-play"></i></div>
                </div>
                <div class="poster-info">
                    <div class="poster-title" title="${title}">${title}</div>
                    <div class="poster-sub">${item.isLocal ? 'Calidad Máxima' : 'Catálogo JKanime'}</div>
                </div>
            `;
            return card;
        }

