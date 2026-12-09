        // ==========================================
        // K2. CATÁLOGO GLOBAL UNIFICADO (5,057 SERIES)
        // ==========================================
        let currentCatalogPage = 1;
        let lastCatalogPage = 169;
        let currentCatalogFiltro = 'popularidad';
        let currentCatalogTipo = '';
        let currentCatalogGenero = '';
        let catalogSearchTimer = null;
        let catalogCache = {};

        function initExploreCatalog() {
            loadCatalogPage(1);
        }

        function renderSkeletonCards(containerId, count = 18) {
            const el = document.getElementById(containerId);
            if (!el) return;
            let html = '';
            for (let i = 0; i < count; i++) {
                html += `
                    <div class="skeleton-card">
                        <div class="skeleton-poster"></div>
                        <div class="skeleton-info">
                            <div class="skeleton-title"></div>
                            <div class="skeleton-sub"></div>
                        </div>
                    </div>
                `;
            }
            el.innerHTML = html;
        }

        async function loadCatalogPage(page) {
            currentCatalogPage = Math.max(1, parseInt(page) || 1);
            const grid = document.getElementById('catalogGrid');
            if (!grid) return;

            const curPageEl = document.getElementById('catalogCurrentPageText');
            if (curPageEl) curPageEl.textContent = currentCatalogPage;
            const btnFirst = document.getElementById('btnPageFirst');
            if (btnFirst) btnFirst.disabled = (currentCatalogPage <= 1);
            const btnPrev = document.getElementById('btnPagePrev');
            if (btnPrev) btnPrev.disabled = (currentCatalogPage <= 1);

            const cacheKey = `${currentCatalogPage}_${currentCatalogFiltro}_${currentCatalogTipo}_${currentCatalogGenero}`;
            if (catalogCache[cacheKey]) {
                renderCatalogCards(catalogCache[cacheKey]);
                return;
            }

            renderSkeletonCards('catalogGrid', 18);

            try {
                const params = new URLSearchParams({
                    p: currentCatalogPage,
                    filtro: currentCatalogFiltro
                });
                if (currentCatalogTipo) params.append('tipo', currentCatalogTipo);
                if (currentCatalogGenero) params.append('genero', currentCatalogGenero);

                let data = null;
                if (!PROXY_BASE) {
                    // Modo Cloud Autónomo: Kitsu API con CORS nativo
                    const offset = (currentCatalogPage - 1) * 20;
                    let kitsuUrl = `https://kitsu.io/api/edge/anime?page[limit]=20&page[offset]=${offset}&sort=-userCount`;
                    if (currentCatalogGenero) {
                        kitsuUrl = `https://kitsu.io/api/edge/anime?filter[categories]=${encodeURIComponent(currentCatalogGenero)}&page[limit]=20&page[offset]=${offset}&sort=-userCount`;
                    }
                    const kResp = await fetch(kitsuUrl);
                    const kData = await kResp.json();
                    data = {
                        total: 5057,
                        last_page: 250,
                        animes: (kData.data || []).map(a => {
                            const titles = a.attributes.titles || {};
                            const canTitle = a.attributes.canonicalTitle || titles.en || titles.en_jp || 'Anime';
                            return {
                                title: canTitle,
                                slug: a.attributes.slug || canTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
                                poster: a.attributes.posterImage ? (a.attributes.posterImage.medium || a.attributes.posterImage.original) : '',
                                type: 'TV',
                                status: 'Finalizado'
                            };
                        })
                    };
                } else {
                    const resp = await fetch(`${PROXY_BASE}/api/catalog?${params.toString()}`);
                    data = await resp.json();
                }

                lastCatalogPage = data.last_page || 169;
                const lastPageEl = document.getElementById('catalogLastPageText');
                if (lastPageEl) lastPageEl.textContent = lastCatalogPage;
                const btnNext = document.getElementById('btnPageNext');
                if (btnNext) btnNext.disabled = (currentCatalogPage >= lastCatalogPage);
                const btnLast = document.getElementById('btnPageLast');
                if (btnLast) btnLast.disabled = (currentCatalogPage >= lastCatalogPage);

                if (data.total) {
                    const totalBadge = document.getElementById('catalogTotalBadge');
                    if (totalBadge) totalBadge.textContent = `${Number(data.total).toLocaleString()} Series • HD`;
                }

                // Poda LRU de memoria RAM en TV LG (máx 12 páginas en caché)
                const cacheKeys = Object.keys(catalogCache);
                if (cacheKeys.length >= 12) {
                    delete catalogCache[cacheKeys[0]];
                }
                catalogCache[cacheKey] = data.animes || [];
                renderCatalogCards(data.animes || []);
            } catch(e) {
                console.error("Error cargando catálogo global:", e);
                grid.innerHTML = '<p style="color:var(--text-muted); grid-column:1/-1; text-align:center; padding:40px;">Error al conectar con el catálogo global.</p>';
            }
        }

        function renderCatalogCards(animes) {
            const grid = document.getElementById('catalogGrid');
            grid.innerHTML = '';
            if (!animes || animes.length === 0) {
                grid.innerHTML = '<p style="color:var(--text-muted); grid-column:1/-1; text-align:center; padding:40px;">No se encontraron series para los filtros seleccionados.</p>';
                return;
            }

            animes.forEach(item => {
                const card = document.createElement('div');
                card.className = 'catalog-card';
                card.setAttribute('tabindex', '0');
                card.onclick = () => openScrapedAnimeDetails(item);

                // SOBERANO INTENT PRE-BUFFER: When pointer enters or user rests finger on poster
                card.onmouseenter = () => {
                    if (item.slug) fetch(`${PROXY_BASE}/api/prebuffer?slug=${encodeURIComponent(item.slug)}&ep=1`).catch(() => {});
                };
                card.ontouchstart = () => {
                    if (item.slug) fetch(`${PROXY_BASE}/api/prebuffer?slug=${encodeURIComponent(item.slug)}&ep=1`).catch(() => {});
                };

                const cleanTitle = (item.title && item.title.toLowerCase() !== 'ver ahora') ? item.title : (item.slug || '').replace(/-/g, ' ');
                const statusClass = (item.status && item.status.toLowerCase().includes('emisi')) ? 'emision' : 'finalizado';
                const statusText = (item.status && item.status.toLowerCase().includes('emisi')) ? 'En emisión' : 'Finalizado';

                card.innerHTML = `
                    <div class="catalog-poster-wrap">
                        <img class="catalog-poster-img" src="${item.poster}" alt="${cleanTitle}" loading="lazy" decoding="async" onerror="this.src='https://cdn.jkdesa.com/assets/images/animes/image/${item.slug}.jpg'">
                        <span class="catalog-type-pill">${item.type || 'TV'}</span>
                        <div class="catalog-status-dot ${statusClass}">
                            <span style="width:6px; height:6px; border-radius:50%; background:currentColor;"></span>
                            ${statusText}
                        </div>
                    </div>
                    <div class="catalog-card-info">
                        <div class="catalog-card-title" title="${cleanTitle}">${cleanTitle}</div>
                        <div class="catalog-card-sub">${item.studio || 'Anime Vault'}</div>
                    </div>
                `;
                grid.appendChild(card);
            });
        }

        function changeCatalogPage(delta) {
            const newPage = currentCatalogPage + delta;
            if (newPage >= 1 && newPage <= lastCatalogPage) {
                loadCatalogPage(newPage);
                const section = document.getElementById('sectionExplore');
                if (section) section.scrollIntoView({ behavior: 'smooth' });
            }
        }

        function goToCatalogPage(page) {
            let p = parseInt(page);
            if (isNaN(p)) return;
            p = Math.max(1, Math.min(lastCatalogPage, p));
            loadCatalogPage(p);
            const section = document.getElementById('sectionExplore');
            if (section) section.scrollIntoView({ behavior: 'smooth' });
        }

        function setCatalogFilter(key, val, btnElem) {
            if (key === 'filtro') {
                currentCatalogFiltro = val;
                document.querySelectorAll('.filter-pill').forEach(b => b.classList.remove('active'));
            } else if (key === 'tipo') {
                currentCatalogTipo = val;
                document.querySelectorAll('.type-pill').forEach(b => b.classList.remove('active'));
            }
            if (btnElem) btnElem.classList.add('active');
            loadCatalogPage(1);
        }

        function setCatalogGenre(genre, btnElem) {
            if (currentCatalogGenero === genre && btnElem && btnElem.classList.contains('active')) return;
            currentCatalogGenero = genre;
            document.querySelectorAll('.genre-chip').forEach(b => b.classList.remove('active'));
            if (btnElem) {
                btnElem.classList.add('active');
                const titleEl = document.getElementById('catalogDynamicTitle');
                if (titleEl) {
                    const genreName = btnElem.textContent.trim();
                    titleEl.innerHTML = `<i class="fa fa-film" style="font-size:20px; color:var(--apple-emerald);"></i> ${genreName}`;
                }
            }
            loadCatalogPage(1);
        }

        function onCatalogSearchInput(q) {
            clearTimeout(catalogSearchTimer);
            catalogSearchTimer = setTimeout(async () => {
                const query = q.trim();
                const grid = document.getElementById('catalogGrid');
                if (!query) {
                    loadCatalogPage(currentCatalogPage);
                    return;
                }
                renderSkeletonCards('catalogGrid', 12);
                try {
                    let results = [];
                    if (!PROXY_BASE) {
                        try {
                            const kResp = await fetch(`https://kitsu.io/api/edge/anime?filter[text]=${encodeURIComponent(query)}&page[limit]=20`);
                            const kData = await kResp.json();
                            results = (kData.data || []).map(a => {
                                const titles = a.attributes.titles || {};
                                const canTitle = a.attributes.canonicalTitle || titles.en || titles.en_jp || 'Anime';
                                return {
                                    title: canTitle,
                                    slug: a.attributes.slug || canTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
                                    poster: a.attributes.posterImage ? (a.attributes.posterImage.medium || a.attributes.posterImage.original) : '',
                                    type: 'TV',
                                    status: 'Finalizado'
                                };
                            });
                        } catch(e) {}
                    } else {
                        const resp = await fetch(`${PROXY_BASE}/api/search?q=${encodeURIComponent(query)}`);
                        results = await resp.json();
                    }
                    renderCatalogCards(results);
                    document.getElementById('catalogTotalBadge').textContent = `${results.length} Coincidencias para "${query}"`;
                } catch(e) {
                    grid.innerHTML = '<p style="color:var(--text-muted); grid-column:1/-1; text-align:center; padding:40px;">Error al buscar en el catálogo.</p>';
                }
            }, 120);
        }

