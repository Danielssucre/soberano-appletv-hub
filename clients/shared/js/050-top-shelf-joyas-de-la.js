        // ==========================================
        // G2. TOP SHELF: JOYAS DE LA CRÍTICA (TOP ANIMEID)
        // ==========================================
        function renderCriticaRow() {
            const track = document.getElementById('trackCritica');
            if (!track) return;
            track.innerHTML = '';
            const topSlugs = ['sousou-no-frieren', 'shingeki-no-kyojin', 'jujutsu-kaisen-tv', 'kimetsu-no-yaiba', 'ore-dake-level-up-na-ken', 'chainsaw-man', 'vinland-saga', 'dandadan'];
            const list = CORE_VAULT.filter(a => topSlugs.includes(a.slug || a.id));
            list.forEach(anime => {
                const card = document.createElement('div');
                card.className = 'tv-card';
                card.setAttribute('tabindex', '0');
                card.__animeData = anime;
                card.onclick = () => openDetailsSheet(anime);
                card.innerHTML = `
                    <div class="card-thumbnail-wrap">
                        <img class="card-img" src="${anime.banner || anime.poster || getCanonicalPoster(anime.id || anime.slug, anime.title)}" alt="${anime.title}" loading="lazy" decoding="async" onerror="handleImageError(this, '${anime.id || anime.slug || ''}', '${(anime.title || '').replace(/'/g, "\\'")}')">
                        <span class="card-pill-tag" style="background: rgba(56, 189, 248, 0.25); color: #38bdf8;">★ ${anime.rating || '9.0'}</span>
                        <div class="card-play-hover-icon"><i class="fa fa-play"></i></div>
                    </div>
                    <div class="card-info">
                        <div class="card-title">${anime.title}</div>
                        <div class="card-meta">
                            <span>${anime.studio}</span>
                            <span>•</span>
                            <span>${anime.genres ? anime.genres[0] : 'Anime'}</span>
                        </div>
                    </div>
                `;
                track.appendChild(card);
            });
        }

        async function fetchRecentRow() {
            const track = document.getElementById('trackRecent');
            if (track) {
                track.innerHTML = '<div class="apple-spinner"></div>';
            }
            try {
                const resp = await fetch(`${PROXY_BASE}/api/recent`);
                const list = await resp.json();
                if (track && Array.isArray(list)) {
                    renderPosterRow(track, list, false);
                }
                if (typeof HeroController !== 'undefined' && Array.isArray(list) && list.length > 0) {
                    HeroController.setPool('anime', list);
                }
            } catch(e) {
                console.warn('API recent offline, usando fallback');
                const fallbackRecent = [
                    { title: "Dragon Ball Daima", slug: "dragon-ball-daima", latest_ep: "3", poster: "https://cdn.jkdesa.com/assets/images/animes/image/dragon-ball-daima.jpg" },
                    { title: "Bleach TYBW Part 3", slug: "bleach-sennen-kessen-hen-soukoku-tan", latest_ep: "4", poster: "https://cdn.jkdesa.com/assets/images/animes/image/bleach-sennen-kessen-hen-soukoku-tan.jpg" },
                    { title: "Blue Lock S2", slug: "blue-lock-vs-u-20-japan", latest_ep: "4", poster: "https://cdn.jkdesa.com/assets/images/animes/image/blue-lock-vs-u-20-japan.jpg" },
                    { title: "Dandadan", slug: "dandadan", latest_ep: "4", poster: "https://cdn.jkdesa.com/assets/images/animes/image/dandadan.jpg" },
                    { title: "Re:Zero 3rd Season", slug: "rezero-kara-hajimeru-isekai-seikatsu-3rd-season", latest_ep: "5", poster: "https://cdn.jkdesa.com/assets/images/animes/image/rezero-kara-hajimeru-isekai-seikatsu-3rd-season.jpg" }
                ];
                if (track) {
                    renderPosterRow(track, fallbackRecent, false);
                }
                if (typeof HeroController !== 'undefined') {
                    HeroController.setPool('anime', fallbackRecent);
                }
            }
        }

        function renderPosterRow(container, list, isRanked) {
            container.innerHTML = '';
            list.forEach(item => {
                const card = document.createElement('div');
                card.className = 'tv-poster-card';
                card.setAttribute('tabindex', '0');
                card.__animeData = item;
                card.onclick = () => openScrapedAnimeDetails(item);

                // Limpiar títulos genéricos tipo 'Ver ahora'
                let cleanTitle = item.title;
                if (!cleanTitle || cleanTitle.toLowerCase() === 'ver ahora') {
                    cleanTitle = (item.slug || '').replace(/-/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
                }

                card.innerHTML = `
                    <div class="poster-wrap">
                        <img class="poster-img" src="${item.poster || getCanonicalPoster(item.slug, cleanTitle)}" alt="${cleanTitle}" loading="lazy" decoding="async" onerror="handleImageError(this, '${item.slug || ''}', '${cleanTitle.replace(/'/g, "\\'")}')">
                        ${isRanked && item.rank ? `<div class="rank-number-overlay">${item.rank}</div>` : ''}
                        ${!isRanked && item.latest_ep ? `<span class="card-pill-tag">Ep ${item.latest_ep}</span>` : ''}
                        <div class="card-play-hover-icon"><i class="fa fa-play"></i></div>
                    </div>
                    <div class="poster-info">
                        <div class="poster-title" title="${cleanTitle}">${cleanTitle}</div>
                        <div class="poster-sub">${isRanked ? 'Popular Hoy' : 'Estreno Reciente'}</div>
                    </div>
                `;
                container.appendChild(card);
            });
        }

