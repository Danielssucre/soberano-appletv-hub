        // ==========================================
        // E. TOP SHELF ROW 2: MI BÓVEDA
        // ==========================================
        function renderVaultRow() {
            const track = document.getElementById('trackVault');
            if (!track) return;
            track.innerHTML = '';

            const listToRender = (activeLibrary && activeLibrary.length > 0) ? activeLibrary : CORE_VAULT;
            listToRender.forEach(anime => {
                const totalEps = anime.seasons.reduce((acc, s) => acc + s.episodes.length, 0);
                const card = document.createElement('div');
                card.className = 'tv-card';
                card.setAttribute('tabindex', '0');
                card.__animeData = anime;
                card.onclick = () => openDetailsSheet(anime);
                card.innerHTML = `
                    <div class="card-thumbnail-wrap">
                        <img class="card-img" src="${anime.banner || anime.poster || getCanonicalPoster(anime.id || anime.slug, anime.title)}" alt="${anime.title}" loading="lazy" decoding="async" onerror="handleImageError(this, '${anime.id || anime.slug || ''}', '${(anime.title || '').replace(/'/g, "\\'")}')">
                        <span class="card-pill-tag">Bóveda • 4K</span>
                        <div class="card-play-hover-icon"><i class="fa fa-play"></i></div>
                    </div>
                    <div class="card-info">
                        <div class="card-title">${anime.title}</div>
                        <div class="card-meta">
                            <span>${anime.studio}</span>
                            <span>•</span>
                            <span>${anime.seasons.length} Temp</span>
                        </div>
                    </div>
                `;
                track.appendChild(card);
            });
        }

